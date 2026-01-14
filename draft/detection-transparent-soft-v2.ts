import sharp from 'sharp'
import fs from 'fs/promises'

const outputKey = 'marmot'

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

/**
 * 二値マスク(0/255)を radius 回だけ膨張（8近傍）
 */
function dilateBinaryMask(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
) {
  let cur = src
  for (let iter = 0; iter < radius; iter++) {
    const nxt = new Uint8Array(width * height)
    for (let y = 0; y < height; y++) {
      const y0 = Math.max(0, y - 1)
      const y1 = Math.min(height - 1, y + 1)
      for (let x = 0; x < width; x++) {
        const x0 = Math.max(0, x - 1)
        const x1 = Math.min(width - 1, x + 1)

        let v = 0
        for (let yy = y0; yy <= y1 && v === 0; yy++) {
          const row = yy * width
          for (let xx = x0; xx <= x1; xx++) {
            if (cur[row + xx] === 255) {
              v = 255
              break
            }
          }
        }
        nxt[y * width + x] = v
      }
    }
    cur = nxt
  }
  return cur
}

// --- Box blur for U8 mask (separable) ---
/**
 * 8bit(0..255) グレイスケールを separable box blur でぼかす
 * radius=2 なら 5x5 相当の箱フィルタ
 */
function boxBlurU8(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  if (radius <= 0) return src.slice()

  const tmp = new Uint32Array(width * height)
  const dst = new Uint8Array(width * height)
  const w = width
  const h = height
  const r = radius

  // 横方向（running sum）
  for (let y = 0; y < h; y++) {
    const row = y * w
    let sum = 0

    // 初期窓
    for (let x = -r; x <= r; x++) {
      const xx = x < 0 ? 0 : x >= w ? w - 1 : x
      sum += src[row + xx]!
    }

    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum

      const xRemove = x - r
      const xAdd = x + r + 1
      const xr = xRemove < 0 ? 0 : xRemove >= w ? w - 1 : xRemove
      const xa = xAdd < 0 ? 0 : xAdd >= w ? w - 1 : xAdd
      sum += src[row + xa]! - src[row + xr]!
    }
  }

  // 縦方向（running sum）
  const window = (2 * r + 1) * (2 * r + 1)

  for (let x = 0; x < w; x++) {
    let sum = 0

    for (let y = -r; y <= r; y++) {
      const yy = y < 0 ? 0 : y >= h ? h - 1 : y
      sum += tmp[yy * w + x]!
    }

    for (let y = 0; y < h; y++) {
      const v = sum / window
      dst[y * w + x] = v < 0 ? 0 : v > 255 ? 255 : v | 0

      const yRemove = y - r
      const yAdd = y + r + 1
      const yr = yRemove < 0 ? 0 : yRemove >= h ? h - 1 : yRemove
      const ya = yAdd < 0 ? 0 : yAdd >= h ? h - 1 : yAdd
      sum += tmp[ya * w + x]! - tmp[yr * w + x]!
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
    const dist = distToBgManhattan(r, g, b, bgColors)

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
  const dilatedSoft = boxBlurU8(dilated, width, height, featherRadius)
  //const softMask = boxBlurU8(dilated, width, height, featherRadius)

  // --- inner soft mask (even inside fg, bg-like pixels fade) ---
  const innerSoft = new Uint8Array(n)

  // この2つは「内部用」なので少し厳しめがよい
  const innerT0 = threshold * 0.3 // かなり背景に近い
  const innerT1 = threshold * 1.0 // ここからは完全前景

  for (let i = 0; i < n; i++) {
    if (!fg[i]) {
      innerSoft[i] = 0
      continue
    }

    const r = data[i * 4 + 0]!
    const g = data[i * 4 + 1]!
    const b = data[i * 4 + 2]!
    const a = data[i * 4 + 3]!

    if (treatAlpha0AsBackground && a === 0) {
      innerSoft[i] = 0
      dilatedSoft[i] = 0
      continue
    }

    const dist = distToBgManhattan(r, g, b, bgColors)

    // dist が小さいほど透明に
    const x = clamp01((dist - innerT0) / (innerT1 - innerT0))
    const s = smoothstep01(x) // 0..1
    innerSoft[i] = (s * 255) | 0
  }

  // 4) α 合成
  for (let i = 0; i < n; i++) {
    if (!fg[i]) {
      data[i * 4 + 3] = 0
      continue
    }
    const a0 = data[i * 4 + 3]!
    const mEdge = dilatedSoft[i]! // 白ボーダー用
    const mInner = innerSoft[i]! // 内部の背景色フェード
    //const m = (mEdge * mInner) / 255
    const m = innerSoft[i]! > dilatedSoft[i]! ? innerSoft[i]! : dilatedSoft[i]!
    if (preserveOriginalAlphaInside) {
      data[i * 4 + 3] = ((a0 * m) / 255) | 0
    } else {
      // If you want "fully opaque interior", override alpha to 255 (except edgeSoft)
      data[i * 4 + 3] = m
    }
  }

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
    pad: 2,
    feather: 2,
    featherWidth: 40,
    treatAlpha0AsBackground: true,
    preserveOriginalAlphaInside: true,
  })

  await sharp(processed, {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toFile(
      `output/detection-transparent-soft-v2/${outputKey}/${outputKey}_${imageName}`
    )
}

const imagesDir = 'output/split-test-simple-v2/marmot-2'
const imagePaths = await fs.readdir(imagesDir)

console.log('Processing images in:', imagePaths)

for (const imageName of imagePaths) {
  const inputPath = `${imagesDir}/${imageName}`
  await main(inputPath, imageName)
}
