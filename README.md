## sharp-lab

[sharp](https://sharp.pixelplumbing.com/)を使った画像処理を試す場

### `npm run main-by-tile`

`src/script-by-tile.ts`

- 均等なグリッド状に並んでいるアイテムごとに分割
- 背景色を削除し、背景透過画像として生成
- アイテムの周囲には滑らかにフェードする白ボーダーを残す

### `npm run split-test-simple-v2`

`src/split-test-simple-v2.ts`

- 不規則に並んでいるアイテムごとに分割

### `npm run detection-transparent-v4`

`src/detection-transparent-v4.ts`

- 一部はみ出してしまった隣のアイテムなど、メインのアイテム以外を削除
- 背景色を削除し、背景透過画像として生成

> [!WARNING]
> - 背景と同色の部分がすべて透過されてしまうのが課題

### `npm run border-outside-only`

`src/border-outside-only.ts`

- 枠線を描画

### `npm run border-outside-only-soft-fill`

`src/border-outside-only-soft-fill.ts`

- シール風に縁取り

---

### TODO

- 共通処理の関数化など、リファクタリング
- [Commander.js](https://www.npmjs.com/package/commander)でオプションなどを使いやすく整備
