# 共通契約 v2

動作範囲は INX・INP の口の手動指定と透過出力です。ほかの入力は、下記の型とサービスの受け口までを用意しています。

## 状態

型の正本は [src/contract.ts](../src/contract.ts) です。ローカルサービスが現在のモデル1体と Snapshot 1件をメモリに保持します。

| 項目 | 意味 |
| --- | --- |
| version / sessionId | 形式は 2。サービスを起動するたびに新しい UUID を発行します。 |
| revision / atMs | 変更ごとに revision を 1 増やします。atMs は起動時の単調時計を原点とした変更時刻（ミリ秒）です。異なるセッション間では比較しません。 |
| sentAtMs | この Snapshot を送った時刻。同じ時計の値です。受信時刻との差で、発話などの時刻を受信側の時計に直します。差には配送の遅れが含まれます。 |
| scene | 初期値は `{id:"default", x:0, y:0, scale:1}`。中央を原点に右・下を正とし、x と y はそれぞれ画面幅・高さに対する移動量（−1～1）、scale は 0.1～4。倍率 1 で初期メッシュの外接矩形を表示領域の 94% 以内に収めます。 |
| physics | true の間、各画面が毎フレーム単調時計の時刻をプレイヤーに渡します。初期値は false。 |
| speech | 現在の取消世代 epoch と、発行済みイベントの番号 seq。過去の発話は含みません。 |
| actor | 未選択時は null。選択後は以下の項目です。 |
| model.id / format | ファイルそのものの SHA-256 を小文字16進で `sha256:` に続けます。保存し直して内容が変われば別 ID。format は inx、inp、iki。 |
| model.rig | 部位ごとの実軸の UUID、name、min、max、rest。口は必須で、min が閉口、max が全開です。ほかの部位は、割当のある1軸がなければ項目ごと省きます。UUID はそのモデル内だけで有効です。 |
| loadRevision | モデルの確定と「出力を読み直す」で変わります。読込に失敗した画面は、この値が変わるまで同じモデルを読み直しません。 |
| manual / pose | 手動固定の値と、優先判定後の値および入力元です。pose にない部位はモデルの rest に戻します。 |

部位と軸の対応は、口 `ParamMouthOpenY`、左右の目 `ParamEyeLOpen`・`ParamEyeROpen`、顔 `ParamAngleX`（yaw）・`ParamAngleY`（pitch）・`ParamAngleZ`（roll）です。左右はキャラクター自身から見た向きです。検出器ごとの反転や校正は演技側で済ませ、実軸の値を渡します。

### 入力の優先順

`resolvePart` は部位を別々に決めます。通常は手動固定、追跡、AI、待機の順で最初の指定値を採用します。0 も指定です。発話中に限り音声同期の値が口だけを占有し、終了・取消で解除します。手動固定を null で解除すると、次の入力元に戻ります。

同じプロセスの演技側は、`start()` が返す `perform(modelId, {tracking, ai, idle}, mouth)` を呼びます。値は毎回すべて置き換わり、次の呼び出しまで残ります。追跡を失っている間も呼び続けてください。範囲外は端に丸め、モデルにない部位と有限でない値は無視します。古いモデル ID には false を返します。mouth は `{utteranceId, epoch, value}` で、0～1 の開き具合は実軸の値に直してから渡します。鳴っている発話と一致するときだけ効きます。

### 発話と取消

発行の順序はサービスだけが決めます。音声側は `publishSpeech(sessionId, event)` に渡し、サービスが sessionId と seq を付けて画面と `onSpeech` の登録先に送ります。時刻は `now()` と同じ時計です。

- start は一意の utteranceId と、発話を準備した時点の epoch を持ちます。caption は発話全体の文字列、audioId は音声側だけが解釈する参照です。ファイルのパスや URL は入れません。
- cancelAll は epoch を増やします。別セッション、古い epoch、使用済みの utteranceId、鳴っていない発話の end には null を返し、何も送りません。
- 鳴っている間に次の start が来たら、サービスが前の発話の end を先に送ります。どの start にも end か cancelAll が一度だけ対応します。

受信側は Snapshot ごとに `syncSpeech`、イベントごとに `receiveSpeech` を呼び、結果の active だけを鳴らして表示します。active が変わったら、前の音を自分で止めてください。再接続や別セッションでは active が空から始まり、過去の発話は戻りません。seq の逆転と重複、古い世代は無視します。新しい世代の start が cancelAll を追い越した場合も受理します。

現在は配信までで、音声の再生と字幕の表示はありません。

| 決めていないこと | 扱い |
| --- | --- |
| start 前の合成失敗・時間切れ | 音も字幕も出ていないため画面には送りません。音声側から会話側へ、同じプロセス内で個別に伝えます。会話側に受け口ができるまでは cancelAll で代用できますが、同じ世代の待ち行列もすべて消えます。 |
| 音声の先読みの予告 | 音声を配る経路と一緒に、別のイベントとして追加します。既存の受信側は知らないイベント名を無視します。 |
| 文ごとの字幕 | start の caption は全文のままにし、表示の切替は字幕を出す側で追加します。 |
| 会話の推論部品の作り直し | 会話の履歴と sessionId は保ち、推論部品だけを入口で差し替えます。未試験です。 |

## モデルの確定

操作画面は、ファイルの検査、WASM での読込、リグの照合、GPU への転送、最初の描画まで終えてから送信します。サービスは受け取ったモデルを候補として1件だけ持ち、`/model/commit` を受けるまで現在のモデルを変えません。候補を後から送った側が残り、置き換えられた候補の確定は 409 です。

`openPlayer` は最初の描画に成功したプレイヤーだけを返します。描画側が警告なしに省く画像（復号の失敗、長さの不足、`MAX_TEXTURE_SIZE` の超過）と、途中で消される WebGL エラーもここで失敗にします。確定の要求自体は描画の証明ではないため、キーを持つ別のクライアントは描画できないモデルも確定できます。その場合も各画面は直前の表示を保ちます。

出力の失敗は、出力が `/events?failed={id}` で接続し直すことで伝えます。サービスは接続中の件数を数え、操作側だけに `outputs` イベントで知らせます。状態は変えず、接続が切れると件数からも消えます。別サイトのページからの報告は拒否しますが、同じ PC の別プロセスは偽の報告を出せます。

### プレイヤー

[src/model/player.d.ts](../src/model/player.d.ts) が境界です。`drawPose` に全部位の値、描画サイズ、物理用の時刻を渡します。シーンの位置と倍率は `view.ts` がキャンバスの寸法と配置で適用するため、形式ごとの実装は不要です。

物理は、時刻を渡した間だけ進みます。INX・INP は1フレームで進める時間を最大 100 ms に制限します。時刻を省くと進行が止まり、揺れた位置に残ります。nicxlive に物理だけを初期化する関数がないためです。

Iki は `web/model/iki-player.js` と `dist/src/model/` の `iki.js`、`iki-engine.js`、`iki-format.js` を追加すると有効になります。`readIki(bytes)` の mouth と axes、`openIki(bytes, axis)` の `axes`・`drawPose`・`dispose` を使います。ないうちは受付が 501、部品の取得が 404 です。

## HTTP

操作は `127.0.0.1:17615`、出力は `127.0.0.1:17616`。どちらも Host を照合し、CORS を許可しません。操作用 URL のフラグメントにある起動ごとのキーは変更要求の `X-Control-Key` で送ります。変更には操作側の Origin とキーの両方が必要です。

| 経路 | 操作 | 出力 |
| --- | --- | --- |
| GET / | 選択・操作・プレビュー | 透明な描画面のみ |
| GET /events | SSE で直近の Snapshot 全体、以後は変更ごと。`speech` と `outputs` イベント | Snapshot と `speech` イベント |
| GET /events?failed={id} | 404 | 同じ内容。接続中だけ表示失敗として数える |
| GET /model/{id} | 確定済みの現在のバイナリだけ | 同じ |
| GET /output-url | 出力 URL | 404 |
| POST /model/inx、/model/inp、/model/iki | 検査して候補に置き、202 で `{modelId}` を返す | 405 |
| POST /model/commit | `{modelId}`。候補を現在のモデルにし、手動固定を外す | 405 |
| POST /manual | `{modelId,part,value}`。value が null なら固定を解除 | 405 |
| POST /scene | `{x,y,scale}` | 405 |
| POST /physics | `{enabled}` | 405 |
| POST /output/reload | `{modelId}`。失敗した画面に読み直させる | 405 |

変更の成功は 204、範囲外や不正な形式は 400、古い ID は 409、サイズ超過は 413 です。/scene と /physics に対応する操作画面はまだありません。

出力は専用の許可リストから HTML、描画スクリプト、CSS、ランタイムを取得します。操作用スクリプト、操作キー、ファイルのローカルパスは送信しません。`syncSpeech` などを出力で使うときは、必要なスクリプトを許可リストに加えてください。

## 次の統合単位

共通型、`src/{server,main,control,view}.ts`、`web/{control,output}.html`、`web/style.css`、package.json とロック、tsconfig、ランタイム取得、共通試験、README と本書は統合担当だけが更新します。各領域は次の所有パス内で公開関数とテストを作り、入口への接続や追加依存は統合担当に渡します。各テストの命名は `test/<領域>.test.ts` とします。

| 領域 | 所有パス | 依存と最小検証 |
| --- | --- | --- |
| モデル | src/model/、web/model/、test/model.test.ts | Model と Player。Stella の3形式でリグ列挙、目・顔・口の実効値、物理更新と復帰、透明画素、破損・過大入力後の前モデル維持 |
| 演技 | src/performance/、test/performance.test.ts | Inputs、resolvePart、モデルの軸。実追跡と校正、反転、喪失・再取得、手動固定、発話中の口の優先を部位別に比較 |
| OBS | src/obs/、web/obs/、test/obs.test.ts | Snapshot、SpeechPacket、Player。明暗合成、再接続、シーン切替、音声一系統。録画 PTS を定常・停止後に分ける |
| 会話 | src/conversation/、test/conversation.test.ts | SpeechEvent。ローカル推論と音声認識、複数ターン、表情の許可リスト、割り込みと切断後の手動継続 |
| 音声 | src/speech/、test/speech.test.ts | SpeechEvent、publishSpeech と演技・OBS の共通時計。日本語合成、同じ録画の声・口・字幕の開始差、準備中・再生中・予約済みの取消から次の発話までの残音 |
| 操作 | src/operator/、web/operator/、web/control.css、test/operator.test.ts | Snapshot、ManualCommand、scene、physics、各領域の状態。位置と倍率、モード切替、保存再起動、機器なしの復旧、出力 URL にキーが混入しないこと |

各担当は `npm test` と領域固有の実行試験を行います。結合はモデル・操作・OBS、追跡、会話・音声・演技、全体の順です。候補ごとに同じ差分で別系列レビューと独立 QA を行う想定です。
