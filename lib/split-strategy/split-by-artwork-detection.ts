import sharp from 'sharp'

/**
 * RGBAから2値マスクを作る（1:絵, 0:背景）
 * threshold: alphaがこれ以上なら絵扱い
 */
export function maskFromAlpha(
  rgba: Uint8Array | Buffer,
  width: number,
  height: number,
  { threshold = 32 } = {}
) {
  const mask = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    mask[p] = rgba[i + 3] >= threshold ? 1 : 0
  }

  // for debug
  let minA = 255,
    maxA = 0
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i]
    if (a < minA) minA = a
    if (a > maxA) maxA = a
  }
  console.log({ minA, maxA })

  return mask
}

interface ComponentRect {
  left: number
  top: number
  width: number
  height: number
  area: number
  cx: number
  cy: number
}

/**
 * 2値マスク(0/1)から連結成分の外接矩形を抽出（4近傍）
 */
export function findComponents(
  mask: Uint8Array,
  width: number,
  height: number,
  {
    minArea = 200, // 小ゴミ除去
    pad = 2, // 切り出し時の余白
  } = {}
): ComponentRect[] {
  const visited = new Uint8Array(mask.length)
  const rects = []

  const idx = (x: number, y: number) => y * width + x

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i0 = idx(x, y)
      if (!mask[i0] || visited[i0]) continue

      // BFS
      let minX = x,
        maxX = x,
        minY = y,
        maxY = y
      let area = 0
      const qx = [x]
      const qy = [y]
      visited[i0] = 1

      for (let q = 0; q < qx.length; q++) {
        const cx = qx[q],
          cy = qy[q]
        area++

        if (cx < minX) minX = cx
        if (cx > maxX) maxX = cx
        if (cy < minY) minY = cy
        if (cy > maxY) maxY = cy

        // 4近傍
        const n = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ]
        for (const [nx, ny] of n) {
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue
          const ni = idx(nx, ny)
          if (!mask[ni] || visited[ni]) continue
          visited[ni] = 1
          qx.push(nx)
          qy.push(ny)
        }
      }

      if (area < minArea) continue

      // pad付きで画像範囲にクランプ
      const left = Math.max(0, minX - pad)
      const top = Math.max(0, minY - pad)
      const right = Math.min(width, maxX + 1 + pad)
      const bottom = Math.min(height, maxY + 1 + pad)

      rects.push({
        left,
        top,
        width: right - left,
        height: bottom - top,
        area,
        cx: (left + right) / 2,
        cy: (top + bottom) / 2,
      })
    }
  }

  return rects
}

function median(arr: number[]) {
  const a = [...arr].sort((x, y) => x - y)
  const m = Math.floor(a.length / 2)
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

export function autoRowTolerance(
  rects: ComponentRect[],
  { factor = 0.5, min = 8, max = 80 } = {}
) {
  const hs = rects.map((r) => r.height)
  const medH = median(hs)
  const t = medH * factor
  return Math.max(min, Math.min(max, t))
}

export function groupRectsIntoRows(
  rects: ComponentRect[],
  {
    rowTolerance = 20, // これが肝。絵の高さや間隔に合わせて調整
  } = {}
) {
  const sorted = [...rects].sort((a, b) => a.cy - b.cy)

  const rows = []
  for (const r of sorted) {
    let placed = false

    for (const row of rows) {
      // 行の代表cy（平均）に近ければ同じ行
      if (Math.abs(r.cy - row.cy) <= rowTolerance) {
        row.items.push(r)
        // 代表値更新
        row.cy = row.items.reduce((s, x) => s + x.cy, 0) / row.items.length
        placed = true
        break
      }
    }

    if (!placed) rows.push({ cy: r.cy, items: [r] })
  }

  // 各行を左→右に
  for (const row of rows) row.items.sort((a, b) => a.cx - b.cx)

  // 行を上→下に
  rows.sort((a, b) => a.cy - b.cy)

  return rows.map((r) => r.items)
}

export async function extractByRects(
  input: string | Buffer,
  rects: ComponentRect[],
  outDir = null
) {
  const results = []
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]
    const { data, info } = await sharp(input)
      .extract(r)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })

    results.push({
      index: i,
      rect: r,
      rgba: data,
      width: info.width,
      height: info.height,
    })

    // 保存したいなら
    // if (outDir) await pipeline.toFile(`${outDir}/tile_${i}.png`);
  }
  return results
}

export type Tile = {
  index: number
  width: number
  height: number
  rgba: Buffer // raw RGBA
}

export async function splitByArtworkDetection(
  input: string | Buffer
): Promise<Tile[]> {
  // 1) まず全体画像を「背景透過」して RGBA を得る（白ボーダー保護あり）
  const { data, info } = await sharp(input)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  // ここで「市松抜き」を全体にかけたいなら：
  // ※ 既存の removeCheckerboardToTransparent は tile前提だったので
  //    同等のキーアウト関数を “全体RGBA” に直接適用するのが良いです。
  // いったん例として「すでにoutが透過済み」とするなら data を使う

  // 2) alphaからマスク化
  const mask = maskFromAlpha(data, info.width, info.height, { threshold: 8 })

  // for debug: マスク画像保存
  await sharp(Buffer.from(mask), {
    raw: { width: info.width, height: info.height, channels: 1 },
  })
    .toColourspace('b-w')
    .toFile('output/mask-debug.png')

  // 3) 連結成分→矩形
  const rects = findComponents(mask, info.width, info.height, {
    minArea: 500,
    pad: 3,
  })

  // for debug
  console.log('rects:', rects.length)
  if (rects[0]) console.log('first rect:', rects[0])
  // マスクの前景率（1の割合）
  let ones = 0
  for (const v of mask) ones += v ? 1 : 0
  console.log('mask foreground ratio:', ones / mask.length)

  // 4) 行グルーピング（必要なら）
  const rowTolerance = autoRowTolerance(rects, { factor: 0.5 })
  const rows = groupRectsIntoRows(rects, { rowTolerance })

  // 5) 上→下・左→右の順に平坦化
  const ordered = rows.flat()

  // 6) 切り出し
  const tiles = await extractByRects(input, ordered)

  return tiles
}
