// 横方向の連結をシビアにしたver.

import sharp from 'sharp'
import fs from 'node:fs/promises'
import path from 'node:path'

const input = 'images/marmot-2.jpg'
const outDir = 'output/split-test-simple-v2/marmot-2'
await fs.mkdir(outDir, { recursive: true })

// images/marmot.jpg, images/cat.jpg なら 5
const strength = 3 // 奇数推奨（3,5,7,...）
const { data, info } = await sharp(input)
  .ensureAlpha()
  .dilate(4) // images/marmot.jpg, images/cat.jpg なら 5
  .convolve({
    width: 3,
    height: strength,
    kernel: Array.from({ length: strength }, () => [0, 1, 0]).flat(),
  })
  .raw()
  .toBuffer({ resolveWithObject: true })

// for debug: data to png
sharp(data, {
  raw: {
    width: info.width,
    height: info.height,
    channels: 1,
  },
})
  .toFile(path.join(outDir, `debug-mask.png`))
  .then(() => {
    console.log('debug mask saved')
  })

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
const TH = 28 // 小さいほど厳しく前景が減る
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
const boxes: {
  minX: number
  minY: number
  maxX: number
  maxY: number
  area: number
}[] = []
const MIN_AREA = 8000

// 縦方向にどれだけギャップを跨ぐか（例: 3なら最大3pxの空白を跨いで連結）
const V_GAP = 7

// 縦ジャンプ時に「同じ列っぽい」とみなすためのX許容（px）
// 大きくしすぎると隣アイテムを縦に繋げるので注意（まず 1〜3 推奨）
const V_X_TOL = 0

function isFg(x: number, y: number) {
  return x >= 0 && y >= 0 && x < W && y < H && mask[y * W + x]
}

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

    // --- 1) 横方向: 完全隣接のみ (4近傍の左右) -------------------
    // 1pxでも空白があれば繋がらない。これが「横はくっついてないと連結しない」。
    {
      const nx = x - 1,
        ny = y
      if (nx >= 0) {
        const idx = ny * W + nx
        if (!visited[idx] && mask[idx]) {
          visited[idx] = 1
          qx.push(nx)
          qy.push(ny)
        }
      }
    }
    {
      const nx = x + 1,
        ny = y
      if (nx < W) {
        const idx = ny * W + nx
        if (!visited[idx] && mask[idx]) {
          visited[idx] = 1
          qx.push(nx)
          qy.push(ny)
        }
      }
    }

    // --- 2) 縦方向: “数px離れていても” 連結扱い --------------------
    // y-1..y-V_GAP, y+1..y+V_GAP まで探索し、
    // 途中に空白があっても、先に前景があれば「縦に繋がっている」とみなす。
    //
    // ただし誤結合防止のため、探索は x±V_X_TOL の範囲に制限して「同じ列っぽさ」を担保する。
    for (let dy = 1; dy <= V_GAP; dy++) {
      // 上方向
      const ty = y - dy
      if (ty >= 0) {
        for (let dx = -V_X_TOL; dx <= V_X_TOL; dx++) {
          const tx = x + dx
          if (tx < 0 || tx >= W) continue
          const tidx = ty * W + tx
          if (visited[tidx]) continue
          if (!mask[tidx]) continue
          visited[tidx] = 1
          qx.push(tx)
          qy.push(ty)
        }
      }
      // 下方向
      const by = y + dy
      if (by < H) {
        for (let dx = -V_X_TOL; dx <= V_X_TOL; dx++) {
          const bx = x + dx
          if (bx < 0 || bx >= W) continue
          const bidx = by * W + bx
          if (visited[bidx]) continue
          if (!mask[bidx]) continue
          visited[bidx] = 1
          qx.push(bx)
          qy.push(by)
        }
      }
    }
  }

  return { minX, minY, maxX, maxY, area }
}

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const idx = y * W + x
    if (visited[idx] || !mask[idx]) continue
    const b = bfs(x, y)
    if (b.area >= MIN_AREA) boxes.push(b)
  }
}

// 4) bbox を並べ替え（上→下、左→右）
// まず y でクラスタリングして行を作ると安定
boxes.sort((a, b) => a.minY - b.minY || a.minX - b.minX)

// 5) 余白を足して crop
const PAD = 8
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
