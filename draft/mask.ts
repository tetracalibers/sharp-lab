import sharp from 'sharp'

export type RGB = readonly [number, number, number]

export type EstimateOptions = {
  patch?: number
  quantBits?: number
  minDist?: number
  alphaMin?: number
}

/**
 * RGBA rawバッファから、四隅パッチの頻出色2つを推定する
 * - patch: 四隅からサンプルする正方形サイズ
 * - quantBits: 1chあたり何bitに丸めるか (5bit=32段階が無難)
 * - minDist: 2色が近すぎる場合を避けるための距離しきい値（量子化後の距離）
 */
export function estimateCheckerColorsFromCornersRGBA(
  rgba: Uint8Array | Buffer,
  width: number,
  height: number,
  {
    patch = 12,
    quantBits = 5,
    minDist = 3, // 量子空間での距離（大きいほど「ちゃんと違う2色」を要求）
    alphaMin = 16, // 透明っぽい画素は無視
  }: EstimateOptions = {}
): RGB[] | null {
  const p = Math.max(1, Math.min(patch, width, height))
  const shift = 8 - quantBits // 8bit -> quantBits に落とす

  // key(int) -> count
  const bins = new Map<number, number>()

  // 量子化キー化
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

  // 四隅パッチを走査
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

  if (bins.size === 0) {
    // 全部透明とかでサンプル取れなかった
    return null
  }

  // 出現数でソート（多い順）
  const sorted = Array.from(bins.entries()).sort((a, b) => b[1] - a[1])

  const unpack = (k: number): RGB => {
    const mask = (1 << quantBits) - 1
    const bq = k & mask
    const gq = (k >> quantBits) & mask
    const rq = (k >> (2 * quantBits)) & mask

    // 量子値(0..2^bits-1)を8bit中心値に戻す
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

  // 2色目は「頻出」かつ「1色目と十分離れている」ものを選ぶ
  let k2: number | null = null
  for (let i = 1; i < sorted.length; i++) {
    const k = sorted[i]![0]
    if (distQ(k1, k) >= minDist) {
      k2 = k
      break
    }
  }

  // 近い色しかない場合（市松じゃない/単色背景など）は2色目を諦める
  if (k2 == null) {
    return [unpack(k1)]
  }

  const packed = [unpack(k1), unpack(k2)]
  console.log('Estimated bg colors:', packed[0], packed[1])

  return packed
}

// 背景色判定：指定した bgColors のどれかに近ければ背景扱い
function isBackgroundColor(
  r: number,
  g: number,
  b: number,
  bgColors: ReadonlyArray<RGB>,
  threshold: number
) {
  // マンハッタン距離（|dr|+|dg|+|db|）で判定（軽くて実用的）
  for (const [br, bg, bb] of bgColors) {
    const dist = Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb)
    if (dist <= threshold) return true
  }
  return false
}

/**
 * 二値マスク(0/255)を radius 回だけ膨張させる（8近傍）。
 * radius=4 なら「最大4px」外へ広がる。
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

    // 8近傍 + 自分 を OR する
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

async function main() {
  const inputPath = 'output/marmot-tiles/marmot_r5_c2.png'
  const outputPath = 'output/mask/marmot_r5_c2_masked.png'

  // 調整ポイント
  const pad = 3 // ここが「イラスト周囲 4px 余白」
  const threshold = 100 // 背景色との距離(マンハッタン)の許容

  // 画像を RGBA raw で読む（アルファあっても OK）
  const img = sharp(inputPath).ensureAlpha()
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = info // channels は 4 になるはず

  if (channels !== 4) {
    throw new Error(`Unexpected channels: ${channels} (expected 4)`)
  }

  const bgColors = estimateCheckerColorsFromCornersRGBA(data, width, height)
  if (bgColors == null || bgColors.length === 0) {
    throw new Error('Failed to estimate background colors')
  }

  // 1) 背景判定して「keepマスク」作成 (255=残す, 0=消す)
  //    ここでは「背景っぽい色なら消す」「それ以外は残す」
  const keep = new Uint8Array(width * height)

  for (let i = 0; i < width * height; i++) {
    const r = data[i * 4 + 0]
    const g = data[i * 4 + 1]
    const b = data[i * 4 + 2]
    const a = data[i * 4 + 3]

    // もともと透明なところはそのまま消す扱い
    if (a === 0) {
      keep[i] = 0
      continue
    }

    const isBg = isBackgroundColor(r, g, b, bgColors, threshold)
    keep[i] = isBg ? 0 : 255
  }

  // 2) pad px ぶん “膨張(dilate)” して、イラスト外周に余白を確保
  //    keep=255 領域を外側に広げる（=余白部分も「残す」にする）
  const keepDilated = dilateBinaryMask(keep, width, height, pad)

  // 3) 元画像の alpha を keepDilated でマスクして外側だけ透過
  //    alpha = alpha * (keepDilated / 255)
  for (let i = 0; i < width * height; i++) {
    const mask = keepDilated[i] // 0 or 255
    const alpha = data[i * 4 + 3]
    data[i * 4 + 3] = (alpha * mask) / 255
  }

  // 出力（透過png）
  await sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toFile(outputPath)

  console.log(`Saved: ${outputPath}`)
}

main()
