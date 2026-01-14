import sharp from 'sharp'
import fs from 'fs/promises'

const inputPath = 'output/detection-transparent-v4/marmot-2/marmot-2_09.png'
const outPath = 'output/border-outside-only/marmot-2/marmot-2_09.png'

await fs.mkdir('output/border-outside-only/marmot-2', { recursive: true })

const borderColor = { r: 255, g: 0, b: 255, alpha: 1.0 }
const radius = 1 // ボーダー太さ（ピクセル半径）
const maskThreshold = 32 // alphaを面マスク化する閾値（0-255）
const denoiseMedian = 3 // 1(無効) / 3 / 5 あたり。点ノイズがあるなら 3 推奨

const meta = await sharp(inputPath).metadata()
const W = meta.width!
const H = meta.height!

// 1) 面マスク(1ch)を作る：alpha -> 二値化 -> ノイズ除去
const { data: mask1ch } = await sharp(inputPath)
  .ensureAlpha()
  .resize(W, H, { fit: 'fill' })
  .extractChannel(3)
  .threshold(maskThreshold) // 0/255
  .median(denoiseMedian) // 点ゴミに効く（不要なら 1 に）
  .raw()
  .toBuffer({ resolveWithObject: true })

//console.log({ W, H, maskLen: mask1ch.length, expected: W * H })

// for debug
await sharp(mask1ch, { raw: { width: W, height: H, channels: 1 } })
  .toColourspace('b-w')
  .png()
  .toFile('output/border-outside-only/marmot-2/marmot-2_09_mask-1ch.png')

// 2) dilation相当：convolve(ones) -> threshold
const k = 2 * radius + 1
//const kernelVal = 1 / (k * k) // 正規化（0..255に収めやすい）
//const kernel = Array.from({ length: k * k }, () => kernelVal)
const kernel = Array.from({ length: k * k }, () => 1) // ★正規化しない版

const { data: dilated1ch } = await sharp(mask1ch, {
  raw: { width: W, height: H, channels: 1 },
})
  .convolve({ width: k, height: k, kernel })
  .threshold(1) // 近傍に白があれば白
  .toColourspace('b-w')
  .raw()
  .toBuffer({ resolveWithObject: true })

// for debug
await sharp(dilated1ch, { raw: { width: W, height: H, channels: 1 } })
  .toColourspace('b-w')
  .png()
  .toFile('output/border-outside-only/marmot-2/marmot-2_09_dilated-1ch.png')

// 3) 外側リング = dilated - original
const px = W * H
const ring1ch = Buffer.alloc(px)
for (let i = 0; i < px; i++) {
  const d = dilated1ch[i]
  const o = mask1ch[i]
  ring1ch[i] = d > o ? 255 : 0 // リングは二値でOK（好みで d-o でも可）
}

// 4) ring(1ch) を RGBAマスク化（A=ring）
const ringRGBA = Buffer.alloc(px * 4)
for (let i = 0; i < px; i++) {
  const a = ring1ch[i]
  ringRGBA[i * 4 + 0] = 255
  ringRGBA[i * 4 + 1] = 255
  ringRGBA[i * 4 + 2] = 255
  ringRGBA[i * 4 + 3] = a
}
const ringMaskPng = await sharp(ringRGBA, {
  raw: { width: W, height: H, channels: 4 },
})
  .png()
  .toBuffer()

// for debug
await sharp(ringMaskPng)
  .toColourspace('b-w')
  .png()
  .toFile('output/border-outside-only/marmot-2/marmot-2_09_ring-mask.png')

// 5) 色レイヤーをマスクして合成
const borderLayer = await sharp({
  create: { width: W, height: H, channels: 4, background: borderColor },
})
  .composite([{ input: ringMaskPng, blend: 'dest-in' }])
  .png()
  .toBuffer()

// for debug
await sharp(borderLayer)
  .png()
  .toFile('output/border-outside-only/marmot-2/marmot-2_09_border-layer.png')

await sharp(inputPath)
  .ensureAlpha()
  .composite([{ input: borderLayer, blend: 'over' }])
  .png()
  .toFile(outPath)
