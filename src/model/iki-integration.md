# Iki v1 を直接再生する

[Stella の原本](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/examples/playground/public/stella.iki) を JSON のまま読み、`@ikijs/format@0.18.0` が検査したモデルを `@ikijs/engine@0.17.2` の WebGL 2 描画に渡します。INX・INP は従来の nicxlive を使います。変換物と原本では軸構成と番号が異なります。

[上流の利用条件](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/README.md#license) と [MIT 全文](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/LICENSE) を確認してください。Stella と両パッケージは Copyright (c) 2026 Zeikar。複製・配布時は著作権表示と MIT 本文を残します。素材と実行コードはリポジトリに同梱しません。

既存の [nicxlive 取得版と BSD 2-Clause の条件](../../docs/sources.md) は維持します。現行の `inspect` は `TRNSRTS` ヘッダーを必要とし、Stella の JSON 原本を拒否します。Iki は [上流の WebGL 2 再生例](https://github.com/zeikar/iki/blob/d7483319c8c7b318a41a46842418a880bf3b32b9/README.md#play-a-model) に沿って別のキャンバスで読み込み、手動値を維持できるようホスト側がフレームを進めます。

## 単独試験

Node 22.24.0 と Playwright の Chromium が必要です。リポジトリのルートで実行します。依存の追加は一時ディレクトリに限定できます。

```sh
set -e
npm ci --ignore-scripts --no-audit --no-fund
npm run build
mkdir -p .pilot
work=$(mktemp -d .pilot/iki-XXXXXX)
base=https://raw.githubusercontent.com/zeikar/iki/d7483319c8c7b318a41a46842418a880bf3b32b9
curl -fsSL "$base/LICENSE" -o "$work/LICENSE"
curl -fsSL "$base/examples/playground/public/stella.iki" -o "$work/stella.iki"
echo "89769ffab847b86c6eeef1418980d465bc465976b95d65bb0466e9abc0edb917  $work/stella.iki" | sha256sum -c -
npm install --prefix "$work" --save-exact --ignore-scripts --no-audit --no-fund @ikijs/engine@0.17.2 @ikijs/format@0.18.0
node src/model/prepare-iki.mjs "$work/node_modules"
node src/model/verify-iki.mjs "$work/stella.iki"
```

GPU がない隔離試験環境では、確認済みの素材で最後のコマンドに `SWIFTSHADER=1` を指定できます。試験はループバックの一時ポートを使います。共用の `view.js` に対する接続部分だけを Iki 専用に差し替えます。実サービスの受付や OBS はこの試験に含みません。

640×640、DPR 1 で、37軸を原本と照合し、口・左右の目・顔の XYZ を動かしてから初期値と全画素への復帰を調べます。口と目は領域内の差も確認します。物理は顔向きを固定した静止画との比較です。時刻は試験で与える単調ミリ秒で、実時間の処理速度は測りません。暗色・明色の背景では乗算済み RGB に背景色 × (1 − α) を足し、Chromium のスクリーンショットとの全画素の最大成分差が 2 以下か確認します。不正なモデルの通知後も元のモデル ID、37軸の再読値と RGBA の SHA-256 がすべて一致することを要求します。

## 共通部分への接続案

1. 上記の2依存を正確な版でロックし、ビルド時に `node src/model/prepare-iki.mjs` を実行します。この処理は配布物の ESM と LICENSE の SHA-256 を検査し、両モジュールに MIT 本文を残します。エンジンの package import を相対パスにし、`fetch(data:)` だけを検査済み PNG からの Blob 生成に変更します。CSP と出力側の `/contract.js` の 404 は維持できます。
2. 操作・出力の静的配信に以下の4件だけを JavaScript として追加します。ディレクトリ全体の公開は不要です。

   | URL | ファイル |
   | --- | --- |
   | `/model/iki-player.js` | `web/model/iki-player.js` |
   | `/model/iki.js` | `dist/src/model/iki.js` |
   | `/model/iki-engine.js` | `dist/src/model/iki-engine.js` |
   | `/model/iki-format.js` | `dist/src/model/iki-format.js` |

3. `Format` に `'iki'`、ファイル選択に `.iki`、認証済み操作側に `POST /model/iki` を追加します。Iki のときだけ `readIki(bytes).mouth` を使い、原本の SHA-256 をモデル ID にします。操作側では送信前に `openIki(bytes, mouth)` と初回 `draw` を試してください。サーバーでも形式・上限・リグ・PNG の検査を行います。`readIki` は PNG の構造と CRC までで、画像の復号・GPU 転送の成功はブラウザで確定します。直接 POST も含めたサービス状態の維持には、候補の描画成功を確認してからモデルを確定する仕組みが必要です。
4. 共用 `openPlayer` の冒頭で `if (format === 'iki') return (await import('./iki-player.js')).openIki(bytes, axis)` と分岐します。表示中のキャンバスは候補の初回描画まで残し、切替後に旧プレイヤーを破棄します。型は [iki-player.d.ts](iki-player.d.ts) にあります。
5. `axes()` の `name` は Iki の文字列 ID、`label` は任意の表示名、`uuid` はモデル内の宣言順で1始まりです。Stella の口は 15。割当はモデル ID と組にして保存します。`value` と `internal` はどちらもエンジンの `getParameter` から読みます。口と左右の目は `ParamMouthOpenY`、`ParamEyeLOpen`、`ParamEyeROpen`、顔は `ParamAngleX/Y/Z` です。
6. `drawPose([{uuid, value}, ...], width, height, nowMs)` には部位ごとの優先判定後の実軸値を渡します。未指定は既定値に戻ります。物理更新時は単調時計のミリ秒と全入力を毎フレーム渡します。物理出力軸はドライバーが更新します。時刻の省略で物理状態をリセットし、`draw(value, width, height)` は従来の口のみを操作します。表示倍率と位置は初期メッシュを94%に収めた後、共通のシーン処理で適用してください。

対象は画像埋め込み Iki v1 のうち、静止 PNG と口開閉の束縛を持つモデルです。外部画像、APNG、JPEG・WebP、口のないモデル、他バージョンは対象外です。モデル上限は32 MiB、画像は256枚、各辺8192、合計33,554,432画素、軸・パーツ・デフォーマは各4096件です。GPU の上限も確認します。表情名・モーション・ループの再生制御は含みません。
