/**
 * Grid-aware sticker extractor (cat + text per cell).
 * Pipeline:
 *   raw RGBA -> bg estimate -> fg mask -> CC bboxes -> assign to rows (R) -> assign to cols (C) -> union per cell -> crop.
 *
 * Usage:
 *   node extract-grid.mjs input.jpg out --rows 5 --cols 4
 *
 * Install:
 *   npm i sharp
 */

import sharp from 'sharp'
import fs from 'node:fs/promises'
import path from 'node:path'

/** ---------------- CLI ---------------- */
const argv = process.argv.slice(2)
function getArg(name: string, def: string) {
  const i = argv.indexOf(name)
  if (i === -1) return def
  const v = argv[i + 1]
  if (v == null) return def
  return v
}
const input = argv[0] ?? 'input.jpeg'
const outDir = argv[1] ?? 'out'
const ROWS = parseInt(getArg('--rows', '5'), 10)
const COLS = parseInt(getArg('--cols', '4'), 10)

await fs.mkdir(outDir, { recursive: true })

/** ---------------- Params (tune) ---------------- */
const TH = parseInt(getArg('--th', '28'), 10) // bg distance threshold
const MIN_AREA = parseInt(getArg('--minArea', '1800'), 10) // CC filter
const PAD = parseInt(getArg('--pad', '12'), 10) // crop padding
const DILATE_R = parseInt(getArg('--dilate', '0'), 10) // 0..3

/** ---------------- Helpers ---------------- */
function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v))
}

function median(arr: number[]) {
  const a = arr.slice().sort((x, y) => x - y)
  return a[(a.length / 2) | 0]
}

function sampleCorner(
  raw: Buffer,
  W: number,
  H: number,
  x0: number,
  y0: number,
  w = 40,
  h = 40
) {
  const rs = [],
    gs = [],
    bs = []
  const stride = W * 4
  const x1 = clamp(x0 + w, 0, W)
  const y1 = clamp(y0 + h, 0, H)
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = y * stride + x * 4
      rs.push(raw[i])
      gs.push(raw[i + 1])
      bs.push(raw[i + 2])
    }
  return [median(rs), median(gs), median(bs)]
}

function bboxCenter(b: {
  minX: number
  minY: number
  maxX: number
  maxY: number
}) {
  return { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2 }
}

function union(
  a: {
    minX: number
    minY: number
    maxX: number
    maxY: number
    area?: number
  } | null,
  b: { minX: number; minY: number; maxX: number; maxY: number; area?: number }
) {
  if (!a) return { ...b }
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
    area: (a.area ?? 0) + (b.area ?? 0),
  }
}

function dilate(
  maskIn: Uint8Array<ArrayBuffer>,
  W: number,
  H: number,
  r: number
) {
  if (r <= 0) return maskIn
  const out = new Uint8Array(W * H)
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      if (!maskIn[y * W + x]) continue
      for (let dy = -r; dy <= r; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= H) continue
        for (let dx = -r; dx <= r; dx++) {
          const nx = x + dx
          if (nx < 0 || nx >= W) continue
          out[ny * W + nx] = 1
        }
      }
    }
  return out
}

/**
 * 1D clustering into exactly K buckets via k-means (stable enough for rows/cols).
 * Returns:
 *  - labels[] in [0..K-1]
 *  - centers[] sorted ascending
 */
function kmeans1D(values: number[], K: number, iters = 30) {
  if (values.length === 0) throw new Error('kmeans1D: empty values')
  const vmin = Math.min(...values)
  const vmax = Math.max(...values)

  // init centers evenly
  let centers = Array.from(
    { length: K },
    (_, i) => vmin + ((i + 0.5) * (vmax - vmin)) / K
  )

  let labels = new Array(values.length).fill(0)

  for (let t = 0; t < iters; t++) {
    // assign
    for (let i = 0; i < values.length; i++) {
      let best = 0
      let bestD = Infinity
      for (let k = 0; k < K; k++) {
        const d = Math.abs(values[i] - centers[k])
        if (d < bestD) {
          bestD = d
          best = k
        }
      }
      labels[i] = best
    }

    // recompute
    const sum = new Array(K).fill(0)
    const cnt = new Array(K).fill(0)
    for (let i = 0; i < values.length; i++) {
      const k = labels[i]
      sum[k] += values[i]
      cnt[k] += 1
    }
    let moved = 0
    for (let k = 0; k < K; k++) {
      if (cnt[k] > 0) {
        const next = sum[k] / cnt[k]
        moved += Math.abs(next - centers[k])
        centers[k] = next
      }
    }
    if (moved < 0.01) break
  }

  // sort centers and remap labels to sorted order
  const order = centers.map((c, i) => ({ c, i })).sort((a, b) => a.c - b.c)
  const map = new Array(K)
  const sortedCenters = new Array(K)
  for (let newK = 0; newK < K; newK++) {
    map[order[newK].i] = newK
    sortedCenters[newK] = order[newK].c
  }
  labels = labels.map((k) => map[k])

  return { labels, centers: sortedCenters }
}

/** ---------------- Load image -> mask ---------------- */
const { data: raw, info } = await sharp(input)
  .ensureAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true })

const W = info.width,
  H = info.height
const stride = W * 4

// bg estimate
const c1 = sampleCorner(raw, W, H, 0, 0)
const c2 = sampleCorner(raw, W, H, W - 40, 0)
const c3 = sampleCorner(raw, W, H, 0, H - 40)
const c4 = sampleCorner(raw, W, H, W - 40, H - 40)
const bg = [
  ((c1[0] + c2[0] + c3[0] + c4[0]) / 4) | 0,
  ((c1[1] + c2[1] + c3[1] + c4[1]) / 4) | 0,
  ((c1[2] + c2[2] + c3[2] + c4[2]) / 4) | 0,
]

// foreground mask (L1 distance)
let mask = new Uint8Array(W * H)
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const i = y * stride + x * 4
    const dist =
      Math.abs(raw[i] - bg[0]) +
      Math.abs(raw[i + 1] - bg[1]) +
      Math.abs(raw[i + 2] - bg[2])
    mask[y * W + x] = dist > TH ? 1 : 0
  }
mask = dilate(mask, W, H, DILATE_R)

/** ---------------- Connected Components -> bboxes ---------------- */
const visited = new Uint8Array(W * H)
const boxes = []

function bfs(sx: number, sy: number) {
  const qx = [sx],
    qy = [sy]
  visited[sy * W + sx] = 1
  let minX = sx,
    maxX = sx,
    minY = sy,
    maxY = sy,
    area = 0

  while (qx.length) {
    const x = qx.pop()!
    const y = qy.pop()!
    area++

    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y

    // 4-neighbors
    if (x > 0) {
      const idx = y * W + (x - 1)
      if (!visited[idx] && mask[idx]) {
        visited[idx] = 1
        qx.push(x - 1)
        qy.push(y)
      }
    }
    if (x + 1 < W) {
      const idx = y * W + (x + 1)
      if (!visited[idx] && mask[idx]) {
        visited[idx] = 1
        qx.push(x + 1)
        qy.push(y)
      }
    }
    if (y > 0) {
      const idx = (y - 1) * W + x
      if (!visited[idx] && mask[idx]) {
        visited[idx] = 1
        qx.push(x)
        qy.push(y - 1)
      }
    }
    if (y + 1 < H) {
      const idx = (y + 1) * W + x
      if (!visited[idx] && mask[idx]) {
        visited[idx] = 1
        qx.push(x)
        qy.push(y + 1)
      }
    }
  }
  return { minX, minY, maxX, maxY, area }
}

for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const idx = y * W + x
    if (visited[idx] || !mask[idx]) continue
    const b = bfs(x, y)
    if (b.area >= MIN_AREA) boxes.push(b)
  }

if (boxes.length === 0) {
  console.error('No components found. Try lowering --th or --minArea.')
  process.exit(1)
}

/** ---------------- Row clustering (ROWS) ---------------- */
const centers = boxes.map(bboxCenter)
const ys = centers.map((c) => c.cy)
const { labels: rowLabel } = kmeans1D(ys, ROWS)

/** ---------------- Col clustering per row (COLS) ---------------- */
const cellBboxes = Array.from({ length: ROWS }, () =>
  Array.from({ length: COLS }, () => null)
)

for (let r = 0; r < ROWS; r++) {
  // indices belonging to row r
  const idxs = []
  for (let i = 0; i < boxes.length; i++) if (rowLabel[i] === r) idxs.push(i)

  if (idxs.length === 0) continue

  const xs = idxs.map((i) => centers[i].cx)
  const { labels: colLabel } = kmeans1D(xs, COLS)

  for (let j = 0; j < idxs.length; j++) {
    const i = idxs[j]
    const c = colLabel[j]
    cellBboxes[r][c] = union(cellBboxes[r][c], boxes[i])
  }
}

/** ---------------- Crop per cell ---------------- */
let outCount = 0
for (let r = 0; r < ROWS; r++) {
  for (let c = 0; c < COLS; c++) {
    const b = cellBboxes[r][c]
    if (!b) {
      // 欠損セル（何も入らなかった）
      continue
    }

    const left = clamp(b.minX - PAD, 0, W - 1)
    const top = clamp(b.minY - PAD, 0, H - 1)
    const right = clamp(b.maxX + PAD, 0, W - 1)
    const bottom = clamp(b.maxY + PAD, 0, H - 1)

    const width = right - left + 1
    const height = bottom - top + 1

    const filename = path.join(
      outDir,
      `${String(r).padStart(2, '0')}_${String(c).padStart(2, '0')}.png`
    )

    await sharp(input)
      .extract({ left, top, width, height })
      .png()
      .toFile(filename)

    outCount++
  }
}

console.log(`components kept: ${boxes.length}`)
console.log(`grid: ${ROWS}x${COLS}`)
console.log(`wrote: ${outCount} images -> ${outDir}`)

/**
 * Tuning tips:
 * - 猫/文字が分離しても、この方式では同じセルに入れば union されます。
 * - ただし mask が弱いと文字が「背景扱い」になって欠けるので、--th を少し上げる。
 * - CC が多すぎてノイズが混じるなら --minArea を上げる。
 * - 列/行のクラスタが崩れるなら --dilate を 0 に戻す(くっつきすぎると重心が動く)。
 */
