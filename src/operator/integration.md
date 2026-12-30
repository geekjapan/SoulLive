# 操作部品の接続

`mountOperator(host, ports)` は位置・倍率、出力 URL、接続状態、モード、停止、カメラ・マイクの操作を `host` に追加します。追加依存はありません。

## 現在の接続

- 部品と `/operator/` の3経路は操作側だけにあります。`src/control.ts` が `web/control.html` の `#operator` に置きます。Shadow DOM を使うため、要素名による既存の検索や CSS と干渉しません。
- `src/view.ts` の購読を共有します。`snapshot` と `disconnect` イベントを `operator.snapshot` と `operator.link` に渡します。描画後の `pose` は遅れたり届かなかったりするため、反映の確認には使いません。
- 接続済みは `outputUrl`、`applyScene`、`stop`（WebSocket / `POST /stop`）、`setMode`（`POST /mode`）、`devices.camera`（`src/camera.ts`）、`devices.microphone`（`src/talk.ts`）です。すべての項目が接続済みのため「未接続」表示は出ません。
- 操作用 URL のキーだけが変わったときは、`src/control.ts` がページを読み直します。

## 接続する関数

キーは関数の内側に置きます。部品は関数が投げた内容を表示も記録もしません。渡さなかった機能は「未接続」と表示します。

| 項目 | 契約 |
| --- | --- |
| outputUrl | `GET /output-url` の本文を返します。`http://127.0.0.1:<ポート>/` に完全一致しないもの、操作側と同じ origin のものは拒否します。 |
| applyScene | `{x,y,scale}` を送り、受理なら `ok`、403 なら `forbidden` を返します。同じ値の Snapshot が 5 秒以内に届いて初めて成功とし、保存します。 |
| setMode | `manual`、`tracking`、`ai` を要求します。`ok` は受付だけです。実際のモードを `operator.mode()` で通知すると選択中になります。 |
| stop | 準備中・再生中・予約済みの発話と字幕を取り消します。`ok` は受付だけです。無音の確認ではありません。切断中も押せます。 |
| devices | クリックから機器を開き、入力が届いたら解決します。失敗時は getUserMedia のエラーをそのまま投げます。track の `ended` は `operator.device(kind, 'ended')` で通知します。 |

位置と倍率の範囲は共通契約の `sceneLimits` から作ります。

## 保存と復元

操作画面の localStorage の `soullive.operator` に `{version:1, placement:{x,y,scale}}` だけを保存します。モデル、URL、キーは保存しません。保存先は origin ごとなので、操作側のポートを変えると引き継ぎません。

ページを開いて最初の Snapshot が初期位置なら、保存値を一度だけ送ります。初期位置以外なら、サービスの値を優先します。読めない保存内容は使わず、次の保存まで残します。

モードと顔追跡の感度・反転・正面校正はサービス側の値なので、ここでは保存しません。[サービスの設定の保存](../../docs/contract.md#設定の保存)を参照してください。

## 確認

```sh
npm run verify:operator -- DIRECTORY MODEL.inx
```

実際の操作画面と出力で、反映、保存、復元、キーの不混入を確認します。モードと顔追跡の設定がサービスの再起動後も戻り、カメラとマイクを開かないことも確認します。出力は 640×640 で、キャンバスの配置と画素も調べます。ブラウザの指定は[ブラウザの確認](../../docs/verification.md)と同じです。コピー先のクリップボードは試験用の関数です。停止とマイクは `npm run verify:talk`、`npm run verify:microphone`、`npm run verify:stop` で、モード切替と会話演技は `npm run verify:performance` で、カメラ追跡は `npm run verify:tracking` で確認します。マイクとカメラはページ内の合成音声・合成顔動画を使い、実機デバイスではありません。
