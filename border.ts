import sharp from 'sharp'
import fs from 'fs/promises'

const inputPath = 'output/detection-transparent-v4/marmot-2/marmot-2_09.png'
const edgePath = 'output/detection-transparent-v4/marmot-2/debug/edge.png'
const outPath = 'output/border/marmot-2/marmot-2_09.png'

await fs.mkdir('output/border/marmot-2', { recursive: true })

const borderColor = { r: 255, g: 0, b: 0, alpha: 1.0 }
const borderWidthLike = 2 // だいたいの太さ（後述のblurで調整）

// 1) 元画像のサイズ取得
const meta = await sharp(inputPath).metadata()
const W = meta.width
const H = meta.height

// 1) エッジ画像から「アルファ用の1ch（0-255）」を作る
const { data: alpha1ch } = await sharp(edgePath)
  .resize(W, H, { fit: 'fill' })
  .grayscale()
  .threshold(32)
  .blur(borderWidthLike)
  .threshold(16)
  .raw()
  .toBuffer({ resolveWithObject: true }) // ← 1ch raw

// 2) 1ch を RGBA に変換（A=alpha1ch）
const px = W * H
const maskRGBA = Buffer.alloc(px * 4)
for (let i = 0; i < px; i++) {
  const a = alpha1ch[i] // 0..255
  maskRGBA[i * 4 + 0] = 255 // RGBは何でもOK
  maskRGBA[i * 4 + 1] = 255
  maskRGBA[i * 4 + 2] = 255
  maskRGBA[i * 4 + 3] = a // ← ここが重要（透明度）
}

const thickMask = await sharp(maskRGBA, {
  raw: { width: W, height: H, channels: 4 },
})
  .png()
  .toBuffer()

// for debug
await sharp(thickMask)
  .toColourspace('b-w')
  .png()
  .toFile('output/border/marmot-2/marmot-2_09_thick-mask.png')

// 3) 単色レイヤーを作って、thickMask を alpha として適用
//    → 「輪郭線色だけの画像（透明背景）」を作る
const borderLayer = await sharp({
  create: {
    width: W,
    height: H,
    channels: 4,
    background: borderColor,
  },
})
  .composite([
    {
      input: thickMask,
      blend: 'dest-in', // マスクが白い部分だけ残す
    },
  ])
  .png()
  .toBuffer()

// for debug
await sharp(borderLayer)
  .png()
  .toFile('output/border/marmot-2/marmot-2_09_border-layer.png')

// 4) 元画像に合成
await sharp(inputPath)
  .ensureAlpha()
  .composite([{ input: borderLayer, blend: 'over' }])
  .png()
  .toFile(outPath)
