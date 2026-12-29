# 参照版と配布条件

## 採用した描画経路

[Soul2D Studio の保存と配信](https://github.com/geekjapan/Soul2D/blob/a8f70f74f9afc37d37185e1ccc1f5a1279291cd6/user-doc/tutorial/ja/06-vtuber-studio.md) と [Iki の互換性](https://github.com/geekjapan/Soul2D/blob/a8f70f74f9afc37d37185e1ccc1f5a1279291cd6/user-doc/tutorial/ja/08-iki.md) を基準にしています。INX は編集用、INP は書き出し用です。画像埋め込み Iki v1 は、変換した INX・INP に加えて原本も直接開きます。

[nicxlive 6ff5444](https://github.com/nijigenerate/nicxlive/tree/6ff544470b0f851ab998d8a12220aa750dac0d6b) の WASM がモデルを開き、リグの適用、変形、描画コマンドの生成を行います。WebGL 2 バックエンドは操作・出力それぞれのキャンバスでコマンドを描画します。標準的なブラウザで同じコードを使え、ネイティブ描画サーバーを追加せずに済みます。別の描画方式へのフォールバックはありません。

[固定した配布元と ES モジュール化の手順](https://github.com/geekjapan/AIVTuber/blob/b8911d8d07902617967ee93a5acd3707015d3e9d/vendor/nicxlive/README.md) に従い、WASM は上流リリース asset 542342132、JS は asset 542342134 のブラウザ向け加工版を使用します。[取得処理](../tools/runtime.mjs) に4ファイルの SHA-256 を固定しました。動く nightly タグは使いません。AIVTuber のアプリ、アダプター、モデルは同梱していません。

[上流の BSD 2-Clause](https://github.com/nijigenerate/nicxlive/blob/6ff544470b0f851ab998d8a12220aa750dac0d6b/LICENSE) の表示は Copyright (c) 2020, Inochi2D Project、Copyright (c) 2024, nijigenerate Project です。ソース再配布では著作権・条件・免責を保持し、バイナリ再配布では同じ内容を付属文書等に掲載します。取得した `.runtime/LICENSE` に全文があります。実行時の `/runtime/LICENSE` でも読めます。配布時にはこのファイルを添付してください。

## npm の依存

版と SHA-512 は `package-lock.json` に固定しています。`npm ci --ignore-scripts` で取得し、リポジトリには含めません。

| 依存 | 用途 | 利用と再配布の条件 |
| --- | --- | --- |
| [@ikijs/engine 0.17.2](https://www.npmjs.com/package/@ikijs/engine/v/0.17.2)、[@ikijs/format 0.18.0](https://www.npmjs.com/package/@ikijs/format/v/0.18.0) | Iki v1 の検査と WebGL 2 描画 | MIT、Copyright (c) 2026 Zeikar。複製・配布時に著作権表示と本文を残します。ビルドで作る2ファイルの先頭に全文を入れています。LICENSE の SHA-256 は `37aa85d1101b357d8140be03cccc00db752bb5e07f4f651194d30bae2ca423f0` |

## 素材

- [Stella](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/examples/playground/public/stella.iki) は Zeikar の Iki 公開サンプルです。[作者の説明](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/README.md#license) がモデルとイラストを MIT の対象としています。Copyright (c) 2026 Zeikar。[MIT 本文](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/LICENSE) と著作権表示を複製・配布時に残してください。元データ、変換物、スクリーンショット、録画はリポジトリに含めません。
- [検証用の独自キャラクター](../tools/fixture.mjs) は図形から作った13枚の透過 PNG を Soul2D に取り込みます。口の頂点変形と左右のまばたきを別々に割り当てます。生成物はローカルだけに置きます。
- [こはくの来歴](https://github.com/geekjapan/AIVTuber/blob/b8911d8d07902617967ee93a5acd3707015d3e9d/docs/verification.md) は変換方法の参考です。素材個別の利用条件が確認できず、今回の描画には使いません。Soul2D の eye.iki はまぶたの最小例なので、口や埋め込み画像の検証から除外します。

## 次の領域で参照するもの

[AIVTuber の22件の一覧と固定版](https://github.com/geekjapan/AIVTuber/blob/b8911d8d07902617967ee93a5acd3707015d3e9d/docs/integrations.md) は連携先の比較に使用しました。過去の録画や遅延は SoulLive の試験結果には含めません。

| 参照版 | 用途と判断 |
| --- | --- |
| [nijilive 87ca86c](https://github.com/nijigenerate/nijilive/tree/87ca86cfd8cb9d777b123bfe7f291f11f32dac1f) | メッシュ・物理とネイティブ比較の参照用。今回は nicxlive の手動更新だけを使用 |
| [Inochi Session v0.8.7](https://github.com/Inochi2D/inochi-session/tree/e31b8f5c2b843bcba89a06a20c106c2cf9e18ecf) | モデル別 UUID、入出力範囲、反転、校正と追跡喪失時の復帰を次の演技領域で参照 |
| [Iki d748331](https://github.com/zeikar/iki/tree/d7483319c8c7b318a41a46842418a880bf3b32b9) | 実用モデルの入力元と、直接再生に使うエンジンの版 |
| [MediaPipe e41c6b6](https://github.com/google-ai-edge/mediapipe/tree/e41c6b6251f5a469f031e876ccd7d287568b0e2b)、[OpenSeeFace 50c0974](https://github.com/emilianavt/OpenSeeFace/tree/50c09741897010faad721a218b2bbe14ecad6251) | 顔推定、UDP 追跡の候補。手動経路から独立 |
| [AIRI 4aa6c18](https://github.com/moeru-ai/airi/tree/4aa6c18861abc6d6bde5217b08678df059004a65)、[AITuberKit 84b8e34](https://github.com/tegnike/aituber-kit/tree/84b8e346f9be2040662719b6f0f5249c36db3b7a) | 会話連携の比較用。端末内での推論と割り込みを優先し、外部サービスには接続しない |
| [chibi-tts 3434ee5](https://github.com/simulacra-inc/chibi-tts/tree/3434ee5d6ce0ce844a524ae7e73387c321b34867) | ローカル日本語音声合成の候補。音声モデルの条件確認と実測は別途必要 |
| [OBS Browser Source](https://obsproject.com/kb/browser-source)、[OBS 1aa92f2](https://github.com/obsproject/obs-studio/tree/1aa92f2402ef4ef79c867e412a57ddc2f344e276) | 独立した OBS アプリのブラウザソースに出力 URL を設定。試験した本体は 32.2.2。OBS や CEF は同梱しない |
