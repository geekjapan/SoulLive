import type { Playing, Voice } from './receiver.js'
import { settleMs, type Ability } from './turn.js'

/** The service learns the start of a voice this long before it, so that the captions and the mouth can start with it. */
export const aheadMs = 150
/** Cutting a wave at once clicks. */
const fadeMs = 5
/**
 * OBS takes the sound of a page up only after it has heard some, and lets go about two seconds after the last. The start
 * of a voice would be lost each time. So a tone that nobody can hear goes before the first voice and stays until the
 * page has to be silent. It takes the same way out as a voice, and nothing begins before it has sounded for settleMs.
 */
export const carrier = { frequency: 20, amplitude: 10 ** (-66 / 20) }
/** The audio thread makes its sound in blocks of this many samples. */
const block = 128
/** A page that closes waits this long for its audio thread. */
const finishMs = 1000
/** Taken for the latency of a device that nobody tells about. Wireless ones need up to about 300 ms. */
const unknownMs = 500
/** Only an isolated page may share memory with its audio thread. Without it the page has to pause to hear from there. */
const shares = globalThis.crossOriginIsolated === true
const memory = (length: number) => new Int32Array(shares ? new SharedArrayBuffer(length * 4) : new ArrayBuffer(length * 4))
const positive = (value: number | undefined) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/** state is shared with gate.js. */
interface Sounding { source: AudioScheduledSourceNode, gain: GainNode, gate: AudioWorkletNode, state: Int32Array, stopped: boolean }

/**
 * The page's only way to the speakers. It is silent without a lease, and the audio thread itself ends each one. Only that
 * thread knows when it became silent, so nothing else is taken for silence: not the end of a script nor any wait.
 */
export class PageVoice implements Voice<AudioBuffer> {
  #context = new AudioContext()
  #gates = this.#context.audioWorklet.addModule('/obs/gate.js')
  #loaded = false
  #clock = memory(1)
  /** Everything that may still be heard: also what was stopped, until its last sound has left the device. */
  #playing = new Set<Sounding>()
  #carrier: Sounding | undefined
  /** When the carrier has sounded long enough, on the audio clock. */
  #settledAt = 0
  /** Until when the page may sound, on its own clock. */
  #untilMs = 0
  #lapse: NodeJS.Timeout | undefined

  constructor() {
    this.#gates.then(() => {
      new AudioWorkletNode(this.#context, 'clock', { processorOptions: this.#clock }).connect(this.#context.destination)
      this.#loaded = true
    }).catch(error => console.error('音声の出口を用意できません。', error))
    this.#context.onstatechange = () => {
      // What a stopped device still holds is no longer wanted when it returns.
      if (this.#context.state !== 'running') for (const one of this.#playing) this.#cut(one)
    }
  }

  get ability(): Ability {
    return this.#loaded && this.#context.state === 'running' ? 'ready' : 'blocked'
  }
  get #drainMs() {
    return positive(this.#context.outputLatency) ? this.#latencyMs * 2 + 20 : unknownMs
  }
  get #gatesClosed() {
    for (const one of this.#playing) if (!Atomics.load(one.state, 1)) return false
    return true
  }
  /** False only when nothing is heard any more and nothing will be without a new lease. */
  get sounding() {
    // Counted in what the device took since, because then all that came before has left it. The latency is an estimate, so
    // it counts twice.
    const blocks = Math.ceil(this.#drainMs / 1000 * this.#context.sampleRate / block)
    const now = shares ? Atomics.load(this.#clock, 0) : this.#context.currentTime * this.#context.sampleRate / block
    for (const one of this.#playing) {
      const silentAt = Atomics.load(one.state, 1)
      if (!silentAt || now < silentAt + blocks) continue
      one.source.stop()
      one.gate.disconnect()
      this.#playing.delete(one)
    }
    return !!this.#untilMs || this.#playing.size > 0
  }
  /** The page may not sound any more, but it is not silent yet. */
  get ending() { return !this.#untilMs && this.sounding }

  /** Some browsers do not tell how late the device is. */
  get #latencyMs() {
    return (positive(this.#context.outputLatency) || positive(this.#context.baseLatency)) * 1000
  }

  /** Replaces the permission. One that has run out does not go on: what it played stays cut. */
  hold(untilMs = 0) {
    clearTimeout(this.#lapse)
    const now = performance.now()
    const lapsed = now >= this.#untilMs
    this.#untilMs = now < untilMs ? untilMs : 0
    if (!this.#untilMs || lapsed) this.quiet()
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
    if (!this.#carrier || this.#carrier.stopped || Atomics.load(this.#carrier.state, 1)) {
      this.#carrier = this.#open(new OscillatorNode(context, { frequency: carrier.frequency }), context.currentTime, carrier.amplitude)
      this.#settledAt = context.currentTime + settleMs / 1000
    }
    if (context.currentTime < this.#settledAt) return
    const latencyMs = this.#latencyMs
    const atMs = Math.max(now + latencyMs + aheadMs, earliestMs)
    const one = this.#open(new AudioBufferSourceNode(context, { buffer: sound }), context.currentTime + (atMs - now - latencyMs) / 1000)
    return { atMs, stop: () => this.#stop(one) }
  }

  #open(source: AudioScheduledSourceNode, at: number, amplitude = 1): Sounding {
    const context = this.#context
    const gain = new GainNode(context, { gain: amplitude })
    const state = memory(2)
    const gate = new AudioWorkletNode(context, 'gate', { processorOptions: { state, until: this.#until() } })
    source.connect(gain).connect(gate).connect(context.destination)
    source.start(at)
    const one = { source, gain, gate, state, stopped: false }
    this.#playing.add(one)
    gate.port.onmessage = ({ data }: MessageEvent<number>) => { Atomics.store(state, 1, data) }
    source.onended = () => this.#cut(one)
    return one
  }

  /** Ends all sound. The carrier returns with the next voice. */
  quiet() {
    for (const one of this.#playing) this.#stop(one)
  }

  /** Fades it out. The gate behind it closes when that has ended. */
  #stop(one: Sounding) {
    if (one.stopped) return
    one.stopped = true
    const { source, gain: { gain } } = one
    const now = this.#context.currentTime
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(gain.value, now).linearRampToValueAtTime(0, now + fadeMs / 1000)
    source.stop(now + fadeMs / 1000)
  }

  /** Closes its gate at the next block, also while this script goes on. */
  #cut(one: Sounding) {
    one.stopped = true
    Atomics.store(one.state, 0, 1)
    one.gate.port.postMessage(null)
  }

  /**
   * Ends all sound of a page that is about to close and returns whether it is silent. The page stands still meanwhile,
   * because nothing of it may run later. Without an answer from the audio thread nobody knows, and it says so.
   * When onClosed is given, it is called once as soon as the audio thread itself has closed every gate, with the drain
   * time still needed for audio already in the device.
   */
  finish(onClosed?: (waitMs: number) => void) {
    this.hold()
    for (const one of this.#playing) this.#cut(one)
    let told = false
    for (const until = performance.now() + (shares ? finishMs : 0); this.sounding;) {
      if (!told && onClosed && shares && this.#gatesClosed) {
        told = true
        onClosed(Math.ceil(this.#drainMs))
      }
      if (performance.now() >= until) return false
    }
    return true
  }
}
