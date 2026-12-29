import type { Played, Refusal, Voice } from './receiver.js'

/**
 * The voice may run this far behind the mouth and the caption. Beyond it the start is skipped.
 * Viewers notice late sound from about 125 ms (ITU-R BT.1359).
 */
export const slackMs = 120
/** Cutting a wave at once clicks. */
const fadeMs = 5

/** The page's only way to the speakers. Pages of one browser take turns, so two sources never sound together. */
export class PageVoice implements Voice<AudioBuffer> {
  #context = new AudioContext()
  #playing: { source: AudioBufferSourceNode, gain: GainNode } | undefined
  #turn: AbortController | undefined
  #held = false

  constructor() {
    this.#context.onstatechange = () => {
      // Whatever a stopped device still holds must not be heard when it returns.
      if (this.#context.state !== 'running') this.#playing?.gain.disconnect()
    }
  }

  /** Waits for the voice while another page has it. */
  claim() {
    if (this.#turn) return
    const { signal } = this.#turn = new AbortController()
    navigator.locks.request('soullive-voice', { signal }, () => {
      this.#held = true
      return new Promise(release => signal.addEventListener('abort', release))
    }).catch(() => {})
  }

  release() {
    this.stop()
    this.#held = false
    this.#turn?.abort()
    this.#turn = undefined
  }

  decode(data: ArrayBuffer) {
    return this.#context.decodeAudioData(data)
  }

  play(sound: AudioBuffer, atMs: number): Played | Refusal {
    this.stop()
    const context = this.#context
    if (!this.#held) return 'elsewhere'
    if (context.state !== 'running') {
      // Nothing is queued: a page that may sound later begins with the next utterance.
      context.resume().catch(() => {})
      return 'blocked'
    }
    // getOutputTimestamp would be shorter, but Firefox leaves the output latency out of it.
    const due = context.currentTime + (atMs - performance.now()) / 1000 - context.outputLatency
    const start = Math.max(due, context.currentTime)
    const lateMs = (start - due) * 1000
    const skippedMs = Math.max(0, lateMs - slackMs)
    if (skippedMs >= sound.duration * 1000) return 'late'
    const source = new AudioBufferSourceNode(context, { buffer: sound })
    const gain = new GainNode(context)
    if (skippedMs) gain.gain.setValueAtTime(0, start).linearRampToValueAtTime(1, start + fadeMs / 1000)
    source.connect(gain).connect(context.destination)
    source.start(start, skippedMs / 1000)
    this.#playing = { source, gain }
    source.onended = () => gain.disconnect()
    return { lagMs: lateMs - skippedMs, skippedMs }
  }

  stop() {
    if (!this.#playing) return
    const { source, gain: { gain } } = this.#playing
    this.#playing = undefined
    const now = this.#context.currentTime
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(gain.value, now).linearRampToValueAtTime(0, now + fadeMs / 1000)
    source.stop(now + fadeMs / 1000)
  }
}
