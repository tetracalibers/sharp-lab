import sharp from 'sharp'
import fs from 'node:fs/promises'
import path from 'node:path'

const input = 'images/marmot.jpg'
const outDir = 'output/split-test-simple/marmot'
await fs.mkdir(outDir, { recursive: true })

const { data, info } = await sharp(input)
  .ensureAlpha()
  // catの場合は7
  // marmotの場合は
  .dilate(8)
  .raw()
  .toBuffer({ resolveWithObject: true })

const W = info.width,
  H = info.height
const stride = W * 4

// 1) 背景色推定: 四隅を小さくサンプルして中央値
function sampleCorner(x0: number, y0: number, w = 40, h = 40) {
  const rs = [],
    gs = [],
    bs = []
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++) {
      const i = y * stride + x * 4
      rs.push(data[i])
      gs.push(data[i + 1])
      bs.push(data[i + 2])
    }
  rs.sort((a, b) => a - b)
  gs.sort((a, b) => a - b)
  bs.sort((a, b) => a - b)
  return [
    rs[(rs.length / 2) | 0],
    gs[(gs.length / 2) | 0],
    bs[(bs.length / 2) | 0],
  ]
}

const c1 = sampleCorner(0, 0)
const c2 = sampleCorner(W - 40, 0)
const c3 = sampleCorner(0, H - 40)
const c4 = sampleCorner(W - 40, H - 40)

// 角の平均（中央値同士の平均でOK）
const bg = [
  ((c1[0] + c2[0] + c3[0] + c4[0]) / 4) | 0,
  ((c1[1] + c2[1] + c3[1] + c4[1]) / 4) | 0,
  ((c1[2] + c2[2] + c3[2] + c4[2]) / 4) | 0,
]

// 2) 背景との差で前景マスク（しきい値は要調整）
const TH = 42 // 小さいほど厳しく前景が減る
const mask = new Uint8Array(W * H) // 1=前景, 0=背景
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const i = y * stride + x * 4
    const dr = data[i] - bg[0]
    const dg = data[i + 1] - bg[1]
    const db = data[i + 2] - bg[2]
    const dist = Math.abs(dr) + Math.abs(dg) + Math.abs(db) // L1
    mask[y * W + x] = dist > TH ? 1 : 0
  }

// 3) 連結成分ラベリング（4近傍）
const visited = new Uint8Array(W * H)
const boxes = []
const MIN_AREA = 8000 // 小片を除外（文字だけの塊等）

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

    // neighbors
    const n = [
      [x - 1, y],
      [x + 1, y],
      [x, y - 1],
      [x, y + 1],
    ]
    for (const [nx, ny] of n) {
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
      const idx = ny * W + nx
      if (visited[idx]) continue
      if (!mask[idx]) continue
      visited[idx] = 1
      qx.push(nx)
      qy.push(ny)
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

// 4) bbox を並べ替え（上→下、左→右）
// まず y でクラスタリングして行を作ると安定
boxes.sort((a, b) => a.minY - b.minY || a.minX - b.minX)

// 5) 余白を足して crop
const PAD = 4
let k = 0
for (const b of boxes) {
  const left = Math.max(0, b.minX - PAD)
  const top = Math.max(0, b.minY - PAD)
  const right = Math.min(W - 1, b.maxX + PAD)
  const bottom = Math.min(H - 1, b.maxY + PAD)

  const width = right - left + 1
  const height = bottom - top + 1

  await sharp(input)
    .extract({ left, top, width, height })
    .png()
    .toFile(path.join(outDir, `${String(k++).padStart(2, '0')}.png`))
}

console.log('boxes:', boxes.length)
