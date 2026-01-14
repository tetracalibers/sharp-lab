## sharp-lab

[sharp](https://sharp.pixelplumbing.com/)を使った画像処理を試す場

### `npm run main-by-tile`

`src/script-by-tile.ts`

- テクスチャアトラスをアイテムごとに分割
- アイテムが等間隔のグリッド状に並んでいる画像に対応
- 背景色を削除し、背景透過画像として生成
- アイテムの周囲には滑らかにフェードする白ボーダーを残す

### `npm run split-test-simple-v2`

`src/split-test-simple-v2.ts`

- テクスチャアトラスをアイテムごとに分割
- アイテムが不規則に並んでいる画像に対応
- 背景色の削除・背景透過は行わない

### `npm run detection-transparent-v4`

`src/detection-transparent-v4.ts`

- メインのアイテム以外（一部入り込んでしまった隣のアイテムなど）を削除
- 背景色を削除し、背景透過画像として生成

> [!WARNING]
> 背景と同色の部分がすべて透過されてしまうのが課題

### `npm run border-outside-only`

`src/border-outside-only.ts`

- 背景透過画像に対して枠線を描画

### `npm run border-outside-only-soft-fill`

`src/border-outside-only-soft-fill.ts`

- 背景透過画像をシール風に縁取り

---

### TODO

- 共通処理の関数化など、リファクタリング
- [Commander.js](https://www.npmjs.com/package/commander)でオプションなどを使いやすく整備
