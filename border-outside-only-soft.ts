import sharp from 'sharp'
import fs from 'fs/promises'

const inputPath = 'output/detection-transparent-v4/marmot-2/marmot-2_09.png'
const outPath = 'output/border-outside-only-soft/marmot-2/marmot-2_09.png'
const outDir = 'output/border-outside-only-soft/marmot-2'

await fs.mkdir(outDir, { recursive: true })

const borderColor = { r: 233, g: 233, b: 233, alpha: 1.0 }

const scale = 2
const radius = 1
const radius2 = Math.max(1, Math.round(radius * scale))

const maskThreshold = 32
const denoiseMedian = 3

const ringBlur = 0.8
const ringBlur2 = ringBlur * scale

// ★ rotate() を入れてEXIF回転を正規化（サイズずれの温床）
const meta = await sharp(inputPath).rotate().metadata()
const W = meta.width!
const H = meta.height!
const W2 = W * scale
const H2 = H * scale

// 1) mask (2x)
const { data: mask1ch2, info: maskInfo } = await sharp(inputPath)
  .rotate()
  .ensureAlpha()
  .resize(W2, H2, { fit: 'fill', kernel: 'lanczos3' })
  .extractChannel(3)
  .threshold(maskThreshold)
  .median(denoiseMedian)
  .raw()
  .toBuffer({ resolveWithObject: true })

// 念のため：mask側の実寸を信じる
const Mw = maskInfo.width
const Mh = maskInfo.height

// debug
await sharp(mask1ch2, { raw: { width: Mw, height: Mh, channels: 1 } })
  .png()
  .toFile(`${outDir}/marmot-2_09_mask-1ch@${scale}x.png`)

// 2) dilate (2x)
const k2 = 2 * radius2 + 1
const kernel2 = Array.from({ length: k2 * k2 }, () => 1)

const { data: dilated1ch2, info: dilInfo } = await sharp(mask1ch2, {
  raw: { width: Mw, height: Mh, channels: 1 },
})
  .convolve({ width: k2, height: k2, kernel: kernel2 })
  .threshold(1)
  .toColourspace('b-w')
  .raw()
  .toBuffer({ resolveWithObject: true })

// 3) ring (2x)
const px2 = Mw * Mh
const ring1ch2 = Buffer.alloc(px2)
for (let i = 0; i < px2; i++) {
  const d = dilated1ch2[i]
  const o = mask1ch2[i]
  ring1ch2[i] = d > o ? 255 : 0
}
//ring1ch2[i] = dilated1ch2[i] !== 0 && mask1ch2[i] === 0 ? 255 : 0

// 4) ring -> RGBA mask (2x)
const ringRGBA2 = Buffer.alloc(px2 * 4)
for (let i = 0; i < px2; i++) {
  const a = ring1ch2[i]
  ringRGBA2[i * 4 + 0] = 255
  ringRGBA2[i * 4 + 1] = 255
  ringRGBA2[i * 4 + 2] = 255
  ringRGBA2[i * 4 + 3] = a
}

const ringMaskPng2 = await sharp(ringRGBA2, {
  raw: { width: Mw, height: Mh, channels: 4 },
})
  .png()
  .toBuffer()

// for debug
await sharp(ringMaskPng2)
  .png()
  .toFile(`${outDir}/marmot-2_09_ring-mask@${scale}x.png`)

// 5) border layer (2x)
let borderLayer2 = await sharp({
  create: { width: Mw, height: Mh, channels: 4, background: borderColor },
})
  .composite([{ input: ringMaskPng2, blend: 'dest-in' }])
  .png()
  .toBuffer()

// 6) 合成先（2x input）を先に作って、そのサイズに borderLayer2 を合わせる
const base2 = sharp(inputPath)
  .rotate()
  .ensureAlpha()
  .resize(W2, H2, { fit: 'fill', kernel: 'lanczos3' })

const base2Meta = await base2.clone().metadata()
const Bw = base2Meta.width!
const Bh = base2Meta.height!

// ★ここが肝：borderLayer2 を base2 の実寸に揃える
borderLayer2 = await sharp(borderLayer2)
  .resize(Bw, Bh, { fit: 'fill' })
  .png()
  .toBuffer()

await base2
  .composite([{ input: borderLayer2, blend: 'over' }]) // ここで必ず同寸になる
  .resize(W, H, { fit: 'fill', kernel: 'lanczos3' })
  .png()
  .toFile(outPath)
