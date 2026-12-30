// Shared by the browser checks of the output: test tones, what a page really did, and a recording of every output.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

export const wall = () => performance.timeOrigin + performance.now()

/** A mono WAV of one frequency. It starts at its peak, so the first sample marks the start. */
export function tone(ms, frequency = 440, rate = 48000) {
  const count = Math.round(ms * rate / 1000)
  const wav = Buffer.alloc(44 + count * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + count * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(count * 2, 40)
  const step = 2 * Math.PI * frequency / rate
  for (let i = 0; i < count; i++) wav.writeInt16LE(Math.round(9000 * Math.cos(step * i)), 44 + i * 2)
  return wav
}

/**
 * Runs in a page before anything else and notes, in wall time, what it sounded, captioned and drew. What it listens
 * with comes from /tap.js, which only the test answers.
 */
export function observe() {
  const wall = () => performance.timeOrigin + performance.now()
  const probe = window.probe = { sounds: [], traces: [], begins: {}, captions: [], mouths: [], snapshots: 0, lost: 0, state: () => 'none' }
  window.addEventListener('snapshot', () => { probe.snapshots++ })
  // The control page also learns which output has the voice.
  window.addEventListener('outputs', ({ detail }) => { probe.voice = detail.voice })
  window.addEventListener('disconnect', () => { probe.lost++ })
  window.addEventListener('client', ({ detail }) => { probe.client = detail.id })
  window.addEventListener('begin', ({ detail }) => { probe.begins[detail.utteranceId] = wall() })
  const Context = AudioContext
  window.AudioContext = class extends Context {
    constructor() {
      super()
      probe.state = () => this.state
      const latency = () => Reflect.get(Context.prototype, 'outputLatency', this)
      // Set blind to be a browser that does not tell how late its device is, or latency to simulate a high-latency device.
      Object.defineProperty(this, 'outputLatency', { get: () => probe.blind ? undefined : probe.latency ?? latency() })
      const connect = AudioNode.prototype.connect
      let node
      AudioNode.prototype.connect = function (...args) {
        if (args[0] instanceof AudioDestinationNode && node) connect.call(this, node)
        return connect.apply(this, args)
      }
      void this.audioWorklet.addModule('/tap.js').then(() => {
        node = new AudioWorkletNode(this, 'tap')
        // Holds up everything on the audio thread, as a busy computer does.
        probe.stall = ms => node.port.postMessage(ms)
        node.port.onmessage = ({ data: [first, last, voice] }) => {
          const base = wall() + (latency() - this.currentTime) * 1000
          for (const list of voice ? [probe.sounds, probe.traces] : [probe.traces]) list.push([base + first * 1000, base + last * 1000])
        }
        probe.tapped = true
      })
    }
  }
  let caption = '', mouth
  requestAnimationFrame(function frame() {
    const line = document.querySelector('.caption')
    const text = line?.checkVisibility() ? line.textContent : ''
    if (text !== caption) probe.captions.push([wall(), caption = text])
    const value = Number(document.querySelector('canvas')?.dataset.mouth)
    if (value !== mouth && !Number.isNaN(value)) probe.mouths.push([wall(), mouth = value])
    requestAnimationFrame(frame)
  })
}
/** Listens to what reaches the destination: where each block begins and ends to sound, and whether that is a voice. */
const tap = `registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.port.onmessage = ({ data }) => { for (const until = Date.now() + data; Date.now() < until;); }
  }
  process([[samples = []]]) {
    // A voice is far louder than the carrier. See voice.ts.
    const voice = samples.some(x => Math.abs(x) > 2e-3), sounds = x => Math.abs(x) > (voice ? 2e-3 : 5e-5)
    const first = samples.findIndex(sounds)
    if (first >= 0) this.port.postMessage([currentTime + first / sampleRate, currentTime + (samples.findLastIndex(sounds) + 1) / sampleRate, voice])
    return true
  }
})`
/** Prepares a context, so that its pages carry the probe. */
export async function watch(context) {
  await context.addInitScript(observe)
  await context.route('**/tap.js', route => route.fulfill({ contentType: 'text/javascript', body: tap }))
}

/** Speaks tones through the product: each has a frequency of its own, and its audio is served only while it is live. */
export function speaker(live) {
  const said = []
  let startedAt, epoch
  /** Goes on with another service, whose clock and epoch start again. */
  function use(next) {
    live = next
    startedAt = wall() - live.now()
    epoch = 0
    live.serveAudio(audioId => {
      const one = said.find(({ utteranceId }) => utteranceId === audioId)
      return one?.live ? tone(one.ms, one.frequency) : undefined
    })
  }
  use(live)
  /** track is the only channel that may carry it, or null for none. */
  async function say(name, track, ms = 400) {
    const utteranceId = 'u' + said.length
    const one = { name, track, ms, utteranceId, frequency: 400 + 130 * said.length, live: true }
    said.push(one)
    const utterance = { sessionId: live.sessionId, epoch, utteranceId, audioId: utteranceId }
    live.reserve(utterance)
    // The same way as the product: the output that has the voice says when it begins.
    const atMs = await live.begin(utterance) ?? live.now()
    await sleep(atMs - live.now())
    one.at = startedAt + atMs
    if (!live.publishSpeech(live.sessionId, { kind: 'start', utteranceId, epoch, atMs, caption: name, audioId: utteranceId })) {
      throw Error('発話を発行できません。')
    }
    one.finish = async () => {
      await sleep(Math.max(0, one.at + ms - wall()))
      live.publishSpeech(live.sessionId, { kind: 'end', utteranceId, epoch, atMs: live.now() })
      one.live = false
      await sleep(250)
    }
    return one
  }
  return {
    said, say, use,
    speak: async (name, track, ms) => (await say(name, track, ms)).finish(),
    /** Returns when it was published. */
    cancel() {
      for (const one of said) one.live = false
      const at = wall()
      live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch: ++epoch, atMs: live.now() })
      return at
    }
  }
}

const rate = 48000
/**
 * Records every output on a track of its own and on one clock: `source` is a PulseAudio source with a channel for each.
 * stop returns what each track holds, as runs of one frequency.
 */
export async function record(source, channels, file) {
  const ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'pulse', '-channels', String(channels),
    '-sample_rate', String(rate), '-fragment_size', '4800', '-i', source, '-c:a', 'pcm_s16le', file], { stdio: ['pipe', 'inherit', 'inherit'] })
  return async function stop() {
    ffmpeg.stdin.write('q')
    const [code] = await once(ffmpeg, 'exit')
    if (code) throw Error('録音できません。')
  }
}

/**
 * The runs of sound in one channel of a 16-bit WAV, in ms from its start. What stays below level for pauseMs ends a run.
 * With these values only a voice counts. Those of `traces` also find the carrier that a page sends besides. See voice.ts.
 */
export const traces = { level: 3, pauseMs: 20 }
export function runs(wav, channel, channels, frequencies, { level, pauseMs } = { level: 64, pauseMs: 5 }) {
  const at = wav.indexOf('data') + 8
  const count = Math.floor((wav.length - at) / 2 / channels)
  const sample = i => wav.readInt16LE(at + (i * channels + channel) * 2)
  const found = []
  let first = -1, last = -1
  const close = () => { if (first >= 0) found.push([first, last]) }
  for (let i = 0; i < count; i++) {
    if (Math.abs(sample(i)) < level) continue
    if (first < 0 || i - last > rate * pauseMs / 1000) {
      close()
      first = i
    }
    last = i
  }
  close()
  return found.map(([from, to]) => {
    // The strongest of the known tones, over at most the first 100 ms.
    const n = Math.min(to - from + 1, rate / 10)
    const power = frequencies.map(frequency => {
      let re = 0, im = 0
      for (let i = 0; i < n; i++) {
        const angle = 2 * Math.PI * frequency * i / rate, x = sample(from + i)
        re += x * Math.cos(angle)
        im += x * Math.sin(angle)
      }
      return re * re + im * im
    })
    const best = power.indexOf(Math.max(...power))
    let peak = 0
    for (let i = from; i <= to; i++) peak = Math.max(peak, Math.abs(sample(i)))
    return { from: from * 1000 / rate, to: (to + 1) * 1000 / rate, tone: best, peak }
  })
}

/** The highest sample of one channel outside those runs. Around each of them 10 ms do not count. */
export function loudestBetween(wav, channel, channels, found) {
  const at = wav.indexOf('data') + 8
  const count = Math.floor((wav.length - at) / 2 / channels), around = rate / 100
  let peak = 0, i = 0
  for (const { from, to } of [...found, { from: Infinity }]) {
    for (; i < Math.min(count, from * rate / 1000 - around); i++) peak = Math.max(peak, Math.abs(wav.readInt16LE(at + (i * channels + channel) * 2)))
    i = Math.max(i, Math.round(to * rate / 1000 + around))
  }
  return peak
}
