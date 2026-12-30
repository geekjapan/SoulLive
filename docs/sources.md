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
| [chibi-runtime 0.6.0](https://www.npmjs.com/package/chibi-runtime/v/0.6.0) | 音声認識、会話、音声合成の実行 | Apache-2.0。配布時に LICENSE を添え、変更した場合はその旨を示します。LICENSE の SHA-256 は `36dbd4235ba07efde1f88e70f553403b04a0d964892d21afbcdb28f41bcd3bd8` で、上流の v0.6.0 と同じです |
| [@mediapipe/tasks-vision 0.10.21](https://www.npmjs.com/package/@mediapipe/tasks-vision/v/0.10.21) | 操作画面での顔検出 | `package.json` と[上流 v0.10.21 の LICENSE](https://github.com/google-ai-edge/mediapipe/blob/v0.10.21/LICENSE) は Apache-2.0。ただし npm パッケージ本体には `LICENSE` / `NOTICE` / `THIRD_PARTY_NOTICES` が含まれない。`wasm/vision_wasm_internal.wasm`（SHA-256 `f00ec4731faa23b3e714d00e88d4d10e2df5c0a427d3a2b4ae6e3526fdd14ef7`）および `wasm/vision_wasm_nosimd_internal.wasm`（SHA-256 `3821ea9b1f7fb8c549ef2a064ef5c85750bf375c545a49fd6eea0df44a95f1f4`）の双方から**直接確認できたソースパス・シンボル**は `third_party/OpenCV`（`core`/`imgproc`）、`third_party/absl`、`third_party/emscripten`、`third_party/mediapipe`、`third_party/ml_drift`、`third_party/protobuf`、`third_party/ruy`、`third_party/tensorflow`（TensorFlow Lite / XNNPACK）、ならびに `Eigen`（`N5Eigen...`）および `flatbuffers`（`flatbuffers::BufferHasIdentifier`）。一方、両 `.wasm` 内に埋め込まれた OpenCV 4.10.0 の構成文字列（`General configuration for OpenCV 4.10.0`）には `ZLib`、`PNG`（`libpng`）、`JPEG`（`libjpeg`）、`JPEG 2000`、`WEBP` 等の項目が含まれるが、これら画像・圧縮ライブラリのシンボルは両 `.wasm` から直接確認できず、構成文字列だけでは実際の静的リンク有無を断定できない（**未確認**）。上流 `mediapipe/tasks/web/vision/BUILD` も配布済み WASM に対する網羅的な第三者告知一覧を添付していないため、WASM 内の全第三者コンポーネントの完全一覧と必要告知文はパッケージ・上流リポジトリ単体では**未確認**。そのため SoulLive は `@mediapipe/tasks-vision` および `.wasm` をリポジトリへ同梱しない（利用者が `npm ci --ignore-scripts` で取得）。バイナリや WASM を再配布する場合は、Apache-2.0 本文に加えて上流ビルド定義から実際にリンクされた第三者コンポーネントと必要告知（Eigen 等の MPL-2.0 や BSD 等を含む）を個別確認すること |

### 会話と音声のモデル

`npm run models` が Hugging Face の [simulacra-inc](https://huggingface.co/simulacra-inc) から取得し、`.runtime/chibi/` に置きます。版、大きさ、SHA-256 は chibi-runtime の catalog で固定され、取得時と読込時の両方で照合します。手元のファイルを使う場合は `npm run models -- フォルダー` でコピーします。利用条件は、4つのモデルとも各モデルカードの表示で Apache-2.0 です。再配布するときは LICENSE を添え、変更した場合はその旨を示します。モデルはリポジトリに含めません。

| ファイル | 版 | SHA-256 |
| --- | --- | --- |
| chibi-asr int4 | `bee9f64dd4298ae1edae0ddcab22ff058512387f` | `1d64ede8a7e205bdfc69b4dc04fdbd890b17923ac7dbd490b4057d20a16abb05` |
| chibi-llm int4 | `24b42ce1025c08974bf3689560afd748e1009015` | `5730963c97b7448e2505051c3c75bed2f5f8b15f4cb02eafaa01571d5c45ac31` |
| chibi-tts int4 | `f1d97065f3bd87586e2af41aef24e9acc8569c95` | `1679d028b8a70e3fe5838b1b96be94ec3f97dd375dfd7122b038b9cdd1004fe2` |
| chibi-yomi int4 | `d76d99c3c193db5bdd3086cb1723e80fb70749fd` | `a3257c28c7c8666c9918bcd59e9865098d94382af58bb515198816bade85a873` |
| chibi-yomi words.tsv | 同上 | `81fe65501b38d1428b8b23b721163d4cd80a2add9789f30fa1b66f799c0e5c3e` |

### 顔検出のモデル

`npm run face` が [face_landmarker.task（float16、版 1）](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task) を Google の配布元から取得し、`.runtime/face/` に置きます。SHA-256 が `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`（3,758,596 bytes）と違えば保存しません。手元のファイルは `npm run face -- ファイル` で使えます。リポジトリには含めません。

一次資料と実配布物の確認範囲および未確認点は次のとおりです。

- **確認済み（公式ページ・統合モデルカード）**: [Google AI Edge 公式 Face Landmarker ドキュメント](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) が参照する [litert-community/MediaPipe-FaceLandmarker](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker) の `face_landmarker.task` は本プロジェクトと同一の SHA-256（`64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`、3,758,596 bytes）であり、同モデルカードのメタデータに `license: apache-2.0` と明記されている。
- **確認済み（構成 3 モデルの公式モデルカード PDF）**: [BlazeFace Short Range](https://storage.googleapis.com/mediapipe-assets/MediaPipe%20BlazeFace%20Model%20Card%20(Short%20Range).pdf)、[MediaPipe Face Mesh V2](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20MediaPipe%20Face%20Mesh%20V2.pdf)、[Blendshape V2](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20Blendshape%20V2.pdf) の各 PDF はいずれも `LICENSED UNDER: Apache License, Version 2.0` と明記している。
- **確認済み（実配布物 `.task` ZIP の内容）**: `.task` は 4 ファイル（`face_detector.tflite` 229,746 B、`face_landmarks_detector.tflite` 2,553,590 B、`face_blendshapes.tflite` 955,312 B、`geometry_pipeline_metadata_landmarks.binarypb` 19,376 B）の ZIP であり、アーカイブ内には `LICENSE` / `NOTICE` ファイルや利用条件メタデータは埋め込まれていない。
- **未確認点**: `storage.googleapis.com` の配布 URL 自体には `LICENSE` ファイルや利用条件ヘッダーが併置されておらず、`geometry_pipeline_metadata_landmarks.binarypb` 単体の個別ライセンス表示および 3 枚の PDF モデルカードと `.task` バイナリを機械的に結び付けるハッシュ記載は配布物単体からは確認できない。そのため SoulLive は `.task` をリポジトリに同梱せず、再配布する場合は Apache-2.0 本文の添付と各モデルカードの適用外用途（out-of-scope uses）の個別確認を求める。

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
| [MediaPipe e41c6b6](https://github.com/google-ai-edge/mediapipe/tree/e41c6b6251f5a469f031e876ccd7d287568b0e2b) | 顔検出の上流。npm の `@mediapipe/tasks-vision` と Face Landmarker のモデルを採用した（版と利用条件は[npm の依存](#npm-の依存)と[顔検出のモデル](#顔検出のモデル)） |
| [OpenSeeFace 50c0974](https://github.com/emilianavt/OpenSeeFace/tree/50c09741897010faad721a218b2bbe14ecad6251) | UDP 追跡の候補。採用していない |
| [AIRI 4aa6c18](https://github.com/moeru-ai/airi/tree/4aa6c18861abc6d6bde5217b08678df059004a65)、[AITuberKit 84b8e34](https://github.com/tegnike/aituber-kit/tree/84b8e346f9be2040662719b6f0f5249c36db3b7a) | 会話連携の比較用。端末内での推論と割り込みを優先し、外部サービスには接続しない |
| [chibi-tts 3434ee5](https://github.com/simulacra-inc/chibi-tts/tree/3434ee5d6ce0ce844a524ae7e73387c321b34867) | 採用したローカル日本語音声合成の上流。版と利用条件は[会話と音声のモデル](#会話と音声のモデル)にまとめています |
| [OBS Browser Source](https://obsproject.com/kb/browser-source)、[OBS 1aa92f2](https://github.com/obsproject/obs-studio/tree/1aa92f2402ef4ef79c867e412a57ddc2f344e276) | 独立した OBS アプリのブラウザソースに出力 URL を設定。試験した本体は 32.2.2。OBS や CEF は同梱しない |
