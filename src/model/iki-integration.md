# Iki v1 を直接再生する

[Stella の原本](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/examples/playground/public/stella.iki) を JSON のまま読み、`@ikijs/format@0.18.0` が検査したモデルを `@ikijs/engine@0.17.2` の WebGL 2 描画に渡します。INX・INP は従来の nicxlive を使います。変換物と原本では軸構成と番号が異なります。

[上流の利用条件](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/README.md#license) と [MIT 全文](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/LICENSE) を確認してください。Stella と両パッケージは Copyright (c) 2026 Zeikar。複製・配布時は著作権表示と MIT 本文を残します。素材と実行コードはリポジトリに同梱しません。

既存の [nicxlive 取得版と BSD 2-Clause の条件](../../docs/sources.md) は維持します。Iki は [上流の WebGL 2 再生例](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/README.md#play-a-model) に沿って別のキャンバスで読み込み、手動値を維持できるようホスト側がフレームを進めます。

## 確認

[Stella の取得手順](../../docs/verification.md)の後、リポジトリのルートで実行します。`BROWSER=firefox` などの指定は[ブラウザの確認](../../docs/verification.md)と同じです。

```sh
npm run verify -- "$work/stella.iki" "$work/check-iki" 290,253,355,315
npm run verify:iki -- "$work/stella.iki"
```

`verify:iki` は操作画面、サービス、読み取り専用出力を通し、640×640、DPR 1 で 37 軸を原本と照合します。口・左右の目・顔の XYZ を動かしてから初期値と全画素への復帰を調べます。物理は顔向きを固定した静止画との比較と、試験で与える時刻での減衰、実時間で髪が動き続けることを見ます。処理速度は測りません。8種類の不正なモデル、操作側と出力側それぞれの転送失敗の後も、直前の全開口の画素が変わらないことを要求します。

## 組み込み

1. 2依存は `package-lock.json` で固定します。`npm run build` が `prepare-iki.mjs` を実行し、配布物の ESM と LICENSE の SHA-256 を検査して、両モジュールの先頭に MIT 本文を残します。エンジンの package import を相対パスにし、`fetch(data:)` だけを検査済み PNG からの Blob 生成に変更します。CSP は変えません。
2. 操作と出力の両方へ配信するのは `/model/iki-player.js`、`/model/iki.js`、`/model/iki-engine.js`、`/model/iki-format.js` の4件だけです。
3. `inspectModel` は操作画面とサービスの両方で動きます。`readIki` が形式・上限・リグ・PNG の構造と CRC を、`checkPixels` が画像データの展開と長さを確かめます。Firefox は復号できない PNG を空の画像として扱うため、描画の成功だけでは欠けた画像を見つけられません。GPU への転送は試し描画で確かめます。
4. `axes()` の `name` は Iki の文字列 ID、`label` は任意の表示名、`uuid` はモデル内の宣言順で1始まりです。Stella の口は 15。割当はモデル ID と組にして保存します。`value` と `internal` はどちらもエンジンの `getParameter` から読みます。
5. `drawPose` は未指定の軸を既定値に戻します。物理の出力軸はドライバーが更新します。時刻を省くと物理の状態を初期化します。

対象は画像埋め込み Iki v1 のうち、静止 PNG と口開閉の束縛を持つモデルです。外部画像、APNG、JPEG・WebP、口のないモデル、他バージョンは対象外です。モデル上限は32 MiB、画像は256枚、各辺8192、合計33,554,432画素、軸・パーツ・デフォーマは各4096件です。GPU の上限も確認します。表情名・モーション・ループの再生制御は含みません。
