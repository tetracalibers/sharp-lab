import sharp from 'sharp'
import fs from 'fs/promises'

/* parameters --------------------------------- */

// 調整ポイント
const pad = 3 // 余白 (px)
const threshold = 100 // 背景判定の中心値（マンハッタン距離）
const feather = 2 // ふちの滑らかさ（px）: 1〜3が無難

// ソフトマスク用：threshold の前後で滑らかに遷移させる幅
// 例: dist <= (threshold - featherWidth) は背景寄り(0)
//     dist >= (threshold + featherWidth) は前景寄り(255)
const featherWidth = 24 // ここは画像次第。ギザつくなら増やす、抜けが甘いなら減らす

const inputPath = 'output/split-test-simple-v2/marmot-2/11.png'
const outputKey = 'marmot-2_11'
await fs.mkdir(`output/mask-blur-tiles-v2/${outputKey}`, { recursive: true })

const rows = 1
const cols = 1

/* -------------------------------------------- */

export type Tile = {
  row: number
  col: number
  index: number
  width: number
  height: number
  rgba: Buffer // raw RGBA
}

/**
 * 画像を rows×cols に等分割して、各タイルを raw RGBA(Buffer) として返す
 * - 端数は最後の行/列で吸収して「端まで」取る
 */
export async function splitImageToTiles(
  inputPathOrBuffer: string | Buffer,
  rows: number,
  cols: number
): Promise<Tile[]> {
  const base = sharp(inputPathOrBuffer)
  const meta = await base.metadata()

  if (!meta.width || !meta.height) {
    throw new Error('画像サイズを取得できませんでした')
  }

  const W = meta.width
  const H = meta.height

  const tileW = Math.floor(W / cols)
  const tileH = Math.floor(H / rows)

  const tasks: Array<Promise<Tile>> = []

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const left = col * tileW
      const top = row * tileH
      const w = col === cols - 1 ? W - left : tileW
      const h = row === rows - 1 ? H - top : tileH

      tasks.push(
        (async (): Promise<Tile> => {
          const { data, info } = await sharp(inputPathOrBuffer)
            .extract({ left, top, width: w, height: h })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true })

          return {
            row,
            col,
            index: row * cols + col,
            width: info.width,
            height: info.height,
            rgba: data,
          }
        })()
      )
    }
  }

  const tiles = await Promise.all(tasks)
  tiles.sort((a, b) => a.index - b.index)
  return tiles
}

/* -------------------------------------------- */

export type RGB = readonly [number, number, number]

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
    return [to8(rq), to8(gq), to8(bq)] as const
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

// --------- ここから「ギザギザ防止」用ユーティリティ ---------

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x
}

// smoothstep(0..1)
function smoothstep01(x: number): number {
  // x*x*(3-2x)
  return x * x * (3 - 2 * x)
}

// 背景色との距離（マンハッタン）を返す：小さいほど背景っぽい
function distToBgManhattan(
  r: number,
  g: number,
  b: number,
  bgColors: ReadonlyArray<RGB>
): number {
  let best = Infinity
  for (const [br, bg, bb] of bgColors) {
    const d = Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb)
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

// --------- ここまでユーティリティ ---------

async function processOneTile(tile: Tile, bgColors: ReadonlyArray<RGB>) {
  const { width, height, rgba: data } = tile

  const n = width * height

  // 1) 背景距離から「ソフトマスク(0..255)」を作る（縁を滑らかに）
  //    ※ここでは「色だけ」で判定するマスクを作り、最後に元αと合成する
  const softMask = new Uint8Array(n)

  // 2) pad のための「コア（確実に前景）」二値マスクも作る
  //    → これを dilate して余白を確保し、さらに blur で境界を滑らかにする
  const core = new Uint8Array(n)

  const t0 = threshold - featherWidth
  const t1 = threshold + featherWidth

  for (let i = 0; i < n; i++) {
    const r = data[i * 4 + 0]!
    const g = data[i * 4 + 1]!
    const b = data[i * 4 + 2]!
    const a = data[i * 4 + 3]!

    if (a === 0) {
      softMask[i] = 0
      core[i] = 0
      continue
    }

    const dist = distToBgManhattan(r, g, b, bgColors)

    // 0..1 に正規化して smoothstep
    const x = clamp01((dist - t0) / (t1 - t0))
    const s = smoothstep01(x) // 0:背景 / 1:前景
    softMask[i] = (s * 255) | 0

    // コアは少し厳しめ（前景と確信できる領域だけ 255）
    // dist がしきい値より十分大きいところをコアにする
    core[i] = dist >= threshold + featherWidth ? 255 : 0
  }

  // 3) コアを pad px ぶん膨張 → 余白確保
  const dilated = dilateBinaryMask(core, width, height, pad)

  // 4) 膨張マスク境界を feather px ぼかして滑らかに（ギザギザ防止）
  const dilatedSoft = boxBlurU8(dilated, width, height, feather)

  // for debug
  await sharp(dilatedSoft, {
    raw: { width, height, channels: 1 },
  })
    .png()
    .toFile(
      `output/mask-blur-tiles-v2/${outputKey}/${outputKey}_r${tile.row}_c${tile.col}_dilatedSoft.png`
    )

  // 5) 最終マスク = max(ソフトマスク, ぼかした膨張マスク)
  //    それを元画像αに掛け合わせて出力
  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3]!
    const m = softMask[i]! > dilatedSoft[i]! ? softMask[i]! : dilatedSoft[i]!
    data[i * 4 + 3] = ((a * m) / 255) | 0
  }

  return data
}

async function main() {
  const img = sharp(inputPath).ensureAlpha()
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = info
  if (channels !== 4)
    throw new Error(`Unexpected channels: ${channels} (expected 4)`)

  const bgColors = estimateCheckerColorsFromCornersRGBA(data, width, height)
  if (bgColors == null || bgColors.length === 0) {
    throw new Error('Failed to estimate background colors')
  }

  const tiles = await splitImageToTiles(inputPath, rows, cols)
  // loop over tiles by Promise.all
  const processedTiles = await Promise.all(
    tiles.map((tile) => processOneTile(tile, bgColors))
  )

  // それぞれ画像化
  await Promise.all(
    processedTiles.map((tileData, i) => {
      const tile = tiles[i]
      const tilePath = `output/mask-blur-tiles-v2/${outputKey}/${outputKey}_r${tile.row}_c${tile.col}.png`

      const { width, height } = tile
      return sharp(tileData, {
        raw: { width, height, channels: 4 },
      })
        .png()
        .toFile(tilePath)
    })
  )
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
