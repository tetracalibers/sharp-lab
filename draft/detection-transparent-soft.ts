import sharp from 'sharp'
import fs from 'fs/promises'

const outputKey = 'marmot-2'

/* -------------------------------------------- */

export type EstimateOptions = {
  patch?: number
  quantBits?: number
  minDist?: number
  alphaMin?: number
}

/**
 * RGBA rawバッファから、四隅パッチの頻出色2つを推定する
 */
export function estimateCheckerColorsFromCornersRGBA(
  rgba: Uint8Array | Buffer,
  width: number,
  height: number,
  {
    patch = 12,
    quantBits = 5,
    minDist = 3,
    alphaMin = 16,
  }: EstimateOptions = {}
): ReadonlyArray<RGB> | null {
  const p = Math.max(1, Math.min(patch, width, height))
  const shift = 8 - quantBits

  const bins = new Map<number, number>()

  const keyOf = (r: number, g: number, b: number): number => {
    const rq = r >> shift
    const gq = g >> shift
    const bq = b >> shift
    return (rq << (2 * quantBits)) | (gq << quantBits) | bq
  }

  const addPixel = (x: number, y: number): void => {
    const idx = (y * width + x) * 4
    const a = rgba[idx + 3]!
    if (a < alphaMin) return

    const r = rgba[idx]!
    const g = rgba[idx + 1]!
    const b = rgba[idx + 2]!

    const k = keyOf(r, g, b)
    bins.set(k, (bins.get(k) ?? 0) + 1)
  }

  const corners: Array<{ x0: number; y0: number }> = [
    { x0: 0, y0: 0 },
    { x0: width - p, y0: 0 },
    { x0: 0, y0: height - p },
    { x0: width - p, y0: height - p },
  ]

  for (const { x0, y0 } of corners) {
    for (let y = y0; y < y0 + p; y++) {
      for (let x = x0; x < x0 + p; x++) {
        addPixel(x, y)
      }
    }
  }

  if (bins.size === 0) return null

  const sorted = Array.from(bins.entries()).sort((a, b) => b[1] - a[1])

  const unpack = (k: number): RGB => {
    const mask = (1 << quantBits) - 1
    const bq = k & mask
    const gq = (k >> quantBits) & mask
    const rq = (k >> (2 * quantBits)) & mask

    const step = 1 << shift
    const to8 = (q: number): number => Math.min(255, q * step + (step >> 1))
    return { r: to8(rq), g: to8(gq), b: to8(bq) }
  }

  const distQ = (k1: number, k2: number): number => {
    const mask = (1 << quantBits) - 1

    const b1 = k1 & mask
    const g1 = (k1 >> quantBits) & mask
    const r1 = (k1 >> (2 * quantBits)) & mask

    const b2 = k2 & mask
    const g2 = (k2 >> quantBits) & mask
    const r2 = (k2 >> (2 * quantBits)) & mask

    const dr = r1 - r2
    const dg = g1 - g2
    const db = b1 - b2

    return Math.sqrt(dr * dr + dg * dg + db * db)
  }

  const k1 = sorted[0]![0]

  let k2: number | null = null
  for (let i = 1; i < sorted.length; i++) {
    const k = sorted[i]![0]
    if (distQ(k1, k) >= minDist) {
      k2 = k
      break
    }
  }

  if (k2 == null) return [unpack(k1)]

  const packed = [unpack(k1), unpack(k2)]
  console.log('Estimated bg colors:', packed[0], packed[1])
  return packed
}

// --- Types (adjust to your project) ---
export type RGB = { r: number; g: number; b: number }
export type Tile = {
  width: number
  height: number
  rgba: Buffer // length = width*height*4
}

// --- You likely already have these helpers; keep yours if you do ---
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x)
const smoothstep01 = (x: number) => x * x * (3 - 2 * x)

function distToBgManhattan(
  r: number,
  g: number,
  b: number,
  bgColors: ReadonlyArray<RGB>
): number {
  let best = 1e9
  for (let i = 0; i < bgColors.length; i++) {
    const c = bgColors[i]!
    const d = Math.abs(r - c.r) + Math.abs(g - c.g) + Math.abs(b - c.b)
    if (d < best) best = d
  }
  return best
}

function distToBgMax(
  r: number,
  g: number,
  b: number,
  bgColors: readonly RGB[]
) {
  let best = 1e9
  for (const c of bgColors) {
    const d = Math.max(Math.abs(r - c.r), Math.abs(g - c.g), Math.abs(b - c.b))
    if (d < best) best = d
  }
  return best
}

// --- Binary dilation (radius px, 4-neighborhood diamond) ---
function dilateBinaryMask(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  if (radius <= 0) return src.slice()

  const n = width * height
  let cur = src.slice()
  let tmp = new Uint8Array(n)

  // iterative 1px dilations (simple & safe)
  for (let step = 0; step < radius; step++) {
    tmp.fill(0)
    for (let y = 0; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width; x++) {
        const i = row + x
        if (cur[i]) {
          tmp[i] = 255
          if (x > 0) tmp[i - 1] = 255
          if (x + 1 < width) tmp[i + 1] = 255
          if (y > 0) tmp[i - width] = 255
          if (y + 1 < height) tmp[i + width] = 255
        }
      }
    }
    const swap = cur
    cur = tmp
    tmp = swap
  }

  return cur
}

// --- Box blur for U8 mask (separable) ---
function boxBlurU8(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  if (radius <= 0) return src.slice()

  const n = width * height
  const tmp = new Uint16Array(n)
  const dst = new Uint8Array(n)

  const w = width
  const h = height
  const r = radius
  const win = r * 2 + 1

  // horizontal
  for (let y = 0; y < h; y++) {
    const base = y * w
    let sum = 0

    // init window at x=0
    for (let k = -r; k <= r; k++) {
      const x = k < 0 ? 0 : k >= w ? w - 1 : k
      sum += src[base + x]!
    }
    tmp[base + 0] = sum

    for (let x = 1; x < w; x++) {
      const xAdd = x + r
      const xSub = x - r - 1
      const xa = xAdd >= w ? w - 1 : xAdd
      const xs = xSub < 0 ? 0 : xSub
      sum += src[base + xa]! - src[base + xs]!
      tmp[base + x] = sum
    }
  }

  // vertical
  for (let x = 0; x < w; x++) {
    let sum = 0

    // init window at y=0
    for (let k = -r; k <= r; k++) {
      const y = k < 0 ? 0 : k >= h ? h - 1 : k
      sum += tmp[y * w + x]!
    }
    dst[0 * w + x] = (sum / win / win) | 0

    for (let y = 1; y < h; y++) {
      const yAdd = y + r
      const ySub = y - r - 1
      const ya = yAdd >= h ? h - 1 : yAdd
      const ys = ySub < 0 ? 0 : ySub
      sum += tmp[ya * w + x]! - tmp[ys * w + x]!
      dst[y * w + x] = (sum / win / win) | 0
    }
  }

  return dst
}

// --- Flood fill from borders over bgCandidate to mark OUTER background ---
function markOuterBackground(
  bgCandidate: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const n = width * height
  const outer = new Uint8Array(n) // 1 = outer background

  // queue (index)
  const q = new Int32Array(n)
  let qs = 0
  let qe = 0

  const push = (idx: number) => {
    outer[idx] = 1
    q[qe++] = idx
  }

  // seed: borders where bgCandidate == 1
  for (let x = 0; x < width; x++) {
    const t = x
    const b = (height - 1) * width + x
    if (!outer[t] && bgCandidate[t]) push(t)
    if (!outer[b] && bgCandidate[b]) push(b)
  }
  for (let y = 0; y < height; y++) {
    const l = y * width
    const r = y * width + (width - 1)
    if (!outer[l] && bgCandidate[l]) push(l)
    if (!outer[r] && bgCandidate[r]) push(r)
  }

  // BFS 4-neighborhood
  while (qs < qe) {
    const i = q[qs++]
    const x = i % width
    const y = (i / width) | 0

    // up
    if (y > 0) {
      const j = i - width
      if (!outer[j] && bgCandidate[j]) push(j)
    }
    // down
    if (y + 1 < height) {
      const j = i + width
      if (!outer[j] && bgCandidate[j]) push(j)
    }
    // left
    if (x > 0) {
      const j = i - 1
      if (!outer[j] && bgCandidate[j]) push(j)
    }
    // right
    if (x + 1 < width) {
      const j = i + 1
      if (!outer[j] && bgCandidate[j]) push(j)
    }
  }

  return outer
}

function keepLargestComponent(
  mask: Uint8Array,
  width: number,
  height: number
): void {
  const n = width * height
  const labels = new Int32Array(n).fill(-1)
  const q = new Int32Array(n)

  let current = 0
  let bestLabel = -1
  let bestArea = 0

  for (let i = 0; i < n; i++) {
    if (mask[i] === 0 || labels[i] !== -1) continue

    let area = 0
    let qs = 0,
      qe = 0
    q[qe++] = i
    labels[i] = current

    while (qs < qe) {
      const p = q[qs++]
      area++

      const x = p % width
      const y = (p / width) | 0

      // 4-neighborhood
      if (x > 0) {
        const j = p - 1
        if (mask[j] && labels[j] === -1) {
          labels[j] = current
          q[qe++] = j
        }
      }
      if (x + 1 < width) {
        const j = p + 1
        if (mask[j] && labels[j] === -1) {
          labels[j] = current
          q[qe++] = j
        }
      }
      if (y > 0) {
        const j = p - width
        if (mask[j] && labels[j] === -1) {
          labels[j] = current
          q[qe++] = j
        }
      }
      if (y + 1 < height) {
        const j = p + width
        if (mask[j] && labels[j] === -1) {
          labels[j] = current
          q[qe++] = j
        }
      }
    }

    if (area > bestArea) {
      bestArea = area
      bestLabel = current
    }
    current++
  }

  // bestLabel 以外を落とす
  if (bestLabel === -1) {
    mask.fill(0)
    return
  }

  for (let i = 0; i < n; i++) {
    mask[i] = labels[i] === bestLabel ? 255 : 0
  }
}

function erodeBinaryMask(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  if (radius <= 0) return src.slice()
  const n = width * height
  let cur = src.slice()
  let tmp = new Uint8Array(n)

  for (let step = 0; step < radius; step++) {
    tmp.fill(255)
    for (let y = 0; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width; x++) {
        const i = row + x
        // どれかが 0 なら 0（4近傍）
        if (cur[i] === 0) {
          tmp[i] = 0
          continue
        }
        if (x > 0 && cur[i - 1] === 0) {
          tmp[i] = 0
          continue
        }
        if (x + 1 < width && cur[i + 1] === 0) {
          tmp[i] = 0
          continue
        }
        if (y > 0 && cur[i - width] === 0) {
          tmp[i] = 0
          continue
        }
        if (y + 1 < height && cur[i + width] === 0) {
          tmp[i] = 0
          continue
        }
      }
    }
    const swap = cur
    cur = tmp
    tmp = swap
  }

  return cur
}

function closeBinaryMask(
  src: Uint8Array,
  width: number,
  height: number,
  r: number
): Uint8Array {
  // close = dilate -> erode
  const d = dilateBinaryMask(src, width, height, r)
  return erodeBinaryMask(d, width, height, r)
}

function applyAlphaGaussianBlur(
  rgba: Buffer,
  width: number,
  height: number,
  sigma = 1.2
): Promise<Buffer> {
  return (async () => {
    const raw = { width, height, channels: 4 as const }

    // RGB と A を分ける
    const rgb = await sharp(rgba, { raw }).removeAlpha().raw().toBuffer()
    const a = await sharp(rgba, { raw })
      .extractChannel(3) // alpha
      .blur(sigma) // gaussian blur
      .raw()
      .toBuffer()

    // 再結合
    const out = Buffer.alloc(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      out[i * 4 + 0] = rgb[i * 3 + 0]
      out[i * 4 + 1] = rgb[i * 3 + 1]
      out[i * 4 + 2] = rgb[i * 3 + 2]
      out[i * 4 + 3] = a[i]
    }
    return out
  })()
}

function decontaminateRGBWithBg(
  rgba: Buffer,
  width: number,
  height: number,
  bgColors: readonly RGB[],
  opts?: {
    alphaMin?: number // これ未満は不安定なので触らない
    alphaMax?: number // これ以上(ほぼ不透明)は触らない
    strength?: number // 0..1 で効き具合（1がフル）
  }
) {
  const n = width * height
  const alphaMin = opts?.alphaMin ?? 24
  const alphaMax = opts?.alphaMax ?? 252
  const strength = opts?.strength ?? 1.0

  const clamp255 = (x: number) => (x < 0 ? 0 : x > 255 ? 255 : x)

  // 背景候補が複数ある場合は、そのピクセルのRGBに近いbgを選ぶ
  const pickBg = (r: number, g: number, b: number): RGB => {
    let best = bgColors[0]!
    let bestD = 1e9
    for (let i = 0; i < bgColors.length; i++) {
      const c = bgColors[i]!
      const d = Math.abs(r - c.r) + Math.abs(g - c.g) + Math.abs(b - c.b)
      if (d < bestD) {
        bestD = d
        best = c
      }
    }
    return best
  }

  for (let i = 0; i < n; i++) {
    const idx = i * 4
    const a8 = rgba[idx + 3]!
    if (a8 <= alphaMin || a8 >= alphaMax) continue

    const r = rgba[idx + 0]!
    const g = rgba[idx + 1]!
    const b = rgba[idx + 2]!

    const bg = pickBg(r, g, b)
    const a = a8 / 255

    // unblend（背景成分を引く）
    const ur = (r - (1 - a) * bg.r) / a
    const ug = (g - (1 - a) * bg.g) / a
    const ub = (b - (1 - a) * bg.b) / a

    // 強さをミックス（100%だとキツい場合がある）
    const nr = r + (ur - r) * strength
    const ng = g + (ug - g) * strength
    const nb = b + (ub - b) * strength

    rgba[idx + 0] = clamp255(nr) | 0
    rgba[idx + 1] = clamp255(ng) | 0
    rgba[idx + 2] = clamp255(nb) | 0
  }
}

function distanceToCoreManhattan(
  core: Uint8Array, // 255=core, 0=not
  width: number,
  height: number
): Uint16Array {
  const n = width * height
  const dist = new Uint16Array(n)
  const INF = 0xffff

  // init
  for (let i = 0; i < n; i++) dist[i] = core[i] ? 0 : INF

  // forward pass
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      const i = row + x
      let d = dist[i]
      if (d === 0) continue
      if (x > 0) d = Math.min(d, (dist[i - 1] + 1) as number)
      if (y > 0) d = Math.min(d, (dist[i - width] + 1) as number)
      dist[i] = d
    }
  }

  // backward pass
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width
    for (let x = width - 1; x >= 0; x--) {
      const i = row + x
      let d = dist[i]
      if (d === 0) continue
      if (x + 1 < width) d = Math.min(d, (dist[i + 1] + 1) as number)
      if (y + 1 < height) d = Math.min(d, (dist[i + width] + 1) as number)
      dist[i] = d
    }
  }

  return dist
}

function removeInnerBackgroundEverywhere(
  rgba: Buffer,
  width: number,
  height: number,
  bgColors: readonly RGB[],
  fg: Uint8Array, // 255=残す候補, 0=外側背景
  core: Uint8Array, // 255=確実に前景
  opts?: {
    threshold2?: number // 背景色距離の閾値
    alpha2?: number // αがこれ以下なら背景扱いしやすい
    minCoreDist?: number // core からこれ以上離れてたら消してよい
    treatAlpha0AsBg?: boolean
  }
) {
  const n = width * height
  const threshold2 = opts?.threshold2 ?? 28
  const alpha2 = opts?.alpha2 ?? 200
  const minCoreDist = opts?.minCoreDist ?? 3
  const treatAlpha0AsBg = opts?.treatAlpha0AsBg ?? true

  const coreDist = distanceToCoreManhattan(core, width, height)

  for (let i = 0; i < n; i++) {
    if (!fg[i]) continue // outerBg はここに来る前に消してる想定

    const a = rgba[i * 4 + 3]!

    // 前景コアに近いところは守る（巻き込み防止）
    if (coreDist[i] <= minCoreDist) continue

    // αが高くてしっかり不透明なら、背景色でも「前景の淡色」の可能性があるので基本触らない
    if (a > alpha2) continue

    if (treatAlpha0AsBg && a === 0) {
      rgba[i * 4 + 3] = 0
      continue
    }

    const r = rgba[i * 4 + 0]!
    const g = rgba[i * 4 + 1]!
    const b = rgba[i * 4 + 2]!

    const dist = distToBgManhattan(r, g, b, bgColors)
    if (dist <= threshold2) {
      // ここを「完全に0」にするか「弱める」にするかは用途次第
      rgba[i * 4 + 3] = 0
    }
  }
}

// =============================================================
// Full implementation
// =============================================================
export async function processOneTile(
  tile: Tile,
  bgColors: readonly RGB[],
  opts?: {
    threshold?: number // color distance threshold for bgCandidate
    featherWidth?: number // soft range around threshold for optional candidate smoothing (not required)
    pad?: number // expand foreground a bit (avoid cutting too tight)
    feather?: number // blur radius to soften final edge
    treatAlpha0AsBackground?: boolean // default true
    preserveOriginalAlphaInside?: boolean // default true (recommended)
  }
) {
  const { width, height, rgba: data } = tile
  const n = width * height

  const threshold = opts?.threshold ?? 40
  const featherWidth = opts?.featherWidth ?? 0 // keep 0 unless you want to soften bgCandidate
  const pad = opts?.pad ?? 2
  const feather = opts?.feather ?? 2
  const treatAlpha0AsBackground = opts?.treatAlpha0AsBackground ?? true
  const preserveOriginalAlphaInside = opts?.preserveOriginalAlphaInside ?? true

  // 1) Build bgCandidate by color distance (and optionally alpha==0)
  //    bgCandidate = "this pixel COULD be background"
  const bgCandidate = new Uint8Array(n)

  // Optional: allow a soft band around threshold to reduce pinholes in bgCandidate.
  // We'll still flood-fill strictly by bgCandidate (binary), so here we only decide 0/1.
  const t0 = threshold - featherWidth
  const t1 = threshold + featherWidth

  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3]!

    if (treatAlpha0AsBackground && a === 0) {
      bgCandidate[i] = 1
      continue
    }

    const r = data[i * 4 + 0]!
    const g = data[i * 4 + 1]!
    const b = data[i * 4 + 2]!
    const dist = distToBgMax(r, g, b, bgColors)

    if (featherWidth > 0) {
      // smoothstep band → still binary decision: more conservative by using mid cutoff
      const x = clamp01((dist - t0) / (t1 - t0))
      const s = smoothstep01(x) // 0(bg) .. 1(fg)
      // if it's more bg than fg, treat as candidate
      bgCandidate[i] = s < 0.5 ? 1 : 0
    } else {
      bgCandidate[i] = dist <= threshold ? 1 : 0
    }
  }

  // 2) Flood fill from borders over bgCandidate => OUTER background (must become transparent)
  const outerBg = markOuterBackground(bgCandidate, width, height)

  // 3) Foreground mask (binary): everything that is NOT outer background
  //    This is the key: "inside is protected regardless of color".
  const fg = new Uint8Array(n) // 255 for fg, 0 for outer bg
  for (let i = 0; i < n; i++) fg[i] = outerBg[i] ? 0 : 255

  // ★最大成分の“検出用”マスクだけ close で橋渡しする
  const linkRadius = 8 // ← ここがあなたの sharp().dilate(4) 相当
  const fgForPick = closeBinaryMask(fg, width, height, linkRadius)

  // ★これで「文字+キャラ」が1成分になりやすい
  keepLargestComponent(fgForPick, width, height)

  // ★選ばれた成分で、元の fg をマスク（太りすぎを戻す）
  for (let i = 0; i < n; i++) {
    fg[i] = fg[i] && fgForPick[i] ? 255 : 0
  }

  // fg は「残す領域」だけ 255
  // ここから script-by-tile 由来の安定化処理

  // 1) core（確実に前景な部分）
  const core = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3]!
    // fg かつ α が十分あるところだけをコアに
    core[i] = fg[i] && a > 32 ? 255 : 0
  }

  // 2) pad 膨張（白ボーダーが欠けないように）
  const padRadius = opts?.pad ?? 2
  const dilated = dilateBinaryMask(core, width, height, padRadius)

  // 3) feather ぼかし（白ボーダー端をやや柔らかく）
  const featherRadius = opts?.feather ?? 2
  const softMask = boxBlurU8(dilated, width, height, featherRadius)

  // 4) α 合成
  for (let i = 0; i < n; i++) {
    if (!fg[i]) {
      data[i * 4 + 3] = 0
      continue
    }
    const a0 = data[i * 4 + 3]!
    const m = softMask[i]! // 0..255
    if (preserveOriginalAlphaInside) {
      data[i * 4 + 3] = ((a0 * m) / 255) | 0
    } else {
      // If you want "fully opaque interior", override alpha to 255 (except edgeSoft)
      data[i * 4 + 3] = m
    }
  }

  // ★第2段：内側に残った背景（穴）も消す
  removeInnerBackgroundEverywhere(data, width, height, bgColors, fg, core, {
    threshold2: 30, // 25〜45で調整
    alpha2: 240, // 180〜240で調整（上げるほど“消す”）
    minCoreDist: 1, // 2〜5（上げるほど巻き込み減るが残りやすい）
  })

  // ★追加：フリンジ除去（背景色のにじみを引く）
  // decontaminateRGBWithBg(data, width, height, bgColors, {
  //   alphaMin: 16,
  //   alphaMax: 250,
  //   strength: 0.9, // 0.7〜1.0で調整
  // })

  return data
}

async function main(inputPath: string, imageName: string) {
  const img = sharp(inputPath).ensureAlpha()
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = info
  if (channels !== 4)
    throw new Error(`Unexpected channels: ${channels} (expected 4)`)

  const bgColors = estimateCheckerColorsFromCornersRGBA(data, width, height)
  if (bgColors == null || bgColors.length === 0) {
    throw new Error('Failed to estimate background colors')
  }

  const tile: Tile = { width, height, rgba: data }
  const processed = await processOneTile(tile, bgColors, {
    threshold: 20,
    pad: 3,
    feather: 2,
    featherWidth: 40,
    treatAlpha0AsBackground: true,
    preserveOriginalAlphaInside: true,
  })

  // ★ここでαだけガウシアンぼかし
  const processed2 = await applyAlphaGaussianBlur(
    processed,
    width,
    height,
    2 // 0.8〜1.8くらいで調整
  )

  await sharp(processed2, { raw: { width, height, channels: 4 } })
    .png()
    .toFile(
      `output/detection-transparent-soft/${outputKey}/${outputKey}_${imageName}`
    )
}

const imagesDir = `output/split-test-simple-v2/${outputKey}`
const imagePaths = await fs.readdir(imagesDir)

console.log('Processing images in:', imagePaths)

for (const imageName of imagePaths) {
  const inputPath = `${imagesDir}/${imageName}`
  await main(inputPath, imageName)
}
