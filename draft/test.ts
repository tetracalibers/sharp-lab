import sharp from 'sharp'

const outputKey = 'marmot-2'

// const inputPath = 'images/marmot-2.jpg'
// const outputKey = 'marmot-2'

// const strength = 3 // 奇数推奨（3,5,7,...）

// // Sobel Filter
// await sharp(inputPath)
//   .ensureAlpha()
//   .dilate(4) // images/marmot.jpg, images/cat.jpg なら 5
//   .convolve({
//     width: 3,
//     height: strength,
//     kernel: Array.from({ length: strength }, () => [0, 1, 0]).flat(),
//   })
//   .png()
//   .toFile(`output/${outputKey}-dilate.png`)

/* -------------------------------------------- */

// const inputPath = 'output/detection-transparent-v4/marmot-2/debug/fg.png'
// const outputKey = 'marmot-2'

// const { data, info } = await sharp(inputPath)
//   .toColourspace('b-w') // ← 1ch にする
//   .raw()
//   .toBuffer({ resolveWithObject: true })

// // info.channels は 1 になるはず
// await sharp(data, {
//   raw: { width: info.width, height: info.height, channels: info.channels },
// })
//   .dilate(2)
//   .blur(3)
//   .toColourspace('b-w') // 出力も 1ch のままにしたいなら
//   .png()
//   .toFile(`output/${outputKey}_fg-erode.png`)

/* -------------------------------------------- */

// await sharp('output/detection-transparent-v4/marmot-2/debug/bgScore.png')
//   .sharpen()
//   .toFile(`output/${outputKey}_bgScore-dilate.png`)

/* -------------------------------------------- */

const edge = await sharp('output/split-test-simple-v2/marmot-2/00.png')
  .grayscale()
  .convolve({
    width: 5,
    height: 5,
    kernel: [
      -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 24, -1, -1, -1, -1, -1,
      -1, -1, -1, -1, -1, -1, -1,
    ],
  })
  .blur(1.5)
  .threshold(128)
  .toFile(`output/${outputKey}_bgScore-edge.png`)
