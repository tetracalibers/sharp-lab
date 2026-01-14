import sharp from 'sharp'

export type RGB = readonly [number, number, number]

export type EstimateOptions = {
  patch?: number
  quantBits?: number
  minDist?: number
  alphaMin?: number
}

export type KeyOutOptions = {
  tolerance?: number
  alphaMin?: number
}

export type Tile = {
  row: number
  col: number
  index: number
  width: number
  height: number
  rgba: Buffer // raw RGBA
}

export type RemoveOptions = EstimateOptions &
  KeyOutOptions & {
    bgColors?: ReadonlyArray<RGB> | null
  }

function rgbToHsvApprox(r: number, g: number, b: number) {
  const rf = r / 255,
    gf = g / 255,
    bf = b / 255
  const max = Math.max(rf, gf, bf),
    min = Math.min(rf, gf, bf)
  const v = max
  const s = max === 0 ? 0 : (max - min) / max
  return { s, v }
}

export function despikeAlpha(
  rgba: Uint8Array | Buffer,
  width: number,
  height: number,
  { threshold = 32, keepIfOpaqueNeighbors = 6 } = {}
) {
  const src = Buffer.from(rgba)
  const aidx = (x: number, y: number) => (y * width + x) * 4 + 3

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const a = src[aidx(x, y)]
      if (a >= threshold) continue // 透明じゃないならスキップ

      let opaque = 0
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue
          if (src[aidx(x + dx, y + dy)] >= threshold) opaque++
        }
      }

      // 周囲に不透明が多い透明ピクセル＝誤抜きっぽいので戻す
      if (opaque >= keepIfOpaqueNeighbors) {
        rgba[aidx(x, y)] = 255
      }
    }
  }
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

  console.log('Estimated bg colors:', unpack(k1), unpack(k2))

  return [unpack(k1), unpack(k2)]
}

/* -------------------------------------------- */

/**
 * 背景色（最大2色）に近いピクセルを透明化（in-place）
 */
export function keyOutToTransparentRGBA(
  rgba: Uint8Array | Buffer,
  bgColors: ReadonlyArray<RGB>,
  { tolerance = 45, alphaMin = 16 }: KeyOutOptions = {}
): void {
  const tol2 = tolerance * tolerance

  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3]! < alphaMin) continue

    const r = rgba[i]!
    const g = rgba[i + 1]!
    const b = rgba[i + 2]!
    let isBg = false

    //const { s, v } = rgbToHsvApprox(r, g, b)
    //if (v > 0.92 && s < 0.08) continue // ほぼ白は絶対に抜かない

    for (const [br, bg, bb] of bgColors) {
      const dr = r - br
      const dg = g - bg
      const db = b - bb

      if (dr * dr + dg * dg + db * db <= tol2) {
        isBg = true
        break
      }
    }

    if (isBg) rgba[i + 3] = 0
  }
}

/**
 * 背景色（最大2色）に近いほど alpha を段階的に下げる（フェザー）
 * - cut: ここまでの距離は完全透明
 * - feather: cut からこの幅だけで 0→1 に滑らかに戻す（0なら従来のベタ抜き）
 */
export function keyOutToTransparentRGBA_Feathed(
  rgba: Uint8Array | Buffer,
  bgColors: ReadonlyArray<RGB>,
  {
    cut = 12, // これを小さくすると「確実に背景だけ抜く」寄り
    feather = 30, // これを大きくすると「縁がなめらか」になるが抜きすぎ注意
    alphaMin = 16, // 元から透明っぽい画素は無視

    // ★ 白ボーダー色ハードガード
    protectColor = [255, 252, 253],
    protectDist = 12, // ← ここを調整（重要）

    preserveRGB = false, // trueなら透明化したピクセルのRGBも0にする（必要なら）
  } = {}
) {
  const cut2 = cut * cut
  const outer = cut + feather
  const outer2 = outer * outer

  const protectDist2 = protectDist * protectDist

  // smoothstep(0..1)
  const smooth01 = (t: number) => t * t * (3 - 2 * t)

  for (let i = 0; i < rgba.length; i += 4) {
    const a0 = rgba[i + 3]
    if (a0 < alphaMin) continue

    const r = rgba[i]
    const g = rgba[i + 1]
    const b = rgba[i + 2]

    // ★ ① 白ボーダー色に近ければ絶対に抜かない
    // const max = Math.max(r, g, b)
    // if (max > 255 && protectColor) {
    //   const dr = r - protectColor[0]
    //   const dg = g - protectColor[1]
    //   const db = b - protectColor[2]

    //   if (dr * dr + dg * dg + db * db <= protectDist2) continue
    // }

    // 背景色への最小距離^2
    let d2min = Infinity
    for (const [br, bg, bb] of bgColors) {
      const dr = r - br
      const dg = g - bg
      const db = b - bb
      const d2 = dr * dr + dg * dg + db * db
      if (d2 < d2min) d2min = d2
    }

    // 完全に外なら何もしない
    if (d2min >= outer2) continue

    // 完全に内なら透明化
    if (d2min <= cut2) {
      rgba[i + 3] = 0
      if (preserveRGB) {
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 0
      }
      continue
    }

    // フェザー帯：距離に応じてalphaを落とす
    // t=0(内側境界) -> 0, t=1(外側境界) -> 1
    const d = Math.sqrt(d2min)
    let t = (d - cut) / Math.max(1e-6, feather)
    if (t < 0) t = 0
    if (t > 1) t = 1

    // 0..1 を滑らかにして、元alphaに掛ける
    const w = smooth01(t)
    rgba[i + 3] = Math.round(a0 * w)
  }
}

/* -------------------------------------------- */

/**
 * 画像を rows×cols に等分割して、各タイルを raw RGBA(Buffer) として返す
 * - 端数は最後の行/列で吸収して「端まで」取る
 */
export async function splitImageToTiles(
  inputPathOrBuffer: string | Buffer,
  rows = 6,
  cols = 4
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

export type RemoveResult = Tile & {
  buffer: Buffer // PNG buffer
  bgColors: ReadonlyArray<RGB> | null
  skipped?: boolean
}

/**
 * （メイン）raw RGBA 1枚を、市松推定→透過化→PNG Buffer にする
 * - bgColors を渡せば推定をスキップできる（高速）
 */
export async function removeCheckerboardToTransparent(
  tile: Tile,
  opts: RemoveOptions = {}
): Promise<RemoveResult> {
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
    const buffer = await sharp(rgba, {
      raw: { width, height, channels: 4 },
    })
      .png()
      .toBuffer()

    return {
      ...tile,
      buffer,
      bgColors: null,
      skipped: true,
    }
  }

  // in-placeで透過化（元のBufferを壊したくないなら Buffer.from(rgba) でコピー）
  const out = Buffer.from(rgba)
  keyOutToTransparentRGBA(out, bgColors, { tolerance, alphaMin })

  const buffer = await sharp(out, {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toBuffer()

  return { ...tile, buffer, bgColors: [...bgColors] }
}

export type RemoveFeatheredOptions = EstimateOptions & {
  cut?: number
  feather?: number
  alphaMin?: number
  protectColor?: ReadonlyArray<RGB>
  protectDist?: number
  // 仕上げ（ガタつき軽減）
  despike?: boolean
  despikeThreshold?: number
  despikeKeepIfOpaqueNeighbors?: number
  bgColors?: ReadonlyArray<RGB> | null
}

export async function removeCheckerboardToTransparent_Feathered(
  tile: Tile,
  opts: RemoveFeatheredOptions = {}
) {
  const {
    // 推定パラメータ
    patch = 20,
    quantBits = 6,
    minDist = 3,

    // 透過パラメータ（フェザー用）
    //cut = 18,
    //feather = 10,
    alphaMin = 16,

    // ★ 白ボーダー色ハードガード
    //protectColor = [250, 250, 253],
    //protectDist = 8, // ← ここを調整（重要）

    // 仕上げ（ガタつき軽減）
    despike = false,
    despikeThreshold = 32,
    despikeKeepIfOpaqueNeighbors = 7,

    // 既知の背景色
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
    const buffer = await sharp(rgba, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer()

    return { ...tile, buffer, bgColors: null, skipped: true }
  }

  const out = Buffer.from(rgba)

  // ★ ここをフェザー版に
  keyOutToTransparentRGBA_Feathed(out, bgColors)

  // ★ 任意：誤抜きの穴を埋めて輪郭のガタつきを減らす
  if (despike) {
    despikeAlpha(out, width, height, {
      threshold: despikeThreshold,
      keepIfOpaqueNeighbors: despikeKeepIfOpaqueNeighbors,
    })
  }

  const buffer = await sharp(out, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()

  return { ...tile, buffer, bgColors, skipped: false }
}

/* -------------------------------------------- */

type MODE = 'TILE' | 'WITH_TRANSPARENT' | 'FEATHERED'

async function main(mode: MODE): Promise<void> {
  const tiles = await splitImageToTiles('images/marmot.jpg', 6, 4)

  const transparentFn =
    mode === 'FEATHERED'
      ? removeCheckerboardToTransparent_Feathered
      : removeCheckerboardToTransparent

  // 全タイルで同じ市松背景なら、最初の1枚だけ推定してbgColorsを全タイルに渡すと速い
  const first = await transparentFn(tiles[0]!)
  const bg = first.bgColors

  const pngTiles = await Promise.all(
    tiles.map((t) =>
      transparentFn(t, {
        bgColors: bg,
      })
    )
  )

  const initSharp = (t: RemoveResult) => {
    if (mode === 'WITH_TRANSPARENT' || mode === 'FEATHERED') {
      return sharp(t.buffer)
    } else {
      return sharp(t.rgba, {
        raw: { width: t.width, height: t.height, channels: 4 },
      })
    }
  }

  const outDir = (() => {
    if (mode === 'FEATHERED') return 'output/marmot-feathered-tiles'
    if (mode === 'WITH_TRANSPARENT') return 'output/marmot-transparent-tiles'
    return 'output/marmot-tiles'
  })()

  await Promise.all(
    pngTiles.map((t) =>
      initSharp(t)
        .png()
        //.unflatten()
        .toFile(`${outDir}/marmot_r${t.row}_c${t.col}.png`)
    )
  )
}

void main('FEATHERED')
