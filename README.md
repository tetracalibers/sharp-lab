## sharp-lab

[sharp](https://sharp.pixelplumbing.com/)を使った画像処理を試す場

### `script-by-tile.ts`

- 均等なグリッド状に並んでいるアイテムごとに分割
- 背景色を削除し、背景透過画像として生成
- このとき、アイテムの周囲には滑らかにフェードする白ボーダーを残す

### `split-test-simple-v2.ts`

- 不規則に並んでいるアイテムごとに分割

### `detection-transparent-v2.ts`

- 一部はみ出してしまった隣のアイテムなど、メインのアイテム以外を削除
- 背景色を削除し、背景透過画像として生成
- ジャギーが目立ち、白ボーダーも一部穴が空いてしまうのが課題

### `detection-transparent-v4.ts`

- `detection-transparent-v2.ts`の改良版
- 一部はみ出してしまった隣のアイテムなど、メインのアイテム以外を削除
- 背景色を削除し、背景透過画像として生成

### `border-outside-only.ts`

- 枠線を描画

### `border-outside-only-soft-fill.ts`

- シール風に縁取り
