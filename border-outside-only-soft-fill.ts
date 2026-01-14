import sharp from 'sharp'
import fs from 'fs/promises'

const inputPath = 'output/detection-transparent-v4/marmot-2/marmot-2_11.png'
const outPath = 'output/border-outside-only-soft-fill/marmot-2/marmot-2_11.png'
const outDir = 'output/border-outside-only-soft-fill/marmot-2'

await fs.mkdir(outDir, { recursive: true })

// ========= settings =========

// Red : 98	Green : 124	Blue : 161
const borderColor = { r: 245, g: 245, b: 245, alpha: 1.0 }

// supersampling
const scale = 2 // 2 or 3
const radius = 1 // 元解像度でのボーダー半径
const radius2 = Math.max(1, Math.round(radius * scale))

// mask
const maskThreshold = 32
const denoiseMedian = 3 // 1 / 3 / 5

// anti-alias
const ringBlur = 1 // リングのギザギザ軽減（元解像度換算）
const ringBlur2 = ringBlur * scale

// fill (tint) strength: 0..1
const fillOpacity = 1 // 内部に乗せる色の濃さ（over時）
// fill blend mode: 'over' | 'multiply' | 'overlay' | 'screen' etc.
const fillBlend: sharp.Blend = 'xor'

// ============================

// EXIF回転などを正規化してサイズずれ回避
const meta = await sharp(inputPath).rotate().metadata()
const W = meta.width!
const H = meta.height!
const W2 = W * scale
const H2 = H * scale

// 1) 面マスク(1ch@2x) : alpha -> binary -> denoise
const { data: mask1ch2, info: maskInfo } = await sharp(inputPath)
  .rotate()
  .ensureAlpha()
  .resize(W2, H2, { fit: 'fill', kernel: 'lanczos3' })
  .extractChannel(3)
  .threshold(maskThreshold)
  .median(denoiseMedian)
  .raw()
  .toBuffer({ resolveWithObject: true })

const Mw = maskInfo.width
const Mh = maskInfo.height
const px2 = Mw * Mh

await sharp(mask1ch2, { raw: { width: Mw, height: Mh, channels: 1 } })
  .png()
  .toFile(`${outDir}/marmot-2_09_mask-1ch@${scale}x.png`)

// 2) dilate(2x) via convolve(ones) -> threshold
const k2 = 2 * radius2 + 1
const kernel2 = Array.from({ length: k2 * k2 }, () => 1)

const { data: dilated1ch2 } = await sharp(mask1ch2, {
  raw: { width: Mw, height: Mh, channels: 1 },
})
  .convolve({ width: k2, height: k2, kernel: kernel2 })
  .threshold(1)
  .toColourspace('b-w')
  .raw()
  .toBuffer({ resolveWithObject: true })

await sharp(dilated1ch2, { raw: { width: Mw, height: Mh, channels: 1 } })
  .png()
  .toFile(`${outDir}/marmot-2_09_dilated-1ch@${scale}x.png`)

// 3) 外側リング(2x) = dilated - original (binary)
const ring1ch2 = Buffer.alloc(px2)
for (let i = 0; i < px2; i++) {
  ring1ch2[i] = dilated1ch2[i] !== 0 && mask1ch2[i] === 0 ? 255 : 0
}

// 3.5) ring anti-alias (optional but recommended)
const ringSoft1ch2 = await sharp(ring1ch2, {
  raw: { width: Mw, height: Mh, channels: 1 },
})
  .blur(ringBlur2)
  .toColourspace('b-w')
  .raw()
  .toBuffer()

await sharp(ringSoft1ch2, { raw: { width: Mw, height: Mh, channels: 1 } })
  .png()
  .toFile(`${outDir}/marmot-2_09_ring-1ch@${scale}x.png`)

// 4) 1ch -> RGBA mask builder
function mask1chToMaskPng(buf1ch: Buffer, w: number, h: number) {
  const px = w * h
  const rgba = Buffer.alloc(px * 4)
  for (let i = 0; i < px; i++) {
    const a = buf1ch[i]
    rgba[i * 4 + 0] = 255
    rgba[i * 4 + 1] = 255
    rgba[i * 4 + 2] = 255
    rgba[i * 4 + 3] = a
  }
  return sharp(rgba, { raw: { width: w, height: h, channels: 4 } })
    .png()
    .toBuffer()
}

// 5) 内部 tint 用レイヤー（mask1ch2 で切り抜く）
const fillMaskPng2 = await mask1chToMaskPng(mask1ch2, Mw, Mh)
await sharp(fillMaskPng2)
  .png()
  .toFile(`${outDir}/marmot-2_09_fill-mask@${scale}x.png`)

let fillLayer2 = await sharp({
  create: {
    width: Mw,
    height: Mh,
    channels: 4,
    // alpha を fillOpacity にして「色の強さ」を調整
    background: { ...borderColor, alpha: borderColor.alpha * fillOpacity },
  },
})
  .composite([{ input: fillMaskPng2, blend: 'dest-in' }])
  .png()
  .toBuffer()

await sharp(fillLayer2)
  .png()
  .toFile(`${outDir}/marmot-2_09_fill-layer@${scale}x.png`)

// 6) 外側ボーダー用レイヤー（ringSoft1ch2 で切り抜く）
const ringMaskPng2 = await mask1chToMaskPng(ringSoft1ch2, Mw, Mh)
await sharp(ringMaskPng2)
  .png()
  .toFile(`${outDir}/marmot-2_09_ring-mask@${scale}x.png`)

let borderLayer2 = await sharp({
  create: { width: Mw, height: Mh, channels: 4, background: borderColor },
})
  .composite([{ input: ringMaskPng2, blend: 'dest-in' }])
  .png()
  .toBuffer()

await sharp(borderLayer2)
  .png()
  .toFile(`${outDir}/marmot-2_09_border-layer@${scale}x.png`)

// 7) 合成先（2x base）を作って実寸に合わせる（サイズずれ対策）
const base2 = sharp(inputPath)
  .rotate()
  .ensureAlpha()
  .resize(W2, H2, { fit: 'fill', kernel: 'lanczos3' })

const base2Meta = await base2.clone().metadata()
const Bw = base2Meta.width!
const Bh = base2Meta.height!

// ★必ず合成先に揃える
fillLayer2 = await sharp(fillLayer2)
  .resize(Bw, Bh, { fit: 'fill' })
  .png()
  .toBuffer()
borderLayer2 = await sharp(borderLayer2)
  .resize(Bw, Bh, { fit: 'fill' })
  .png()
  .toBuffer()

const holeFill = await sharp(fillLayer2)
  .composite([
    {
      input: await sharp(inputPath)
        .resize(Bw, Bh, { fit: 'fill' })
        .dilate(1)
        .png()
        .toBuffer(),
      blend: 'dest-over',
    },
  ])
  ///.dilate(1)
  .png()
  .toBuffer()

await sharp(holeFill)
  .png()
  .toFile(`${outDir}/marmot-2_09_hole-fill@${scale}x.png`)

// 8) base -> fill(tint) -> border を合成し、最後に元サイズへ戻す
await base2
  .composite([
    { input: holeFill, blend: 'dest-over' }, // 内部へ色を“被せる”
    //{ input: borderLayer2, blend: 'over' }, // 外側ボーダー
  ])
  .resize(W, H, { fit: 'fill', kernel: 'lanczos3' })
  .png()
  .toFile(outPath)
