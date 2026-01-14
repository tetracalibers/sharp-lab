import sharp from 'sharp'
import fs from 'fs/promises'
import path from 'path'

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

async function closeMaskWithSharp(
  mask: Uint8Array,
  width: number,
  height: number
): Promise<Uint8Array> {
  const { data } = await sharp(mask, {
    raw: {
      width,
      height,
      channels: 1,
    },
  })
    .dilate(1)
    .erode(1)
    .raw()
    .toBuffer({ resolveWithObject: true })

  return new Uint8Array(data)
}

// ============================================================
// Debug utilities
// ============================================================

function to255Mask(mask01: Uint8Array): Uint8Array {
  const out = new Uint8Array(mask01.length)
  for (let i = 0; i < mask01.length; i++) out[i] = mask01[i] ? 255 : 0
  return out
}

async function dumpMaskPNG(
  path: string,
  mask: Uint8Array | Buffer,
  width: number,
  height: number
) {
  // ディレクトリ作成は呼び出し側で済ませる前提（必要なら fs.mkdir を追加してOK）
  await sharp(mask, { raw: { width, height, channels: 1 } })
    .png()
    .toFile(path)
}

function countNonZero01(a: Uint8Array): number {
  let c = 0
  for (let i = 0; i < a.length; i++) if (a[i]) c++
  return c
}

function statsU8(arr: Uint8Array) {
  let min = 255,
    max = 0
  let sum = 0
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i]!
    if (v < min) min = v
    if (v > max) max = v
    sum += v
  }
  return { min, max, mean: sum / arr.length }
}

// ============================================================
// Helpers: distance / math
// ============================================================

function distToBgManhattan(
  r: number,
  g: number,
  b: number,
  bgColors: readonly RGB[]
): number {
  let best = 1e9
  for (let i = 0; i < bgColors.length; i++) {
    const c = bgColors[i]!
    const dr = r - c.r
    const dg = g - c.g
    const db = b - c.b
    const d = (dr < 0 ? -dr : dr) + (dg < 0 ? -dg : dg) + (db < 0 ? -db : db)
    if (d < best) best = d
  }
  return best
}

function clamp01(x: number): number {
  return x <= 0 ? 0 : x >= 1 ? 1 : x
}

function smoothstep01(x: number): number {
  // 3x^2 - 2x^3
  return x * x * (3 - 2 * x)
}

// ============================================================
// Connected component: keep largest component (4-neighborhood)
// mask is treated as binary (0 or non-zero), output becomes 0/255
// ============================================================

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

  if (bestLabel === -1) {
    mask.fill(0)
    return
  }

  for (let i = 0; i < n; i++) {
    mask[i] = labels[i] === bestLabel ? 255 : 0
  }
}

// ============================================================
// Step2: Soft outer background (maximin / widest-path flood)
// bgScore(0..255) -> outerStrength(0..255)
// ============================================================

function markOuterBackgroundSoft(
  bgScore: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const n = width * height
  const strength = new Uint8Array(n) // 0..255

  // max-heap: (score, idx)
  const heapIdx = new Int32Array(n)
  const heapScore = new Uint8Array(n)
  let heapSize = 0

  const swap = (a: number, b: number) => {
    const ti = heapIdx[a]
    heapIdx[a] = heapIdx[b]
    heapIdx[b] = ti
    const ts = heapScore[a]
    heapScore[a] = heapScore[b]
    heapScore[b] = ts
  }

  const push = (idx: number, score: number) => {
    let i = heapSize++
    heapIdx[i] = idx
    heapScore[i] = score as any
    while (i > 0) {
      const p = (i - 1) >> 1
      if (heapScore[p] >= heapScore[i]) break
      swap(p, i)
      i = p
    }
  }

  const pop = (): { idx: number; score: number } | null => {
    if (heapSize === 0) return null
    const idx = heapIdx[0]
    const score = heapScore[0]
    heapSize--
    if (heapSize > 0) {
      heapIdx[0] = heapIdx[heapSize]
      heapScore[0] = heapScore[heapSize]
      let i = 0
      while (true) {
        const l = i * 2 + 1
        const r = l + 1
        if (l >= heapSize) break
        let m = l
        if (r < heapSize && heapScore[r] > heapScore[l]) m = r
        if (heapScore[i] >= heapScore[m]) break
        swap(i, m)
        i = m
      }
    }
    return { idx, score }
  }

  const seed = (idx: number) => {
    const s = bgScore[idx]
    if (s === 0) return
    if (s > strength[idx]) {
      strength[idx] = s
      push(idx, s)
    }
  }

  // border seeds
  for (let x = 0; x < width; x++) {
    seed(x)
    seed((height - 1) * width + x)
  }
  for (let y = 0; y < height; y++) {
    seed(y * width)
    seed(y * width + (width - 1))
  }

  while (true) {
    const node = pop()
    if (!node) break
    const i = node.idx
    const s = node.score

    // stale entry
    if (s !== strength[i]) continue

    const x = i % width
    const y = (i / width) | 0

    const relax = (j: number) => {
      const sj = bgScore[j]
      if (sj === 0) return
      // maximin: ns = min(current_strength, bgScore[j])
      const ns = s < sj ? s : sj
      if (ns > strength[j]) {
        strength[j] = ns
        push(j, ns)
      }
    }

    if (x > 0) relax(i - 1)
    if (x + 1 < width) relax(i + 1)
    if (y > 0) relax(i - width)
    if (y + 1 < height) relax(i + width)
  }

  return strength
}

// ============================================================
// Morphology (binary): close / dilate
// - sharp が使えるなら sharp で高速実装
// - 使えない環境なら JS フォールバック（小半径向け）
// ============================================================

async function closeBinaryMask(
  mask255: Uint8Array,
  width: number,
  height: number,
  radius: number
) {
  // sharp の morphology は正方形（8近傍相当）で安定
  // ここでは "dilate(radius) -> erode(radius)" を iterations で近似する
  // ※ libvips/sharp の dilate/erode は iterations をサポート
  try {
    const { data } = await sharp(mask255, {
      raw: { width, height, channels: 1 },
    })
      .dilate(radius)
      .erode(radius)
      .raw()
      .toBuffer({ resolveWithObject: true })
    return new Uint8Array(data)
  } catch {
    // フォールバック：JS で (2r+1) 正方形の closing（重いので大半径は非推奨）
    const tmp = dilateBinaryMaskJS(mask255, width, height, radius)
    return erodeBinaryMaskJS(tmp, width, height, radius)
  }
}

async function dilateBinaryMask(
  mask255: Uint8Array,
  width: number,
  height: number,
  radius: number
) {
  try {
    const { data } = await sharp(mask255, {
      raw: { width, height, channels: 1 },
    })
      .dilate(radius)
      .raw()
      .toBuffer({ resolveWithObject: true })
    return new Uint8Array(data)
  } catch {
    return dilateBinaryMaskJS(mask255, width, height, radius)
  }
}

// JS fallback (square structuring element)
function dilateBinaryMaskJS(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  const n = width * height
  const dst = new Uint8Array(n)
  dst.fill(0)

  const r = radius | 0
  for (let y = 0; y < height; y++) {
    const y0 = y - r < 0 ? 0 : y - r
    const y1 = y + r >= height ? height - 1 : y + r
    for (let x = 0; x < width; x++) {
      const x0 = x - r < 0 ? 0 : x - r
      const x1 = x + r >= width ? width - 1 : x + r

      let on = 0
      for (let yy = y0; yy <= y1 && !on; yy++) {
        let base = yy * width
        for (let xx = x0; xx <= x1; xx++) {
          if (src[base + xx]) {
            on = 1
            break
          }
        }
      }
      dst[y * width + x] = on ? 255 : 0
    }
  }
  return dst
}

function erodeBinaryMaskJS(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  const n = width * height
  const dst = new Uint8Array(n)
  dst.fill(0)

  const r = radius | 0
  for (let y = 0; y < height; y++) {
    const y0 = y - r < 0 ? 0 : y - r
    const y1 = y + r >= height ? height - 1 : y + r
    for (let x = 0; x < width; x++) {
      const x0 = x - r < 0 ? 0 : x - r
      const x1 = x + r >= width ? width - 1 : x + r

      let on = 1
      for (let yy = y0; yy <= y1 && on; yy++) {
        let base = yy * width
        for (let xx = x0; xx <= x1; xx++) {
          if (!src[base + xx]) {
            on = 0
            break
          }
        }
      }
      dst[y * width + x] = on ? 255 : 0
    }
  }
  return dst
}

// ============================================================
// Blur: simple box blur on 0..255 mask (separable would be faster;ここは読みやすさ優先)
// ============================================================

function boxBlurU8(
  src: Uint8Array,
  width: number,
  height: number,
  radius: number
): Uint8Array {
  const r = radius | 0
  if (r <= 0) return src.slice()

  const n = width * height
  const tmp = new Uint16Array(n)
  const dst = new Uint8Array(n)

  // horizontal
  for (let y = 0; y < height; y++) {
    let sum = 0
    const row = y * width

    // init window
    for (let x = -r; x <= r; x++) {
      const xx = x < 0 ? 0 : x >= width ? width - 1 : x
      sum += src[row + xx]!
    }

    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum

      const xOut = x - r
      const xIn = x + r + 1
      const xxOut = xOut < 0 ? 0 : xOut >= width ? width - 1 : xOut
      const xxIn = xIn < 0 ? 0 : xIn >= width ? width - 1 : xIn
      sum += src[row + xxIn]! - src[row + xxOut]!
    }
  }

  // vertical
  const win = 2 * r + 1
  for (let x = 0; x < width; x++) {
    let sum = 0

    for (let y = -r; y <= r; y++) {
      const yy = y < 0 ? 0 : y >= height ? height - 1 : y
      sum += tmp[yy * width + x]!
    }

    for (let y = 0; y < height; y++) {
      const v = (sum / win / win) | 0
      dst[y * width + x] = v < 0 ? 0 : v > 255 ? 255 : v

      const yOut = y - r
      const yIn = y + r + 1
      const yyOut = yOut < 0 ? 0 : yOut >= height ? height - 1 : yOut
      const yyIn = yIn < 0 ? 0 : yIn >= height ? height - 1 : yIn
      sum += tmp[yyIn * width + x]! - tmp[yyOut * width + x]!
    }
  }

  return dst
}

/**
 * 2値マスク（0/255）に対して、外形は変えずに内部の穴だけ埋める
 * - 外部背景: 画像端から到達できる背景(0)
 * - 穴: 外部背景ではない背景(0) => 前景(255)にする
 */
function fillHolesBinaryMask(data: Uint8Array, width: number, height: number) {
  const visited = new Uint8Array(width * height) // 0/1
  const qx = new Int32Array(width * height)
  const qy = new Int32Array(width * height)
  let qs = 0,
    qe = 0

  const idx = (x: number, y: number) => y * width + x

  // 背景(0)で、端から開始点をキューに入れる
  function tryPush(x: number, y: number) {
    const i = idx(x, y)
    if (visited[i]) return
    if (data[i] !== 0) return // 背景(0)のみ
    visited[i] = 1
    qx[qe] = x
    qy[qe] = y
    qe++
  }

  // 上下端
  for (let x = 0; x < width; x++) {
    tryPush(x, 0)
    tryPush(x, height - 1)
  }
  // 左右端
  for (let y = 0; y < height; y++) {
    tryPush(0, y)
    tryPush(width - 1, y)
  }

  // 4近傍で flood fill（外部背景を visited でマーキング）
  while (qs < qe) {
    const x = qx[qs]
    const y = qy[qs]
    qs++

    if (x > 0) tryPush(x - 1, y)
    if (x + 1 < width) tryPush(x + 1, y)
    if (y > 0) tryPush(x, y - 1)
    if (y + 1 < height) tryPush(x, y + 1)
  }

  // visited じゃない背景(0)は「穴」なので前景(255)にする
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0 && visited[i] === 0) {
      data[i] = 255
    }
  }

  return data
}

/**
 * SDF風「外側だけ」減衰するアルファマスクを作って、任意画像に適用して出力します。
 *
 * @param {string} srcImagePath   適用対象の画像（RGB）
 * @param {string} maskPath       形状マスク（alphaあり推奨。なければ輝度で二値化）
 * @param {string} outPath        出力パス（PNG推奨）
 * @param {object} opt
 * @param {number} opt.threshold  二値化しきい値 (0-255)
 * @param {number} opt.falloffPx  外側フェード幅(px) 目安: 8〜64
 * @param {number} opt.strength   外側減衰の強さ(0〜1) 1=最大減衰
 */
export async function applyOuterSdfLikeFade(
  src: Buffer,
  mask: Buffer,
  width: number,
  height: number,
  opt: {
    threshold?: number
    falloffPx?: number
    strength?: number
  } = {}
) {
  const threshold = opt.threshold ?? 128
  const falloffPx = opt.falloffPx ?? 32
  const strength = Math.max(0, Math.min(1, opt.strength ?? 1))

  // mask は 1ch RAW 前提
  const maskSharp = sharp(mask, { raw: { width, height, channels: 1 } })

  // --- 1) 内側マスク (0/255) ---
  // 1ch RAW なので hasAlpha 分岐は不要
  const innerMask = maskSharp.threshold(threshold).toColourspace('b-w')

  // innerMask を複数回使うので「一度 RAW バッファ化」しておくと安全
  const innerMaskBuf = await innerMask.clone().toBuffer() // RAW(1ch)

  // --- 2) エッジ検出 ---
  const edgeBinaryBuf = await sharp(innerMaskBuf, {
    raw: { width, height, channels: 1 },
  })
    .convolve({
      width: 5,
      height: 5,
      kernel: [
        -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 24, -1, -1, -1, -1, -1,
        -1, -1, -1, -1, -1, -1, -1,
      ],
    })
    .threshold(1)
    .toBuffer() // RAW(1ch)

  // --- 3) ぼかし（SDF風距離） ---
  const sigma = Math.max(0.3, falloffPx / 3)

  const blurred = sharp(edgeBinaryBuf, {
    raw: { width, height, channels: 1 },
  }).blur(sigma)

  const st = await blurred.stats()
  const max = Math.max(1, st.channels[0].max)

  const normalized = blurred.linear(255 / max, 0) // Sharp

  // --- 4) 外側限定 ---
  const outsideMaskBuf = await sharp(innerMaskBuf, {
    raw: { width, height, channels: 1 },
  })
    .negate()
    .toBuffer() // RAW(1ch)

  // ★ composite に渡す RAW には raw メタを付ける
  const outerInfluence = normalized.composite([
    {
      input: outsideMaskBuf,
      raw: { width, height, channels: 1 },
      blend: 'multiply',
    },
  ])

  // --- 5) 減衰強度 ---
  const alphaOutsideFade = outerInfluence.linear(strength, 0).negate()

  // --- 6) 内側保護 ---
  const finalAlpha = alphaOutsideFade.composite([
    {
      input: innerMaskBuf,
      raw: { width, height, channels: 1 },
      blend: 'lighten',
    },
  ])

  const finalAlphaBuf = await finalAlpha.toBuffer() // RAW(1ch)

  // --- 7) 適用 ---
  // src は RGBA(4ch) RAW 前提
  // joinChannel にも RAW 情報を渡せる（sharpの型定義によってはOK）
  return await sharp(src, { raw: { width, height, channels: 4 } })
    .joinChannel(finalAlphaBuf, { raw: { width, height, channels: 1 } })
    .raw()
    .toBuffer()
}

function floodFillOutside(data: Uint8Array, width: number, height: number) {
  const outside = new Uint8Array(width * height)
  const stack = [[0, 0]]

  while (stack.length) {
    const [x, y] = stack.pop()!
    if (x < 0 || y < 0 || x >= width || y >= height) continue

    const i = y * width + x
    if (outside[i]) continue // 既に塗った
    if (data[i] === 255) continue // エッジは通れない

    outside[i] = 1

    stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1])
  }

  return outside
}

function isOutside(
  x: number,
  y: number,
  width: number,
  outsideMask: Uint8Array
) {
  return outsideMask[y * width + x] === 1
}

// =============================================================
// Full implementation
// =============================================================

export type ProcessOneTileOptions = {
  // 背景色集合への距離しきい値（マンハッタン距離）
  threshold?: number // default 40

  // threshold 周りの“あいまい帯”幅（0ならハード判定）
  // ※改善点：この値が bgScore(0..255) に反映され、外周連結も“強度付き”になる
  featherWidth?: number // default 10 (おすすめ：5〜15)

  // 外周背景と“確定”する強度のしきい値（0..255）
  // 大きいほど「より背景っぽくないと背景にしない」= 前景保護が強い
  outerCutoff?: number // default 128

  // 「最大成分を選ぶ」ための橋渡し（closing）半径
  // 大きいほど離れた要素が繋がりやすいが、誤結合リスクも増える
  linkRadius?: number // default 8

  // 切り詰め防止のための前景拡張(px)
  pad?: number // default 2

  // エッジを柔らかくする blur 半径(px)
  feather?: number // default 2

  treatAlpha0AsBackground?: boolean // default true
  preserveOriginalAlphaInside?: boolean // default true

  // デバッグ出力（大量I/O回避のためオプション化）
  debug?: boolean
  debugDir?: string // 例: "output/debug"
  debugKey?: string // 例: outputKey
}

/**
 * 1から組み直した processOneTile:
 * - bgCandidate(二値) を廃止し、bgScore(0..255) を作る
 * - 外周からの“背景連結強度”を maximin(widest path) で伝播
 * - outerStrength >= outerCutoff を outerBg として確定
 * - fg を作り、(検出用) closing で橋渡し→最大成分選別→元fgに掛け戻す
 * - pad拡張 + feather blur の edgeSoft を作り、アルファ合成
 */
export async function processOneTile(
  tile: Tile,
  bgColors: readonly RGB[],
  opts?: ProcessOneTileOptions
): Promise<Buffer> {
  const { width, height } = tile
  const data = tile.rgba
  const n = width * height

  const threshold = opts?.threshold ?? 40
  const featherWidth = opts?.featherWidth ?? 10
  const outerCutoff = opts?.outerCutoff ?? 128
  const linkRadius = opts?.linkRadius ?? 8
  const pad = opts?.pad ?? 2
  const feather = opts?.feather ?? 2
  const treatAlpha0AsBackground = opts?.treatAlpha0AsBackground ?? true
  const preserveOriginalAlphaInside = opts?.preserveOriginalAlphaInside ?? true

  /* エッジ検出 -------------------------------------- */

  const dataForEdge = await sharp(data, { raw: { width, height, channels: 4 } })
    .toColorspace('b-w')
    .raw()
    .toBuffer()

  const edge = await sharp(dataForEdge, { raw: { width, height, channels: 1 } })
    .grayscale()
    .convolve({
      width: 5,
      height: 5,
      kernel: [
        -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 24, -1, -1, -1, -1, -1,
        -1, -1, -1, -1, -1, -1, -1,
      ],
    })
    .blur(1.5)
    .threshold(128)
    .toColorspace('b-w')
    .raw()
    .toBuffer({ resolveWithObject: true })

  const _outsideMask = floodFillOutside(
    edge.data,
    edge.info.width,
    edge.info.height
  )
  const outsideMask = new Uint8Array(n)
  for (let i = 0; i < n; i++) outsideMask[i] = _outsideMask[i] ? 255 : 0

  // --------------------------
  // Step 1) bgScore (0..255) を作る
  // 255 = 強く背景っぽい, 0 = 強く前景っぽい
  // --------------------------
  const bgScore = new Uint8Array(n)

  // あいまい帯: [t0..t1] を smoothstep で 0..255 にマップ
  const t0 = threshold - featherWidth
  const t1 = threshold + featherWidth
  const denom = t1 - t0

  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3]!

    if (treatAlpha0AsBackground && a === 0) {
      bgScore[i] = 255
      continue
    }

    const r = data[i * 4 + 0]!
    const g = data[i * 4 + 1]!
    const b = data[i * 4 + 2]!
    const dist = distToBgManhattan(r, g, b, bgColors)

    if (featherWidth > 0 && denom > 0) {
      // x: 0..1（t0以下=0, t1以上=1）
      const x = clamp01((dist - t0) / denom)
      // s: 0..1（0=bg側, 1=fg側）
      const s = smoothstep01(x)
      // bgScore: 255(bg) .. 0(fg)
      bgScore[i] = (255 * (1 - s)) | 0
    } else {
      bgScore[i] = dist <= threshold ? 255 : 0
    }
  }

  // --------------------------
  // Step 2) 外周からの“背景連結強度”を伝播
  // outerStrength: 0..255
  // --------------------------
  const outerStrength = markOuterBackgroundSoft(bgScore, width, height)

  // outerBg(二値)に確定
  // const outerBgBin = new Uint8Array(n) // 1=outer background
  // for (let i = 0; i < n; i++)
  //   outerBgBin[i] = outerStrength[i] >= outerCutoff ? 1 : 0

  const outerBg = await sharp(outerStrength, {
    raw: { width, height, channels: 1 },
  })
    .toColourspace('b-w')
    .dilate(4)
    .median()
    .raw()
    .toBuffer()

  // --------------------------
  // Step 3) fg (0/255) を作る
  // --------------------------
  //const fg = new Uint8Array(n) // 255=foreground, 0=outer background
  //for (let i = 0; i < n; i++) fg[i] = outerBg[i] ? 0 : 255

  const fg = await sharp(outerBg, { raw: { width, height, channels: 1 } })
    .toColourspace('b-w')
    .negate()
    .raw()
    .toBuffer()

  // --------------------------
  // Step 3b) 最大成分選別のための橋渡し（検出用マスクだけ）
  // --------------------------
  // fgForPick = close(fg, linkRadius) してから最大成分だけ残す
  // その結果を元fgに掛け戻して“太りすぎ”を戻す
  // const fgForPick =
  //   linkRadius > 0
  //     ? await closeBinaryMask(fg, width, height, linkRadius)
  //     : fg.slice()

  keepLargestComponent(fg, width, height)

  // fg を fgForPick でマスク（元fgの形状を維持しつつ、選ばれた成分だけ残す）
  //for (let i = 0; i < n; i++) fg[i] = fg[i] && fgForPick[i] ? 255 : 0

  // --------------------------
  // Step 4) pad拡張 → feather blur で edgeSoft(0..255) を作る
  // --------------------------

  //fillHolesBinaryMask(fg, width, height)

  // pad px ぶん膨張 → 余白確保
  const fgSoft = await sharp(fg, { raw: { width, height, channels: 1 } })
    .dilate(4)
    .blur(3)
    .toColourspace('b-w')
    .raw()
    .toBuffer()

  const edgeMask = await sharp(outsideMask, {
    raw: { width, height, channels: 1 },
  })
    .negate()
    .dilate(2)
    .blur(2)
    .toColourspace('b-w')
    .raw()
    .toBuffer()

  // edgeMaskをfgでマスク
  const mask = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const m = (edgeMask[i]! * fg[i]!) / 255
    mask[i] = m > 255 ? 255 : m
  }

  // 膨張マスク境界を feather px ぼかして滑らかに（ギザギザ防止）
  //const fgSoft = feather > 0 ? boxBlurU8(fg, width, height, feather) : fgDilated

  // const core = fgSoft // ここでは fg 自体をコア扱い。必要なら侵食などを追加できる

  // const dilated =
  //   pad > 0 ? await dilateBinaryMask(core, width, height, pad) : core.slice()
  // const edgeSoft =
  //   feather > 0 ? boxBlurU8(dilated, width, height, feather) : dilated

  // --------------------------
  // Step 5) アルファ合成
  // - outerBg: alpha=0
  // - 内側: edgeSoftで縁だけ落とす。preserveOriginalAlphaInsideなら a0 を尊重
  // --------------------------
  for (let i = 0; i < n; i++) {
    const a0 = data[i * 4 + 3]!

    if (outerBg[i]) {
      data[i * 4 + 3] = 0
      continue
    }

    // エッジの外側はalphaを下げる
    // if (isOutside(i % width, (i / width) | 0, width, outsideMask)) {
    //   data[i * 4 + 3] = 0
    //   continue
    // }

    //const m = fgSoft[i]! // 0..255
    const m = mask[i]! // 0..255
    if (preserveOriginalAlphaInside) {
      data[i * 4 + 3] = ((a0 * m) / 255) | 0
    } else {
      data[i * 4 + 3] = m
    }
  }

  // const result = await applyOuterSdfLikeFade(data, fg, width, height, {
  //   threshold: 128,
  //   falloffPx: 40,
  //   strength: 1.0,
  // })

  // --------------------------
  // Debug（任意）
  // --------------------------
  if (opts?.debug && opts.debugDir && opts.debugKey) {
    const dir = `${opts.debugDir}/${opts.debugKey}`
    await dumpMaskPNG(`${dir}/bgScore.png`, bgScore, width, height)
    await dumpMaskPNG(`${dir}/outerStrength.png`, outerStrength, width, height)
    // await dumpMaskPNG(
    //   `${dir}/outerBgBin.png`,
    //   to255Mask(outerBgBin),
    //   width,
    //   height
    // )
    await dumpMaskPNG(`${dir}/outerBg.png`, to255Mask(outerBg), width, height)
    await dumpMaskPNG(`${dir}/fg.png`, fg, width, height)
    //await dumpMaskPNG(`${dir}/fgForPick.png`, fgForPick, width, height)
    //await dumpMaskPNG(`${dir}/fgDilated.png`, fgDilated, width, height)
    await dumpMaskPNG(`${dir}/fgSoft.png`, fgSoft, width, height)
    await dumpMaskPNG(`${dir}/edge.png`, edge.data, width, height)
    //await dumpMaskPNG(`${dir}/result.png`, result, width, height)
    await dumpMaskPNG(`${dir}/mask.png`, mask, width, height)
    await dumpMaskPNG(
      `${dir}/outsideMask.png`,
      to255Mask(outsideMask),
      width,
      height
    )

    //console.log('bgScore', statsU8(bgScore))
    //console.log('outerStrength', statsU8(outerStrength))
    //console.log('outerBg ratio', countNonZero01(outerBg) / n)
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
    threshold: 22,
    featherWidth: 2,
    outerCutoff: 128,
    treatAlpha0AsBackground: true,
    linkRadius: 8,
    pad: 1,
    feather: 5, // for blur
    debug: false,
    debugKey: 'debug',
    debugDir: `output/detection-transparent-v4/${outputKey}`,
  })

  await sharp(processed, {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toFile(
      `output/detection-transparent-v4/${outputKey}/${outputKey}_${imageName}`
    )
}

const imagesDir = 'output/split-test-simple-v2/marmot-2'
// const imagePaths = await fs.readdir(imagesDir)
const imagePaths = ['09.png']

await fs.mkdir(`output/detection-transparent-v4/${outputKey}`, {
  recursive: true,
})
await fs.mkdir(`output/detection-transparent-v4/${outputKey}/debug`, {
  recursive: true,
})

//console.log('Processing images in:', imagePaths)

for (const imagePath of imagePaths) {
  const inputPath = `${imagesDir}/${imagePath}`
  await main(inputPath, path.basename(imagePath))
}
