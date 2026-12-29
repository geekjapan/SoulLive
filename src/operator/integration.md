# 操作部品の接続

`mountOperator(host, ports)` は位置・倍率、出力 URL、接続状態、モード、停止、カメラ・マイクの操作を `host` に追加します。既存の口操作は変更しません。現在の入口には未接続です。追加依存はありません。

## 共通側に必要な変更

1. 操作側だけに次の経路を追加します。`/contract.js` は既存の経路を使います。
   - `/operator/panel.js` → `dist/src/operator/panel.js`
   - `/operator/logic.js` → `dist/src/operator/logic.js`
   - `/operator/operator.css` → `web/operator/operator.css`
2. `web/control.html` に空の要素を置き、`src/control.ts` で `mountOperator` を呼びます。部品は Shadow DOM を使うため、要素名による既存の検索や CSS と干渉しません。出力リンクは部品と重複するので、残すのは片方だけにします。
3. `src/view.ts` の EventSource を `follow(events, operator)` に渡します。接続を張り直すときは、新しい EventSource ごとに渡します。描画後の `pose` は遅れたり届かなかったりするため、反映の確認には使えません。
4. 操作用 URL のキーだけが変わると、同じタブではページが再読み込みされません。`src/control.ts` で `hashchange` を受けて再読み込みします。部品は新しいタブで開くよう案内します。

## 接続する関数

キーは関数の内側に置きます。部品は関数が投げた内容を表示も記録もしません。渡さなかった機能は「未接続」と表示します。

| 項目 | 契約 |
| --- | --- |
| outputUrl | `GET /output-url` の本文を返します。`http://127.0.0.1:<ポート>/` に完全一致しないもの、操作側と同じ origin のものは拒否します。 |
| applyScene | `{x,y,scale}` を送り、受理なら `ok`、403 なら `forbidden` を返します。同じ値の Snapshot が 5 秒以内に届いて初めて成功とし、保存します。 |
| setMode | `manual`、`tracking`、`ai` を要求します。`ok` は受付だけです。実際のモードを `operator.mode()` で通知すると選択中になります。 |
| stop | 準備中・再生中・予約済みの発話と字幕を取り消します。`ok` は受付だけです。無音の確認ではありません。切断中も押せます。 |
| devices | クリックから機器を開き、入力が届いたら解決します。失敗時は getUserMedia のエラーをそのまま投げます。track の `ended` は `operator.device(kind, 'ended')` で通知します。 |

位置は画面に対する割合で -1～1、倍率は 0.1～4 です。基点の契約には範囲がないため `logic.ts` に置いています。共通契約に範囲ができたら、そちらを参照してください。

## 保存と復元

操作画面の localStorage の `soullive.operator` に `{version:1, placement:{x,y,scale}}` だけを保存します。モデル、URL、キーは保存しません。保存先は origin ごとなので、操作側のポートを変えると引き継ぎません。

ページを開いて最初の Snapshot が初期位置なら、保存値を一度だけ送ります。初期位置以外なら、サービスの値を優先します。読めない保存内容は使わず、次の保存まで残します。

## 確認

```sh
npx playwright install chromium --no-shell
npm run build
node src/operator/verify.mjs .pilot/operator MODEL.inp
```

位置の反映、モード、停止は試験用サービス、出力 URL と再起動は実サービスと実操作画面への一時的な追加で確認します。カメラは Chromium の疑似機器です。実カメラ、実マイク、OBS、発話の停止は確認しません。
