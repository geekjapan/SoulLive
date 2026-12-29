# 共通契約 v1

基点 `173715c28283016540c0b0b4b1ccbeb83243f4ae` の追跡対象は空の README だけでした。起動入口、モデル再生、配信出力、テストはありませんでした。今回の動作範囲は INX・INP の口の手動指定と透過出力です。

## 状態

型の正本は [src/contract.ts](../src/contract.ts) です。ローカルサービスが現在のモデル1体とスナップショット1件をメモリに保持します。

| 項目 | 意味 |
| --- | --- |
| version / sessionId | 形式は 1。サービスを起動するたびに新しい UUID を発行します。 |
| revision / atMs | 変更ごとに revision を 1 増やします。atMs は起動時の単調時計を原点とした確定時刻（ミリ秒）です。開始時は両方 0。異なるセッション間では比較しません。 |
| scene | 初期値は `{id:"default", x:0, y:0, scale:1}`。中央を原点に右・下を正とし、x と y はそれぞれ画面幅・高さに対する移動量です。倍率 1 で初期メッシュの外接矩形を表示領域の 94% 以内に収めます。現在は固定です。 |
| actor | 未選択時は null。選択後は model と mouth（実軸値）です。 |
| model.id / format | ファイルそのものの SHA-256 を小文字16進で `sha256:` に続けます。保存し直して内容が変われば別 ID。format は inx または inp。 |
| model.mouth | 実軸の UUID、name、min、max、rest。min が閉口、max が全開、rest が初期値です。WASM で同じ UUID、名前、範囲、初期値を再確認します。 |

### 入力と取消

`resolvePart` は口、左右の目、顔のヨー・ピッチ・ロールを別々に決めます。モデルの実軸へ変換した値を渡します。通常は手動固定、追跡、AI、待機の順で最初の指定値を採用します。0 も指定です。該当なしの null はモデル既定値に戻す指示です。発話中に限り音声同期の値が口だけを占有します。終了・取消で占有を解除します。

`SpeechEvent` も同じ sessionId の単調時計を使います。start と end は同一発話の一意の utteranceId と epoch を持ちます。epoch は 0 から開始し、cancelAll で増やします。`acceptsSpeech` は新しい取消と現世代のイベントを受理します。将来の受信側は発話 ID も照合し、取消時に準備中・再生中・予約済みを破棄し、音声・字幕・発話による口の上書きを解除します。再接続で過去の音声を再生しません。ここまでの優先判定と世代判定は純粋関数としてテストします。現在接続している入力は手動の口だけです。音声キューや実際の取消処理はありません。

## HTTP

操作は `127.0.0.1:17615`、出力は `127.0.0.1:17616`。どちらも Host を照合し、CORS を許可しません。操作用 URL のフラグメントにある起動ごとのキーは変更要求の `X-Control-Key` で送ります。変更には操作側の Origin とキーの両方が必要です。

| 経路 | 操作 | 出力 |
| --- | --- | --- |
| GET / | 選択・操作・プレビュー | 透明な描画面のみ |
| GET /events | SSE で直近の Snapshot 全体、以後は変更ごと | 同じ |
| GET /model/{id} | 現在のバイナリだけ | 同じ |
| GET /output-url | 出力 URL | 404 |
| POST /model/inx または /model/inp | バイナリを読み込み、口を rest に戻す | 405 |
| POST /mouth | JSON の `{modelId,value}`。古い ID は 409、範囲外は 400、成功は 204 | 405 |

出力は専用の許可リストから HTML、描画スクリプト、CSS、ランタイムを取得します。操作用スクリプト、操作キー、ファイルのローカルパスは送信しません。配信側のモデル取得が失敗した場合は最後に描画できたキャンバスを維持します。自動再試行は次の状態通知または再読み込み時です。

## 次の統合単位

共通型、`src/{server,main,control,view}.ts`、`web/{control,output}.html`、`web/style.css`、package.json とロック、tsconfig、ランタイム取得、共通試験、README と本書は統合担当だけが更新します。各領域は次の所有パス内で公開関数とテストを作り、入口への接続や追加依存は統合担当に渡します。各テストの命名は `test/<領域>.test.ts` とします。

| 領域 | 所有パス | 依存と最小検証 |
| --- | --- | --- |
| モデル | src/model/、web/model/、test/model.test.ts | Model と Player。Stella の3形式でリグ列挙、目・顔・口の実効値、物理更新と復帰、透明画素、破損・過大入力後の前モデル維持 |
| 演技 | src/performance/、test/performance.test.ts | Inputs、resolvePart、モデルの軸。実追跡と校正、反転、喪失・再取得、手動固定、発話中の口の優先を部位別に比較 |
| OBS | src/obs/、web/obs/、test/obs.test.ts | Snapshot、SpeechEvent、Player。明暗合成、再接続、シーン切替、音声一系統。録画 PTS を定常・停止後に分ける |
| 会話 | src/conversation/、test/conversation.test.ts | SpeechEvent。ローカル推論と音声認識、複数ターン、表情の許可リスト、割り込みと切断後の手動継続 |
| 音声 | src/speech/、test/speech.test.ts | SpeechEvent と演技・OBS の共通時計。日本語合成、同じ録画の声・口・字幕の開始差、準備中・再生中・予約済みの取消から次の発話までの残音 |
| 操作 | src/operator/、web/operator/、web/control.css、test/operator.test.ts | Snapshot、MouthCommand、各領域の状態。位置と倍率、モード切替、保存再起動、機器なしの復旧、出力 URL にキーが混入しないこと |

各担当は `npm test` と領域固有の実行試験を行います。結合はモデル・操作・OBS、追跡、会話・音声・演技、全体の順です。候補ごとに同じ差分で別系列レビューと独立 QA を行う想定です。
