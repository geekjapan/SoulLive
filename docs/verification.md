# 手動パイロットの確認

[起動手順](../README.md) の依存取得後に `npm test` を実行します。型検査、部位ごとの優先判定と固定の解除、再接続・順序逆転・取消後の発話、モデルの範囲、HTTP の操作権限、Host、サイズ上限、同時投入、状態通知を確認します。単体試験の簡易ヘッダーは描画の証拠には使いません。

## モデルを用意する

[Soul2D のコマンド](https://github.com/geekjapan/Soul2D/blob/d6bf6d776b64fc74d7f4f607c15bdc9d64f0726e/doc/commands.md) が使える環境で、`soul2d-core` を PATH に追加します。確認に使った Linux x86-64 版は 0.9.1、ビルド元パッケージ d6bf6d7、実行ファイルの SHA-256 は `62ca78247b57fe65a505abfadb9b049f53f6bd78b9a3edeb08b712f104700bca` です。

### Stella を変換する

[利用条件](sources.md) を確認してから実行します。以下は Linux の例です。再試行時も作業用ディレクトリを新しく作ります。

```sh
mkdir -p .pilot
work=$(mktemp -d .pilot/stella-XXXXXX)
base=https://raw.githubusercontent.com/zeikar/iki/d7483319c8c7b318a41a46842418a880bf3b32b9
curl -fsSL "$base/LICENSE" -o "$work/LICENSE"
curl -fsSL "$base/examples/playground/public/stella.iki" -o "$work/stella.iki"
echo "89769ffab847b86c6eeef1418980d465bc465976b95d65bb0466e9abc0edb917  $work/stella.iki" | sha256sum -c -
soul2d-core convert "$work/stella.iki" "$work/stella.inx" --report
soul2d-core convert "$work/stella.inx" "$work/stella.inp"
soul2d-core validate "$work/stella.inp"
sha256sum "$work"/stella.in?
```

照合が失敗したファイルは使用しないでください。試験時の変換はいずれも警告なし。INX は `f2f367bf51b96dc28acff6985fb65d67229dea348def0618474f6747f57e1494`、INP は `71b021b3ddf1b93abe7ee8d62aa156266ed4a331f258fa8b8ca5d2aaee77d511` でした。両方とも 41 パーツ、47 パラメータ、画像は INX が3枚、INP が1枚です。口は UUID 65、範囲 0～1、初期値 0 です。Iki の物理やモーションの再現性はこの変換結果から判断できません。

### 外部モデルを使わずに試す

```sh
npx playwright install chromium --only-shell
npm run fixture -- "$(command -v soul2d-core)"
```

最終行の `orbit.inp` または隣の `orbit.inx` を開きます。これは独自作画から Soul2D 本体を通す別試験です。

## ブラウザで測る

```sh
npx playwright install chromium --only-shell
npm run verify -- "$work/stella.inx" "$work/check-inx" 300,270,350,300
npm run verify -- "$work/stella.inp" "$work/check-inp" 300,270,350,300
npm run verify -- "$work/stella.iki" "$work/check-iki" 290,253,355,315
npm run verify:iki -- "$work/stella.iki"
npm run verify:operator -- "$work/check-operator" "$work/stella.inx"
npm run verify:failures -- "$work/stella.inp" "$work/stella.inx"
```

Chromium はサンドボックスを有効にして起動します。使えない Linux 環境では、保護を外さずに `npx playwright install firefox` と `BROWSER=firefox` を指定してください。Firefox は画面のある環境（Xvfb でも可）で起動します。GPU が使えない隔離試験環境では、信頼できる入力に限り `SWIFTSHADER=1` で Chromium のソフトウェア描画を明示できます。通常のブラウザや OBS の設定は変更しません。独自作画の場合はモデルのパスを変更し、口の範囲に `248,295,392,400` を使います。

試験ごとに空きポートを使い、操作画面と出力を別のブラウザコンテキストで開きます。出力解像度は 640×640、DPR は 1。末尾の4値は左上原点の x 最小、y 最小、x 最大、y 最大で、両端を含みます。WebGL 2 の `readPixels` で RGBA のどれかが違う画素を閉口時と比較します。実効値は、INX・INP では WASM の `njgGetParameters`、Iki ではエンジンの `getParameter` から読み戻します。

- `result.json` の version と renderer、alpha、四隅の α=0、透明・不透明画素の両方、GL エラー 0 を確認します。
- 半開と全開で口領域に差があり、2枚が異なること、全開で再接続しても同じ画像に戻ることを確認します。初期値 0 への復帰後は全画素差 0 が条件です。
- モデルにある各部位を単独で動かして差が出ること、固定の解除で元の画像に戻ること、シーンの移動・縮小と復帰、物理が有効な間だけ描画が続くことを確認します。
- 出力と操作プレビューの両方で、背景 RGB (240,232,224) と (16,24,32) に重ねた画面を撮り、キャンバスの乗算済み RGB ＋ 背景色 × (1 − α) との差が全画素で 2 以内か調べます。透明・半透明・不透明の画素がすべて必要です。
- 壊れた入力を選択した後も前の表示を保つことを確認します。PNG は出力先のみに保存し、実データはコミットしません。

`verify:iki` は Stella の原本だけが対象です。確認の範囲は [Iki の説明](../src/model/iki-integration.md#確認)にあります。`verify:operator` は[操作部品の説明](../src/operator/integration.md#確認)のとおりです。

`verify:failures` は、正常なモデルを表示した後に失敗を1種類ずつ起こします。末尾に 0～23 を付けると1件だけ実行できます。

- 上限は、ページ内で `MAX_TEXTURE_SIZE` の返り値を 64 に変えて確認します。転送の失敗は、画像の幅を負にして WebGL に実際のエラーを出させます。実際の上限を超える画像や GPU メモリの不足は再現しません。
- 操作側では送信が0件で Snapshot が変わらないこと、出力側では直前の画素が一致し、操作画面に通知が出て、読み直しで復帰することを確認します。出力からの要求が GET だけで、操作キーを含まないことも見ます。
- 検査を通る3種類の不正なファイル（ノードなし、復号できない画像、画像の割当なし）、旧プレイヤーの解放失敗、口の送信失敗からの復帰、後から追加した style の拒否も対象です。
- 出力だけの失敗から1回の操作で、出力が最後に表示できたモデルへ戻ることを確認します。読み直しの再失敗、同じ失敗ファイルの選び直し、別のファイルの失敗、出力を閉じている間の確定、遅れた報告、片方だけの失敗と再接続を挟みます。戻した後は、開いたままの出力と新しい出力の全画素が、口とシーンの変更のたびに一致することを見ます。表示できたモデルが一度もなければ、戻せないことを確認します。
- 操作画面が現在のモデルを描画できないときの読み直し、報告中に発行した発話の欠落がないことも見ます。
- 描画の中断は `WEBGL_lose_context` で起こします。静止中、口の動作中、物理の有効中、2回連続のそれぞれで、操作画面と出力が操作なしで描き直し、中断していない画面と全画素が一致することを確認します。別のモデルの読込中の中断は、読込の失敗と中断のどちらが先でも、現在のモデルが出ることを確認します。物理が有効な間は2つの画面の揺れがそろわないため、動き続けることだけを見て、無効にしてから画素を比べます。揺れがあるのは Iki だけです。描き直せない場合は、2～4回で止まり、通知と戻す先が残ることを確認します。GPU の実際の異常は再現しません。
- 約 10 ms ごとに発話を発行しながらモデルを切り替え、両方の画面が最後の状態に追いつくこと、描画の回数が状態の更新より少ないことを確認します。
- サービスの停止中、送信中の切断、再起動後の古いキーのそれぞれで12回ずつモデルを送り、毎回日本語の案内が出ることを確認します。切断の表示が再描画で消えないこと、新しい操作用 URL を開くと古いキーが残らないことも見ます。

## 会話を測る

```sh
npm run models
npm run verify:talk -- "$work/stella.inx"
npm run verify:microphone
npm run verify:stop
```

実際のモデルと操作画面で、文字と音声の会話、履歴、worker の強制終了後の復帰、作り直せない間の手動継続、停止、声に合わせた口の動きを確認します。マイクの代わりに、合成した日本語音声をページ内の MediaStream に流します。`verify:microphone` は、録音中の切断、破棄、20 秒での停止のそれぞれで、送信を押すまで何も送らないことを確認します。モデルは使いません。実機のマイクとブラウザの許可は確認しません。`verify:stop` は、操作画面を8つのタブで開いて返答待ちで埋め、それぞれのタブから停止し、押してから音が止まるまで 200 ms 未満であることを確認します。停止の確認を待つ表示と、確認できない時の案内、送信と停止の順序の入れ替え、遅れた応答が次の依頼の待機とエラーの表示を消さないことも、実際の操作画面で見ます。推論と声は代役です。音が必要なので、音声出力（仮想でも可）を用意します。`npm test` の実 chibi 試験は、`SOULLIVE_CHIBI_RUNTIME=node_modules/chibi-runtime`、`SOULLIVE_CHIBI_MODELS` と `SOULLIVE_CHIBI_VOICES` に `.runtime/chibi` を指定すると動きます。

## 顔追跡と会話演技を測る

```sh
npm run face
npm run verify:tracking -- "$work/stella.inx" /path/to/face.webm "$work/check-tracking-inx"
npm run verify:performance -- "$work/stella.inx" "$work/check-performance-inx"
```

- `verify:tracking` は操作画面内で実 MediaPipe 検出器を動かし、合成顔動画（`face.webm`）を仮想カメラとして流します。正面校正、左右・上下・傾き・左右まばたき・口の画素変化、反転設定、口の手動固定優先、顔喪失時の待機動作への自然復帰、カメラ停止・再開始・切断、送信ペイロードが数値のみ（300 バイト未満）であることを INX・INP・Iki の3形式で検証します。物理カメラ実機は未確認です。
- `verify:performance` は許可リストの表情・視線・動作（smile、sad、left、right、nod、shake、tilt、wave；left/right は画面左/右の `yaw` 符号と画素差を含む）が発話時計と字幕・口に同期して実モデル画素を動かすこと、手動・AI モード切替、待機呼吸、終了・停止・次発話で AI 演技が残留しないことを INX・INP・Iki の3形式で検証します。

## 配信画面の声と字幕を測る

```sh
npm run verify:obs -- "$work/stella.inx" "$work/check-obs-page" page
npm run verify:obs -- "$work/stella.inx" "$work/check-obs-sync" sync
npm run verify:obs -- "$work/stella.inx" "$work/check-obs-first" first
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-switch" switch
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-broken" broken
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-frozen" frozen
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-restart" restart
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-ended" ended
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-leave" leave
npm run verify:voice -- "$work/stella.inx" "$work/check-voice-return" return
```

Firefox、X11 の画面、FFmpeg、専用の PulseAudio を使います。既存の音声設定を変えないよう、別の実行ディレクトリで `pulseaudio -n` を起動し、次のモジュールを読み込んで `PULSE_SERVER` をそのソケットに向けます。3つのブラウザの音が、1つの録音の別チャンネルに入ります。

```text
module-null-sink sink_name=all rate=48000 channels=3 channel_map=front-left,front-right,front-center
module-remap-sink sink_name=out1 master=all channels=1 channel_map=mono master_channel_map=front-left remix=no
module-remap-sink sink_name=out2 master=all channels=1 channel_map=mono master_channel_map=front-right remix=no
module-remap-sink sink_name=out3 master=all channels=1 channel_map=mono master_channel_map=front-center remix=no
```

- `page` は、明暗の背景での字幕の透過、発話中の取消から次の発話まで、非表示・番組外・再読込の後に過去の発話が戻らないことを確認します。
- `sync` は実際の合成音声を使い、画面と音を1つのファイルに録ります。字幕と声の開始差、声の大きさに対する口の遅れ、停止を押した後に残る音を測ります。`.runtime/chibi` のモデルが必要です。GPU がない環境では1回の描画に約 40 ms かかり、口がその分遅れます。
- `first` は、配信画面を3回開き直し、開いた直後の発話と2回目以降の発話を、短い文と長い文で分けて測ります。録音と元の音声を比べ、声の長さの差が 15 ms 未満で、予告した時刻からのずれが 120 ms 未満であることを確認します。120 ms は、映像に対する声の遅れに気付き始める 125 ms（ITU-R BT.1359）より短く取った値です。`sync` と、声の各試験にも同じ上限を使います。
- `switch` は、別プロファイルの3つのブラウザで4画面を同時に開き、担当なし、再生の許可、明示した切替、発話中の切替と消音、同じブラウザの2画面、再接続を確認します。
- `broken` は、通信だけの途絶、無音の間と発話中の再読込、取消、ブラウザ全体を止めたままの強制終了、動作中の強制終了を確認します。強制終了の後は、どの画面も鳴らず、映像、字幕、手動操作が続くことを見ます。
- `frozen` は、発話中のブラウザ全体を止めて再開することを6回くり返します。1回おきに、止めた後で接続も切ります。再開の前後は短い発話を続けて流し、最も重なりやすい条件にします。
- `restart` は、発話中のブラウザ全体を止めたままサービスを異常終了させ、起動し直します。前の出力が動き出して無音を伝えるまで、新しい出力が鳴らないことを2回確認します。
- `ended` は、1回目はサービスが出力を無音にしてから終え、次の画面が待たずに鳴ることを見ます。2回目は止めたままのブラウザを強制終了し、どの画面も鳴らず、映像、字幕、手動操作が続くことを見ます。

- `leave` は、発話中の画面を隠す、番組から外す、再読み込みするのそれぞれで、録音で音が止まった後に無音の通知が出ることを見ます。音声スレッドを 400 ms 遅らせた場合と、出力の遅れをブラウザが教えない場合も含みます。続けて、離れる前に頼んだ許可が戻った後に届いても使わないことと、無音を記録できないまま画面が閉じても、書き込めるようになれば次の画面へ渡ることを確認します。隠す操作と番組から外す操作は、ページ内のイベントで模擬します。
- `return` は、担当の画面を接続を保ったまま止め、保留中に始まった発話の途中で再開することを4回くり返します。その発話は鳴らず、次の発話から鳴ることを見ます。

7つとも、発話ごとに違う高さの音を使います。同時に鳴った時間が 0 ms、担当した画面での再生が1回、ほかの画面では0回であることが条件で、許容値はありません。同じ出力先で2つの音が重なると、録音の振幅が1つの音の最大値を超えます。`peak` でこれを全部の切替について検査します。止まったブラウザや音声スレッドは、動き出した瞬間に合成済みの音の残りを出すことがあります。`rests` に記録し、同じ発話の残りで 50 ms 未満であることを条件にして、同時に鳴った時間の計算にも含めます。ほかの音が鳴れば不合格です。画面が声と別に出す微小な信号も音として数え、同時に鳴った時間、切替や停止の後に残る時間、無音の通知との前後を同じ条件で調べます。`calm` は、声がない間の最大値です。2画面の信号が同じ出力先で重なると、1画面分を超えて不合格になります。各行の `soundAfterCutMs` は切替や停止の後に残った声、`sentAfterCutMs` は信号も含めた値、`silentBeforeMs` は次の発話が始まる前にどの画面も無音だった時間です。`sharedMs` は、1つの録音チャンネルを使う2画面が同時に出した音の長さで、画面側の記録から求めます。

PC の再起動は、記録の起動の識別子を差し替えた模擬です。実際の PC は再起動しません。実際の OBS も含みません。

## OBS で別に測る

1. 専用プロファイルと空のシーンを用意します。マイク、デスクトップ音声、モニタリング、配信を使いません。画像の録画先も分離します。
2. 1920×1080、30 fps の画面に 960×1080 の色ソースを2つ並べます。左を RGB (16,24,32)、右を (240,232,224) にします。上に 1920×1080 のブラウザソースを置き、出力 URL を指定します。カスタム CSS は空にします。
3. Stella の INP を選び、H.264 の MKV で閉口、全開、初期値への復帰を数秒ずつ録画します。録画停止要求時刻と録画完了時刻を別々に残し、完了後に OBS を終了します。
4. 録画を復号し、左右の上下端が元の色に近いことを確認します。圧縮を考慮し各色差は 8 以内を目安とします。左上原点で 920 ≤ x < 1015、452 ≤ y < 511 を口の範囲とし、閉口からの RGB 最大成分差が 40 を超える画素数を開口・復帰で比べます。
5. `ffprobe -v error -select_streams v -show_entries frame=pts_time -of csv=p=0 recording.mkv` で時刻差を調べます。録画開始ログとの差から停止要求を PTS に対応させる方法には時計の誤差があります。定常、停止直前、停止後を区別し、停止後にフレームがなければ未観測とします。

### これまでの実測と版

下の透過の録画と声の先頭の欠けは、顔追跡、会話演技、待機の呼吸と瞬き、設定の保存を加える前の版で測った値で、現行版の合格の根拠にはしません。待機の動きを加えた版では画面を描き直し続けるため、遅れと負荷の値は変わる可能性があります。会話演技を加え、設定の保存を加える前の版では、GPU のない Linux の OBS 32.2.2 で、表情を伴う発話の録画と緊急停止を確認しましたが、下の値は測り直していません。

現行版で確かめていないのは、実 OBS での透過の合成、声・口・字幕の遅れ、停止後に残る時間、長時間の連続運転と負荷です。GPU のある環境の OBS、実カメラ、実マイク、実スピーカー、macOS と Windows も未確認です。

#### 透過の録画

Linux の一時プロファイルでは OBS 32.2.2、obs-browser 2.26.9、CEF 127.0.6533.120 を使いました。長い一時ディレクトリ名で CEF が中断し、短縮後もブラウザのハードウェアアクセラレーションが有効な場合は GPU プロセスが終了しました。短い一時パスと専用プロファイルのブラウザアクセラレーション無効で録画できました。これは半透明の合成を直す前の版での短時間の手動映像試験です。連続運転、実カメラとマイクの検証は含みません。

#### 声の先頭の欠け

無音の後も声の先頭を取り込めるように、信号を出すようにした版の値です。同じ OBS で、ブラウザソースの「OBS で音声を制御する」を有効にし、録画とモニタリングの両方を元の音声と比べました。GPU のない Linux で、1280×720、30 fps、配信はしていません。

- 製品を使わない確認ページで、無音の後に 20 Hz の信号を強さを変えて流しました。実効値 -73 dBFS 以上で取り込みが続き、-74 dBFS では続きません。製品は、余裕を見て -69 dBFS（最大値 -66 dBFS）にしています。取り込みが始まるまでは、-69 dBFS 以上で 51～67 ms、境目に近い強さで最大 444 ms でした。製品は 1.5 秒待ちます。
- 信号を出す前の版では、3 秒以上の無音の後に先頭が最大約 60 ms 欠けました。負荷の高い別の測定では最大約 830 ms 欠けています。信号を出す版では、開いた直後、0.8・3・8・15・30 秒の無音の後、停止の後、シーンを切り替えて戻した後の 14 回すべてで、欠けは 0 ms でした。
- 信号を出す版で、声は字幕より 12～106 ms、口は声より -9～122 ms 遅れました。OBS が音を取り込む遅れはページから分からないため、開始の時刻に含めていません。停止を押してから声と信号が消えるまでは、モニタリングで 94～102 ms でした。
- 声がない間の録音では、信号の直流のずれは -130 dBFS 以下でした。信号は 0 から始まり、5 ms かけて消えます。ただし OBS は波の途中から取り込むため、取り込みの始まりに最大 -66 dBFS の段差が入ります。スピーカーで鳴らした時の音圧は測っていません。20 Hz でこの大きさの音は、通常の音量では人の聞こえる下限を大きく下回ります。
