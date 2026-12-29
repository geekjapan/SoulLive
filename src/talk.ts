import { maxSamples, asrRate, toPcm16k } from './conversation/audio.js'
import type { Reply, Turn } from './conversation/session.js'
import type { Voiced } from './live.js'

/** Sends an authenticated request. Throws what the operator should read. */
export type Ask = (path: string, body: BodyInit) => Promise<Response>

const kept = 20
const lost = {
  empty: '聞き取れる言葉がありませんでした。',
  'too-long': '20 秒以内に区切って話してください。',
  stale: '停止したため、この返答は使いません。'
}

/** The conversation part of the control page. microphone opens the input from a click, and ended tells that it is gone. */
export function mountTalk(host: HTMLElement, ask: Ask, ended: () => void) {
  const find = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!
  const line = find<HTMLInputElement>('#line')
  const record = find<HTMLButtonElement>('#record')
  const discard = find<HTMLButtonElement>('#discard')
  const status = find('#talk-status')
  const log = find('#talk-log')
  let waiting = 0

  function note(who: string, text: string) {
    const item = document.createElement('li')
    item.textContent = who + '：' + text
    log.append(item)
    if (log.childElementCount > kept) log.firstElementChild!.remove()
  }
  /** Shows the wait and what went wrong. Several requests may be on their way. */
  async function request<T>(path: string, body: BodyInit, done: (result: T) => string) {
    waiting++
    status.textContent = '返答を待っています…'
    let text: string
    try {
      text = done(await (await ask(path, body)).json())
    } catch (error) {
      text = error instanceof Error ? error.message : '送れませんでした。'
    }
    status.textContent = --waiting && !text ? '返答を待っています…' : text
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
      status.textContent = ''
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
    status.textContent = '録音を破棄しました。送っていません。'
  }
  async function microphone() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const context = new AudioContext()
    try {
      await context.audioWorklet.addModule('/capture.js')
      const node = new AudioWorkletNode(context, 'capture', { numberOfOutputs: 0 })
      rate = context.sampleRate
      await new Promise<void>(resolve => {
        node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
          resolve()
          if (!recording || full) return
          recording.chunks.push(data)
          if (recording.chunks.length * data.length < recording.rate * maxSamples / asrRate) return
          full = true
          status.textContent = '20 秒に達したため、録音を止めました。まだ送っていません。「話し終えて送る」か「録音を破棄」を選んでください。'
        }
        context.createMediaStreamSource(stream).connect(node)
      })
    } catch (error) {
      for (const track of stream.getTracks()) track.stop()
      void context.close()
      throw error
    }
    connected = true
    show()
    stream.getAudioTracks()[0]!.onended = () => {
      connected = false
      if (recording && !full) {
        take()
        status.textContent = 'マイクの接続が切れたため、途中の録音は破棄しました。送っていません。'
      }
      show()
      void context.close()
      ended()
    }
  }
  return { microphone }
}
