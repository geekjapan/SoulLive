import { maxSamples, asrRate, toPcm16k } from './conversation/audio.js'
import type { Reply, Turn } from './conversation/session.js'
import type { Voiced } from './live.js'

/** Sends an authenticated request. Throws what the operator should read. */
export type Ask = (path: string, body: BodyInit, signal: AbortSignal) => Promise<Response>

const kept = 20
const confirmMs = 1000
/** Maximum time to wait for the first audio block once the worklet is attached. */
const firstFrameMs = 5000
const lost = {
  empty: '聞き取れる言葉がありませんでした。',
  'too-long': '20 秒以内に区切って話してください。',
  stale: '停止したため、この返答は使いません。'
}

/** The conversation part of the control page. microphone opens the input from a click, and ended tells that it is gone. */
export function mountTalk(host: HTMLElement, ask: Ask, ended: (event: 'ended' | 'off') => void) {
  const find = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!
  const line = find<HTMLInputElement>('#line')
  const record = find<HTMLButtonElement>('#record')
  const discard = find<HTMLButtonElement>('#discard')
  const stopMic = host.querySelector<HTMLButtonElement>('#mic-stop')
  const status = find('#talk-status')
  const log = find('#talk-log')
  /** What the operator reads about each request, and about the microphone. None of them can hide another. */
  const lines = new Map<object, string>()
  const waiting = new Map<object, AbortController>()
  const microphoneLine = {}

  function note(who: string, text: string) {
    const item = document.createElement('li')
    item.textContent = who + '：' + text
    log.append(item)
    if (log.childElementCount > kept) log.firstElementChild!.remove()
  }
  function tell(about: object, text: string) {
    if (text) lines.set(about, text)
    else lines.delete(about)
    status.replaceChildren(...[...new Set(lines.values())].map(text => {
      const row = document.createElement('span')
      row.textContent = text
      return row
    }))
  }
  /** Shows the wait and what went wrong, each request for itself. What was already answered makes room for a new one. */
  async function request<T>(path: string, body: BodyInit, done: (result: T) => string) {
    for (const about of lines.keys()) if (!waiting.has(about)) lines.delete(about)
    const id = {}
    const control = new AbortController()
    waiting.set(id, control)
    tell(id, '返答を待っています…')
    let text: string
    try {
      text = done(await (await ask(path, body, control.signal)).json())
    } catch (error) {
      text = error instanceof Error ? error.message : '送れませんでした。'
    }
    // Once stopped it has said so, and that line may be gone again.
    if (waiting.delete(id)) tell(id, text)
  }
  /**
   * Gives up every request that still waits. The service drops them by itself when the stop arrives. confirmed tells
   * whether it has, and only then nothing of them can be heard any more.
   */
  function stop(confirmed: Promise<boolean>) {
    for (const [id, control] of waiting) {
      waiting.delete(id)
      tell(id, '停止を送りました。確認を待っています…')
      control.abort()
      const late = setTimeout(() => {
        if (lines.has(id)) tell(id, '停止を確認できないため、この返答が話されることがあります。')
      }, confirmMs)
      void confirmed.then(ok => {
        clearTimeout(late)
        if (!ok) tell(id, '停止を確認できないため、この返答が話されることがあります。')
        else if (lines.has(id)) tell(id, lost.stale)
      })
    }
  }
  /** Why a line will not be heard, or nothing. */
  function silent(voice: Voiced | undefined) {
    if (voice === 'ready') return ''
    if (voice === 'cancelled' || voice === 'stale') return lost.stale
    if (voice === 'full') return '順番を待つ発話が多すぎます。終わるのを待つか、「発話を停止」を押してください。'
    return '声にできなかったため、この発話は取りやめました。もう一度お試しください。'
  }
  function answered(turn: Turn & { voice?: Voiced }) {
    if (turn.status === 'dropped') return lost[turn.reason]
    if (turn.status === 'disconnected') {
      return 'AI を使えません。「そのまま話す」と手動操作は続けられます。もう一度送ると接続し直します。'
    }
    const problem = silent(turn.voice)
    if (!problem) {
      note('相手', turn.heard)
      note('AI', turn.reply.text)
    }
    return problem
  }

  find<HTMLFormElement>('form').onsubmit = event => {
    event.preventDefault()
    if (!line.value.trim()) return
    void request<Turn>('/talk', JSON.stringify({ text: line.value }), answered)
    line.value = ''
  }
  find('#say').onclick = () => {
    if (!line.value.trim()) return
    void request<Reply & { voice: Voiced }>('/say', JSON.stringify({ text: line.value }), ({ text, voice }) => {
      const problem = silent(voice)
      if (!problem) note('手動', text)
      return problem
    })
    line.value = ''
  }

  // The microphone. Nothing leaves this page until the operator sends the recording.
  let connected = false
  /** The samples and their rate stay together: the next microphone may have another one. */
  let recording: { chunks: Float32Array[], rate: number } | undefined
  /** The rate of the open microphone. */
  let rate = asrRate
  /** The recording is as long as it may be. It waits for the operator and no longer needs the microphone. */
  let full = false
  function show() {
    record.textContent = recording ? '話し終えて送る' : 'マイクで話す'
    record.disabled = !connected && !recording
    discard.hidden = !recording
  }
  /** Ends the recording and returns what was recorded. */
  function take() {
    const taken = recording
    recording = undefined
    full = false
    show()
    return taken
  }
  record.onclick = () => {
    if (!recording) {
      recording = { chunks: [], rate }
      tell(microphoneLine, '')
      return show()
    }
    const { chunks, rate: recordedRate } = take()!
    const samples = new Float32Array(chunks.reduce((sum, { length }) => sum + length, 0))
    let at = 0
    for (const part of chunks) {
      samples.set(part, at)
      at += part.length
    }
    const pcm = toPcm16k(samples, recordedRate).slice(0, maxSamples)
    if (pcm.length) void request<Turn>('/hear', pcm, answered)
  }
  discard.onclick = () => {
    take()
    tell(microphoneLine, '録音を破棄しました。送っていません。')
  }
  function safeClose(context: AudioContext | undefined) {
    if (!context) return
    try {
      void context.close().catch(() => {})
    } catch {}
  }
  let stopActiveMic: (() => void) | undefined
  if (stopMic) stopMic.onclick = () => stopActiveMic?.()
  async function microphone() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    let context: AudioContext | undefined
    const track = stream.getAudioTracks()[0]
    const trackEnded = () => !track || track.readyState === 'ended'
    try {
      if (trackEnded()) throw Error('マイクの接続が切れました。')
      context = new AudioContext()
      const activeContext = context
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const cleanup = () => {
          clearTimeout(timer)
          track!.removeEventListener('ended', onEnded)
          activeContext.removeEventListener('statechange', onState)
        }
        const fail = (message: string) => {
          if (settled) return
          settled = true
          cleanup()
          reject(Error(message))
        }
        const onEnded = () => fail('マイクの接続が切れました。')
        const onState = () => { if (activeContext.state === 'closed') fail('マイクの音声処理が終了しました。') }
        const timer = setTimeout(() => fail('マイクの準備が時間内に終わりませんでした。'), firstFrameMs)
        track!.addEventListener('ended', onEnded, { once: true })
        activeContext.addEventListener('statechange', onState)
        if (trackEnded()) return fail('マイクの接続が切れました。')
        if (activeContext.state === 'closed') return fail('マイクの音声処理が終了しました。')
        activeContext.audioWorklet.addModule('/capture.js').then(() => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }, error => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        })
      })
      if (trackEnded() || activeContext.state === 'closed') throw Error('マイクの接続が切れました。')
      const node = new AudioWorkletNode(activeContext, 'capture', { numberOfOutputs: 0 })
      rate = activeContext.sampleRate
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const cleanup = () => {
          clearTimeout(timer)
          track!.removeEventListener('ended', onEnded)
          activeContext.removeEventListener('statechange', onState)
        }
        const fail = (error: Error) => {
          if (settled) return
          settled = true
          cleanup()
          node.port.onmessage = null
          reject(error)
        }
        const onEnded = () => fail(Error('マイクの接続が切れました。'))
        const onState = () => {
          if (activeContext.state === 'closed') fail(Error('マイクの音声処理が終了しました。'))
          else if (activeContext.state === 'suspended') void activeContext.resume().catch(() => {})
        }
        const timer = setTimeout(() => fail(Error('マイクの音声が届きませんでした。')), firstFrameMs)
        track!.addEventListener('ended', onEnded, { once: true })
        activeContext.addEventListener('statechange', onState)
        if (activeContext.state === 'suspended') void activeContext.resume().catch(() => {})
        if (trackEnded()) return fail(Error('マイクの接続が切れました。'))
        node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
          if (!settled) {
            settled = true
            cleanup()
            resolve()
          }
          if (!recording || full) return
          recording.chunks.push(data)
          if (recording.chunks.length * data.length < recording.rate * maxSamples / asrRate) return
          full = true
          tell(microphoneLine, '20 秒に達したため、録音を止めました。まだ送っていません。「話し終えて送る」か「録音を破棄」を選んでください。')
        }
        try {
          activeContext.createMediaStreamSource(stream).connect(node)
        } catch (error) {
          fail(error instanceof Error ? error : Error('マイクの入力を接続できませんでした。'))
        }
      })
    } catch (error) {
      for (const item of stream.getTracks()) item.stop()
      safeClose(context)
      throw error
    }
    connected = true
    if (stopMic) stopMic.hidden = false
    show()
    const activeContext = context!
    const finish = (reason: 'ended' | 'off' = 'ended') => {
      if (!connected) return
      connected = false
      if (stopActiveMic === stopNow) stopActiveMic = undefined
      if (stopMic) stopMic.hidden = true
      activeContext.removeEventListener('statechange', onRuntimeState)
      if (recording && !full) {
        take()
        tell(microphoneLine, reason === 'off'
          ? 'マイクを停止したため、途中の録音は破棄しました。送っていません。'
          : 'マイクの接続が切れたため、途中の録音は破棄しました。送っていません。')
      }
      for (const item of stream.getTracks()) item.stop()
      show()
      safeClose(activeContext)
      ended(reason)
    }
    const stopNow = () => finish('off')
    const onRuntimeState = () => { if (activeContext.state === 'closed') finish('ended') }
    stopActiveMic = stopNow
    activeContext.addEventListener('statechange', onRuntimeState)
    track!.onended = () => finish('ended')
    if (trackEnded() || activeContext.state === 'closed') finish('ended')
  }
  return { microphone, stop }
}
