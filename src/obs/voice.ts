import type { Played, Refusal, Voice } from './receiver.js'
import { leaseMs, type Ability } from './turn.js'

/**
 * The voice may run this far behind the mouth and the caption. Beyond it the start is skipped.
 * Viewers notice late sound from about 125 ms (ITU-R BT.1359).
 */
export const slackMs = 120
/** Cutting a wave at once clicks. */
const fadeMs = 5

/** Permission to sound: for utterances from sinceMs on, on the session's clock, and until untilMs, on the page's. */
export interface Lease { sinceMs: number, untilMs: number }

/** The page's only way to the speakers. It is silent without a lease, and the audio thread itself ends each one. */
export class PageVoice implements Voice<AudioBuffer> {
  #context = new AudioContext()
  #gates = this.#context.audioWorklet.addModule('/obs/gate.js').then(() => true)
  #loaded = false
  #playing: { source: AudioBufferSourceNode, gain: GainNode, gate: AudioWorkletNode } | undefined
  #lease: Lease | undefined
  #lapse: NodeJS.Timeout | undefined
  /** When the last sound has left the device, on the audio clock, which stands still when the process does. */
  #quietAt = 0

  constructor() {
    this.#gates.then(() => { this.#loaded = true }, error => console.error('音声の出口を用意できません。', error))
    this.#context.onstatechange = () => {
      // Whatever a stopped device still holds must not be heard when it returns.
      if (this.#context.state !== 'running') this.#playing?.gate.disconnect()
    }
  }

  get ability(): Ability {
    return this.#loaded && this.#context.state === 'running' ? 'ready' : 'blocked'
  }
  /** 0 when nothing is heard any more and nothing will be without a new lease. Otherwise how long to wait. */
  get soundingMs() {
    return this.#lease || this.#playing ? Infinity : Math.max(0, (this.#quietAt - this.#context.currentTime) * 1000)
  }

  /** Replaces the lease. One that has run out does not go on: what it played stays cut. */
  hold(lease: Lease | undefined) {
    clearTimeout(this.#lapse)
    const now = performance.now()
    const lapsed = this.#lease && now >= this.#lease.untilMs
    this.#lease = lease && now < lease.untilMs ? lease : undefined
    if (!this.#lease || lapsed) this.stop()
    if (!this.#lease) return
    this.#playing?.gate.port.postMessage(this.#until())
    this.#lapse = setTimeout(() => this.hold(undefined), this.#lease.untilMs - now)
  }

  // Sound that leaves the audio thread now is heard after the output latency.
  #until() {
    const leftMs = this.#lease!.untilMs - performance.now() - this.#context.outputLatency * 1000
    return { audio: this.#context.currentTime + leftMs / 1000, wall: Date.now() + leftMs }
  }

  /** Call when the page was clicked. Browsers let some pages sound only after that. */
  wake() {
    this.#context.resume().catch(() => {})
  }

  decode(data: ArrayBuffer) {
    return this.#context.decodeAudioData(data)
  }

  play(sound: AudioBuffer, atMs: number, startedAtMs: number): Played | Refusal {
    this.stop()
    const context = this.#context
    if (this.ability === 'blocked') {
      // Nothing is queued: a page that may sound later begins with the next utterance.
      this.wake()
      return 'blocked'
    }
    if (!this.#lease || performance.now() >= this.#lease.untilMs || startedAtMs < this.#lease.sinceMs) return 'elsewhere'
    // getOutputTimestamp would be shorter, but Firefox leaves the output latency out of it.
    const due = context.currentTime + (atMs - performance.now()) / 1000 - context.outputLatency
    const start = Math.max(due, context.currentTime)
    const lateMs = (start - due) * 1000
    const skippedMs = Math.max(0, lateMs - slackMs)
    if (skippedMs >= sound.duration * 1000) return 'late'
    const source = new AudioBufferSourceNode(context, { buffer: sound })
    const gain = new GainNode(context)
    const gate = new AudioWorkletNode(context, 'gate', { processorOptions: this.#until() })
    if (skippedMs) gain.gain.setValueAtTime(0, start).linearRampToValueAtTime(1, start + fadeMs / 1000)
    source.connect(gain).connect(gate).connect(context.destination)
    source.start(start, skippedMs / 1000)
    this.#playing = { source, gain, gate }
    source.onended = () => {
      gate.port.postMessage(null)
      gate.disconnect()
      if (this.#playing?.source === source) this.#quiet()
    }
    return { lagMs: lateMs - skippedMs, skippedMs }
  }

  stop() {
    if (!this.#playing) return
    const { source, gain: { gain } } = this.#playing
    this.#quiet()
    const now = this.#context.currentTime
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(gain.value, now).linearRampToValueAtTime(0, now + fadeMs / 1000)
    source.stop(now + fadeMs / 1000)
  }

  /**
   * Ends all sound of a page that is about to close and returns whether it is silent. The page stands still meanwhile,
   * because nothing of it runs later. A pause of the whole browser does not count, since the device pauses as well.
   */
  finish() {
    // The other way to stop only reaches the audio thread when this script has ended.
    this.#playing?.gate.port.postMessage(null)
    this.hold(undefined)
    let left = this.soundingMs, last = performance.now()
    if (left > leaseMs) return false
    while (left > 0) {
      const now = performance.now()
      left -= Math.min(now - last, 5)
      last = now
    }
    // The audio clock only shows this once the page goes on.
    this.#quietAt = 0
    return true
  }

  /** Nothing plays from now on. What the device still holds runs out first. The latency is an estimate, so it counts twice. */
  #quiet() {
    this.#playing = undefined
    this.#quietAt = this.#context.currentTime + fadeMs / 1000 + this.#context.outputLatency * 2 + 0.02
  }
}
