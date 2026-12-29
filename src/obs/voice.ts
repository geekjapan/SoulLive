import type { Playing, Voice } from './receiver.js'
import { leaseMs, type Ability } from './turn.js'

/** The service learns the start of a voice this long before it, so that the captions and the mouth can start with it. */
export const aheadMs = 150
/** Cutting a wave at once clicks. */
const fadeMs = 5

interface Sounding { source: AudioBufferSourceNode, gain: GainNode, gate: AudioWorkletNode }

/** The page's only way to the speakers. It is silent without a lease, and the audio thread itself ends each one. */
export class PageVoice implements Voice<AudioBuffer> {
  #context = new AudioContext()
  #gates = this.#context.audioWorklet.addModule('/obs/gate.js').then(() => true)
  #loaded = false
  /** The one that is heard, and the next one when it is already due. */
  #playing = new Set<Sounding>()
  /** Until when the page may sound, on its own clock. */
  #untilMs = 0
  #lapse: NodeJS.Timeout | undefined
  /** When the last sound has left the device, on the audio clock, which stands still when the process does. */
  #quietAt = 0

  constructor() {
    this.#gates.then(() => { this.#loaded = true }, error => console.error('音声の出口を用意できません。', error))
    this.#context.onstatechange = () => {
      // Whatever a stopped device still holds must not be heard when it returns.
      if (this.#context.state !== 'running') for (const { gate } of this.#playing) gate.disconnect()
    }
  }

  get ability(): Ability {
    return this.#loaded && this.#context.state === 'running' ? 'ready' : 'blocked'
  }
  /** 0 when nothing is heard any more and nothing will be without a new lease. Otherwise how long to wait. */
  get soundingMs() {
    return this.#untilMs || this.#playing.size ? Infinity : Math.max(0, (this.#quietAt - this.#context.currentTime) * 1000)
  }

  /** Some browsers do not tell how late the device is. */
  get #latencyMs() {
    return (this.#context.outputLatency || this.#context.baseLatency || 0) * 1000
  }

  /** Replaces the permission. One that has run out does not go on: what it played stays cut. */
  hold(untilMs = 0) {
    clearTimeout(this.#lapse)
    const now = performance.now()
    const lapsed = now >= this.#untilMs
    this.#untilMs = now < untilMs ? untilMs : 0
    if (!this.#untilMs || lapsed) for (const one of this.#playing) this.#stop(one)
    if (!this.#untilMs) return
    for (const { gate } of this.#playing) gate.port.postMessage(this.#until())
    this.#lapse = setTimeout(() => this.hold(), this.#untilMs - now)
  }

  // Sound that leaves the audio thread now is heard after the latency.
  #until() {
    const leftMs = this.#untilMs - performance.now() - this.#latencyMs
    return { audio: this.#context.currentTime + leftMs / 1000, wall: Date.now() + leftMs }
  }

  /** Call when the page was clicked. Browsers let some pages sound only after that. */
  wake() {
    this.#context.resume().catch(() => {})
  }

  decode(data: ArrayBuffer) {
    return this.#context.decodeAudioData(data)
  }

  play(sound: AudioBuffer, earliestMs: number): Playing | undefined {
    const context = this.#context
    if (this.ability === 'blocked') {
      this.wake()
      return
    }
    const now = performance.now()
    if (now >= this.#untilMs) return
    const latencyMs = this.#latencyMs
    const atMs = Math.max(now + latencyMs + aheadMs, earliestMs)
    const source = new AudioBufferSourceNode(context, { buffer: sound })
    const gain = new GainNode(context)
    const gate = new AudioWorkletNode(context, 'gate', { processorOptions: this.#until() })
    source.connect(gain).connect(gate).connect(context.destination)
    source.start(context.currentTime + (atMs - now - latencyMs) / 1000)
    const one = { source, gain, gate }
    this.#playing.add(one)
    source.onended = () => {
      gate.port.postMessage(null)
      gate.disconnect()
      this.#quiet(one)
    }
    return { atMs, stop: () => this.#stop(one) }
  }

  #stop(one: Sounding) {
    if (!this.#playing.has(one)) return
    const { source, gain: { gain } } = one
    this.#quiet(one)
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
    for (const { gate } of this.#playing) gate.port.postMessage(null)
    this.hold()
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

  /** This one does not play from now on. What the device still holds runs out first. The latency is an estimate, so it counts twice. */
  #quiet(one: Sounding) {
    if (!this.#playing.delete(one)) return
    this.#quietAt = this.#context.currentTime + (fadeMs + this.#latencyMs * 2 + 20) / 1000
  }
}
