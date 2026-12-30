import { maxBytes, type ManualCommand, type Missed, type OutputStatus, type Snapshot, type SpeechPacket, type VoiceState } from './contract.js'
import { mountCamera, type TuningState } from './camera.js'
import { inspectModel } from './model/inspect.js'
import { openPlayer } from './model/player.js'
import type { SocketEvents } from './events.js'
import { mountOperator, type Outcome } from './operator/panel.js'
import { mountTalk } from './talk.js'
import { events } from './view.js'

const key = location.hash.slice(1)
/**
 * The number the service gave to this page, and how often stop was pressed since. Every request carries both, because the
 * browser may send each on a connection of its own, and the service must still know what was asked before a stop and what
 * after it. For the stops of other pages they carry the epoch that this page knew. Before there is a number nothing was
 * asked, so a stop needs none.
 */
let page: string | undefined
let stops = 0
let epoch = 0
let numbering: Promise<void> | undefined
let unnumberedStops = 0
let waitStop: Promise<unknown> = Promise.resolve()
const headers = () => ({ 'X-Control-Key': key, ...page && { 'X-Control-Page': `${page}.${stops}.${epoch}` } })
const input = document.querySelector<HTMLInputElement>('#file')!
const slider = document.querySelector<HTMLInputElement>('#mouth')!
const controls = document.querySelector('fieldset')!
const statusText = document.querySelector('#notice')!
const mouthValue = document.querySelector('output')!
const outputAlert = document.querySelector<HTMLElement>('#output-alert')!
/** What this page has drawn. */
let actor: Snapshot['actor'] = null
/** What the service holds now. The two differ while a model is loading and after this page could not draw it. */
let current: string | undefined

// Another address differs only behind the #, which alone would leave the old key in use.
window.addEventListener('hashchange', () => location.reload())
if (!key) {
  input.disabled = true
  statusText.textContent = '起動時の操作用 URL を開いてください。'
}

const tooLarge = 'ファイルの上限は 32 MiB です。'
const unreachable = 'サービスに接続できません。SoulLive が起動しているか確認し、もう一度操作してください。'
const restart = 'PC を再起動し、SoulLive を起動し直してください（Windows ではシャットダウンではなく「再起動」を選びます）。'
const records = {
  unsaved: '音声の担当を記録できないため、出力先を変えていません。ディスクの空き容量と、SoulLive のフォルダーに書き込めるかを確かめてください。直ると自動で続けます。',
  broken: `前回の音声の担当の記録が壊れていて、どの画面の音声が残っているか分からないため、音声を保留しています。映像、字幕、操作はそのまま使えます。${restart}`,
  unreadable: '前回の音声の担当の記録を読めず、どの画面の音声が残っているか分からないため、音声を保留しています。映像、字幕、操作はそのまま使えます。' +
    'SoulLive のフォルダーにある .runtime/voice-holder を読めるように直してください。直ると自動で続けます。'
}
async function send(path: string, body: BodyInit, signal?: AbortSignal) {
  const response = await fetch(path, { method: 'POST', headers: headers(), body, signal: signal ?? null })
    .catch(() => { throw Error(unreachable) })
  if (response.status === 403) throw Error('起動時の新しい操作用 URL を開いてください。')
  if (response.status === 413) throw Error(tooLarge)
  return response
}
async function post(path: string, body: BodyInit, refused = '変更できません。現在のモデルを確認してください。') {
  const response = await send(path, body)
  if (!response.ok) throw Error(refused)
  return response
}
const learn = (known: { epoch: number }) => { epoch = Math.max(epoch, known.epoch) }
/** A number that did not come is asked for again with the next request. */
function numbered(): Promise<void> {
  if (numbering) return numbering
  const pending = (async () => {
    for (;;) {
      const before = unnumberedStops
      const response = await post('/page', '{}', '送れませんでした。もう一度お試しください。')
      const issued = await response.json()
      learn(issued)
      const added = unnumberedStops - before
      if (added === 0 || epoch >= issued.epoch + added) {
        page = issued.page
        return
      }
      // One or more unnumbered stops ran while /page was in flight and not all of their epochs have arrived yet.
      await waitStop
    }
  })().catch(error => {
    if (numbering === pending) numbering = undefined
    throw error
  })
  return numbering = pending
}
if (key) numbered().catch(() => {})
function enable() {
  controls.disabled = !key || !actor || actor.model.id !== current || input.disabled
}
function report(error: unknown) {
  statusText.textContent = error instanceof Error ? error.message : '操作に失敗しました。'
}

input.onchange = async () => {
  const file = input.files?.[0]
  if (!file) return
  input.disabled = controls.disabled = true
  statusText.textContent = 'モデルを確認中…'
  try {
    const format = file.name.split('.').pop()?.toLowerCase()
    if (format !== 'inp' && format !== 'inx' && format !== 'iki') {
      throw Error('INP、INX または IKI を選択してください。')
    }
    if (file.size > maxBytes) throw Error(tooLarge)
    const bytes = new Uint8Array(await file.arrayBuffer())
    const rig = await inspectModel(bytes, format)
    // Opening includes a first drawing, so the file is not even sent when this browser cannot show it.
    const trial = await openPlayer(bytes, format, rig)
    try {
      trial.dispose()
    } catch (error) {
      console.error('試し描画を解放できません。', error)
    }
    // The service keeps the current model until this page confirms that the uploaded one was drawn.
    const { modelId } = await (await post('/model/' + format, bytes)).json()
    await post('/model/commit', JSON.stringify({ modelId }))
    statusText.textContent = ''
  } catch (error) {
    // Opening a model also reads parts of the engine from the service. Without it the error says nothing useful.
    report(await fetch('/output-url').then(() => error, () => Error(unreachable)))
  } finally {
    input.value = ''
    input.disabled = false
    enable()
  }
}

let pending: ManualCommand | undefined
let sending = false
async function setMouth(value: number | null) {
  if (!actor) return
  pending = { modelId: actor.model.id, part: 'mouth', value }
  if (sending) return
  sending = true
  try {
    while (pending) {
      const change = pending
      pending = undefined
      await post('/manual', JSON.stringify(change))
    }
    statusText.textContent = ''
  } catch (error) {
    // Drop what was queued behind the failure. The value the service still has is shown below.
    pending = undefined
    report(error)
  } finally {
    // Nothing moved the slider while the edits were on their way.
    sending = false
    showMouth()
  }
}
slider.oninput = () => void setMouth(slider.valueAsNumber)
for (const button of controls.querySelectorAll('button')) {
  button.onclick = () => {
    const action = button.dataset.action as 'min' | 'max' | 'rest' | 'release'
    if (actor) void setMouth(action === 'release' ? null : actor.model.rig.mouth[action])
  }
}
for (const [id, path] of [['#reload', '/output/reload'], ['#restore', '/model/restore']] as const) {
  outputAlert.querySelector<HTMLButtonElement>(id)!.onclick = async () => {
    try {
      await post(path, JSON.stringify({ modelId: current }))
      statusText.textContent = ''
    } catch (error) {
      report(error)
    }
  }
}

const voiceOutput = document.querySelector<HTMLSelectElement>('#voice-output')!
const voiceStates: Record<VoiceState, string> = {
  none: '音声を出す配信画面がありません。映像と字幕は全画面に出ます。',
  waiting: '出力先の応答を待っています。',
  ready: '音声を出せます。選んだ後に始まる発話から鳴ります。',
  blocked: 'ブラウザーが音声の再生を止めています。その配信画面を一度クリックしてください。',
  hidden: '配信画面が表示されていないため、音声を出しません。',
  lost: '出力先と通信できません。その画面を確認するか、別の出力先を選んでください。'
}
const missed: Record<Missed, string> = {
  failed: '音声を読み取れません。',
  late: '出力先の準備が間に合いませんでした。',
  switched: '準備中に音声の出力先が変わりました。'
}
const voiceRefused = '音声の出力先の状態が変わったため、操作を取り消しました。今の一覧と案内を見て、もう一度選んでください。'
document.querySelector<HTMLButtonElement>('#show-number')!.onclick = async () => {
  try {
    await post('/output/number', '{}')
    statusText.textContent = ''
  } catch (error) {
    report(error)
  }
}
voiceOutput.onchange = async () => {
  try {
    await post('/voice', JSON.stringify({ output: voiceOutput.value ? Number(voiceOutput.value) : null }), voiceRefused)
    statusText.textContent = ''
  } catch (error) {
    showVoice()
    report(error)
  }
}
let outputs: OutputStatus | undefined
function showVoice() {
  if (!outputs) return
  const { pages, voice } = outputs
  const options = [new Option('担当なし（音声を出さない）', ''), ...pages.map(({ number, name, connected }) =>
    new Option(`出力 ${number}（${name}）${connected ? '' : ' 切断中'}`, String(number)))]
  const text = (list: Iterable<HTMLOptionElement>) => [...list].map(option => option.text).join('\n')
  // An open list closes when it is replaced.
  if (text(options) !== text(voiceOutput.options)) voiceOutput.replaceChildren(...options)
  voiceOutput.value = String(voice.output ?? '')
  voiceOutput.disabled = !key
  const { holder } = voice
  const note = voice.missed ? '直前の発話は音声を出せませんでした。' + missed[voice.missed] + '字幕と口は続けています。' : ''
  document.querySelector('#voice-status')!.textContent = note + (voice.record ? records[voice.record] :
    holder === null ? voiceStates[voice.state] :
    `音声を保留しています。出力 ${holder} の音声が止まったと確認できるまで、どの画面からも音声を出しません。` +
      '映像、字幕、手動操作は続きます。保留中の発話が後から鳴ることはありません。' +
      `タブ名「SoulLive 出力 ${holder}」の画面を応答させるか閉じてください。止まったと確認できれば自動で再開します。` +
      'それでも再開しないときは、' + restart)
}

function showMouth() {
  if (!actor) return
  const value = actor.pose.mouth?.value ?? actor.model.rig.mouth.rest
  if (!pending && !sending) slider.value = String(value)
  mouthValue.value = value.toFixed(2)
}
const result = ({ ok, status }: Pick<Response, 'ok' | 'status'>) => ok ? 'ok' : status === 403 ? 'forbidden' : 'failed'
const talk = mountTalk(document.querySelector<HTMLElement>('#talk')!, async (path, body, signal) => {
  await numbered()
  signal.throwIfAborted()
  const response = await send(path, body, signal)
  if (response.status === 410) throw Error('この操作画面は古くなったため、送った内容を使いませんでした。画面を再読み込みしてから、もう一度送ってください。')
  if (!response.ok) throw Error('送れませんでした。もう一度お試しください。')
  return response
}, event => operator.device('microphone', event))
const face = mountCamera(document.querySelector<HTMLElement>('#face')!, post, event => operator.device('camera', event))
let modeSelections = 0
let modeQueue: Promise<unknown> = Promise.resolve()
const operator = mountOperator(document.querySelector<HTMLElement>('#operator')!, {
  outputUrl: async () => (await fetch('/output-url')).text(),
  async applyScene(placement) {
    return result(await fetch('/scene',
      { method: 'POST', headers: { 'X-Control-Key': key }, body: JSON.stringify(placement) }))
  },
  stop() {
    if (page) stops++
    const stopped = halt()
    if (!page) {
      unnumberedStops++
      waitStop = waitStop.then(() => stopped.catch(() => {}))
    }
    talk.stop(stopped.then(outcome => outcome === 'ok', () => false))
    return stopped
  },
  setMode(mode) {
    modeSelections++
    const run = modeQueue.then(async () => result(await fetch('/mode', {
      method: 'POST', headers: headers(), body: JSON.stringify({ mode })
    })))
    modeQueue = run.catch(() => {})
    return run
  },
  devices: {
    // Opening the camera switches the automatic source to face tracking unless the operator picked another mode meanwhile.
    async camera() {
      const before = modeSelections
      await face.camera()
      if (modeSelections === before) {
        const run = modeQueue.then(() => post('/mode', JSON.stringify({ mode: 'tracking' })).catch(report))
        modeQueue = run.catch(() => {})
        await run
      }
    },
    microphone: talk.microphone
  }
})
/** The stops that wait for their answer. */
const halting = new Map<number, (outcome?: Outcome) => void>()
let halts = 0
/** Resolves once the service has stopped everything. The open socket carries it past all requests that wait. */
async function halt(): Promise<Outcome> {
  const id = ++halts, from = headers()
  const answer = new Promise<Outcome | undefined>(resolve => { halting.set(id, resolve) })
  if (!(events as SocketEvents).send({ stop: id, key, page: from['X-Control-Page'] })) halting.get(id)!()
  const outcome = await answer
  halting.delete(id)
  // Without a connection, or when it broke before the answer. A stop that has arrived already does no more.
  return outcome ?? result(await fetch('/stop', { method: 'POST', headers: from, body: '{}' }))
}
window.addEventListener('stopped', event => {
  const { id, outcome } = (event as CustomEvent<{ id: number, outcome: Outcome }>).detail
  const settle = halting.get(id)
  halting.delete(id)
  settle?.(outcome)
})
window.addEventListener('disconnect', () => {
  const pending = [...halting.values()]
  halting.clear()
  for (const settle of pending) settle()
})
window.addEventListener('speech', event => learn((event as CustomEvent<SpeechPacket>).detail))
window.addEventListener('tuning', event => face.applyTuning((event as CustomEvent<TuningState>).detail))
window.addEventListener('snapshot', event => {
  const { detail } = event as CustomEvent<Snapshot>
  learn(detail.speech)
  current = detail.actor?.model.id
  enable()
  operator.snapshot(detail)
  operator.mode(detail.mode)
})
// The connection opens again by itself unless it is closed.
window.addEventListener('disconnect', event => {
  operator.link((event as CustomEvent<number>).detail === EventSource.CLOSED ? 'closed' : 'lost')
})
window.addEventListener('pose', event => {
  actor = (event as CustomEvent<Snapshot>).detail.actor
  enable()
  if (!actor) {
    mouthValue.value = '—'
    document.querySelector('#info')!.textContent = 'ParamMouthOpenY'
    return
  }
  const { min, max, rest } = actor.model.rig.mouth
  slider.min = String(min)
  slider.max = String(max)
  showMouth()
  controls.querySelector<HTMLButtonElement>('[data-action=release]')!.disabled = actor.manual.mouth === undefined
  document.querySelector('#info')!.textContent =
    `${actor.model.format.toUpperCase()} · ${actor.model.id.slice(7, 15)}　範囲 ${min} ～ ${max}　初期値 ${rest}`
})
window.addEventListener('outputs', event => {
  outputs = (event as CustomEvent<OutputStatus>).detail
  showVoice()
  const { connected, failed, restorable } = outputs
  outputAlert.hidden = !failed
  outputAlert.querySelector<HTMLButtonElement>('#restore')!.hidden = !restorable
  outputAlert.querySelector('p')!.textContent =
    `出力画面 ${connected} 件のうち ${failed} 件で現在のモデルを表示できません。読込前の表示が残っている場合があります。`
})
