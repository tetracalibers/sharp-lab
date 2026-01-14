// @ts-check

import sharp from 'sharp'

/**
 * RGBA rawバッファから、四隅パッチの頻出色2つを推定する
 * - patch: 四隅からサンプルする正方形サイズ
 * - quantBits: 1chあたり何bitに丸めるか (5bit=32段階が無難)
 * - minDist: 2色が近すぎる場合を避けるための距離しきい値（量子化後の距離）
 */
export function estimateCheckerColorsFromCornersRGBA(
  rgba,
  width,
  height,
  {
    patch = 12,
    quantBits = 5,
    minDist = 3, // 量子空間での距離（大きいほど「ちゃんと違う2色」を要求）
    alphaMin = 16, // 透明っぽい画素は無視
  } = {}
) {
  const p = Math.max(1, Math.min(patch, width, height))

  const shift = 8 - quantBits // 8bit -> quantBits に落とす
  const bins = new Map() // key(int) -> count

  // 量子化キー化
  const keyOf = (r, g, b) => {
    const rq = r >> shift
    const gq = g >> shift
    const bq = b >> shift
    return (rq << (2 * quantBits)) | (gq << quantBits) | bq
  }

  const addPixel = (x, y) => {
    const idx = (y * width + x) * 4
    const a = rgba[idx + 3]
    if (a < alphaMin) return

    const r = rgba[idx]
    const g = rgba[idx + 1]
    const b = rgba[idx + 2]

    const k = keyOf(r, g, b)
    bins.set(k, (bins.get(k) ?? 0) + 1)
  }

  // 四隅パッチを走査
  const corners = [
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
  const sorted = [...bins.entries()].sort((a, b) => b[1] - a[1])

  const unpack = (k) => {
    const mask = (1 << quantBits) - 1
    const bq = k & mask
    const gq = (k >> quantBits) & mask
    const rq = (k >> (2 * quantBits)) & mask

    // 量子値(0..2^bits-1)を8bit中心値に戻す
    const step = 1 << shift
    const to8 = (q) => Math.min(255, q * step + (step >> 1))
    return [to8(rq), to8(gq), to8(bq)]
  }

  const distQ = (k1, k2) => {
    const mask = (1 << quantBits) - 1
    const b1 = k1 & mask,
      g1 = (k1 >> quantBits) & mask,
      r1 = (k1 >> (2 * quantBits)) & mask
    const b2 = k2 & mask,
      g2 = (k2 >> quantBits) & mask,
      r2 = (k2 >> (2 * quantBits)) & mask
    const dr = r1 - r2,
      dg = g1 - g2,
      db = b1 - b2
    return Math.sqrt(dr * dr + dg * dg + db * db)
  }

  const k1 = sorted[0][0]

  // 2色目は「頻出」かつ「1色目と十分離れている」ものを選ぶ
  let k2 = null
  for (let i = 1; i < sorted.length; i++) {
    const k = sorted[i][0]
    if (distQ(k1, k) >= minDist) {
      k2 = k
      break
    }
  }

  // 近い色しかない場合（市松じゃない/単色背景など）は2色目を諦める
  if (k2 == null) {
    return [unpack(k1)]
  }

  return [unpack(k1), unpack(k2)]
}
// result: rgb(252, 252, 252), rgb(236, 236, 236)

/* -------------------------------------------- */

/**
 * 背景色（最大2色）に近いピクセルを透明化（in-place）
 */
export function keyOutToTransparentRGBA(
  rgba,
  bgColors,
  { tolerance = 45, alphaMin = 16 } = {}
) {
  const tol2 = tolerance * tolerance

  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < alphaMin) continue

    const r = rgba[i],
      g = rgba[i + 1],
      b = rgba[i + 2]
    let isBg = false

    for (const [br, bg, bb] of bgColors) {
      const dr = r - br,
        dg = g - bg,
        db = b - bb
      if (dr * dr + dg * dg + db * db <= tol2) {
        isBg = true
        break
      }
    }
    if (isBg) rgba[i + 3] = 0
  }
}

/* -------------------------------------------- */

/**
 * 画像を rows×cols に等分割して、各タイルを raw RGBA(Buffer) として返す
 * - 端数は最後の行/列で吸収して「端まで」取る
 */
export async function splitImageToTiles(inputPathOrBuffer, rows = 6, cols = 4) {
  const base = sharp(inputPathOrBuffer)
  const meta = await base.metadata()
  if (!meta.width || !meta.height)
    throw new Error('画像サイズを取得できませんでした')

  const W = meta.width
  const H = meta.height

  const tileW = Math.floor(W / cols)
  const tileH = Math.floor(H / rows)

  const tasks = []

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const left = col * tileW
      const top = row * tileH
      const w = col === cols - 1 ? W - left : tileW
      const h = row === rows - 1 ? H - top : tileH

      tasks.push(
        (async () => {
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
            rgba: data, // raw RGBA Buffer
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

/**
 * （メイン）raw RGBA 1枚を、市松推定→透過化→PNG Buffer にする
 * - bgColors を渡せば推定をスキップできる（高速）
 */
export async function removeCheckerboardToTransparent(tile, opts = {}) {
  const {
    // 推定パラメータ
    patch = 12,
    quantBits = 5,
    minDist = 3,

    // キーアウトパラメータ
    tolerance = 45,
    alphaMin = 16,

    // 既知の背景色があるなら渡す（[[r,g,b],[r,g,b]]）
    bgColors: overrideBgColors = null,
  } = opts

  const { rgba, width, height } = tile

  const bgColors =
    overrideBgColors ??
    estimateCheckerColorsFromCornersRGBA(rgba, width, height, {
      patch,
      quantBits,
      minDist,
      alphaMin,
    })

  // bgColors が取れなかったら「何もしない」
  if (!bgColors || bgColors.length === 0) {
    // rawをそのままPNGにして返す（透過処理なし）
    const buffer = await sharp(rgba, {
      raw: { width, height, channels: 4 },
    })
      .png()
      .toBuffer()

    return {
      ...tile,
      buffer,
      bgColors: null,
      skipped: true, // デバッグ用フラグ（任意）
    }
  }

  // in-placeで透過化（元のBufferを壊したくないなら Buffer.from(rgba) でコピー）
  const out = Buffer.from(rgba)
  keyOutToTransparentRGBA(out, bgColors, { tolerance, alphaMin })

  // PNG化して返す
  const buffer = await sharp(out, {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toBuffer()

  return { ...tile, buffer, bgColors }
}

/* -------------------------------------------- */

async function main() {
  const tiles = await splitImageToTiles('images/marmot.jpg', 6, 4)

  // for debug
  // await Promise.all(
  //   tiles.map((t) =>
  //     sharp(t.rgba)
  //       .png()
  //       .toFile(`output/marmot-tiles/marmot_r${t.row}_c${t.col}.png`)
  //   )
  // )

  // 各タイルを透過PNG化
  // 全タイルで同じ市松背景なら、最初の1枚だけ推定してbgColorsを全タイルに渡すと速い
  const first = await removeCheckerboardToTransparent(tiles[0])
  const bg = first.bgColors
  const pngTiles = await Promise.all(
    tiles.map((t) => removeCheckerboardToTransparent(t, { bgColors: bg }))
  )

  await Promise.all(
    pngTiles.map((t) =>
      sharp(t.rgba)
        .png()
        .toFile(`output/marmot-final/marmot_r${t.row}_c${t.col}.png`)
    )
  )
}

main()
