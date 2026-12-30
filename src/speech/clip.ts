import type { Axis } from '../contract.js'

/** One utterance as mono 16-bit PCM. */
export interface Clip {
  samples: Int16Array
  sampleRate: number
  /** The text of each stretch of `samples`, in order, where the synthesizer knows it. */
  pieces?: { text: string, samples: number }[]
}
export interface Caption { atMs: number, text: string }
/** A clip with its mouth and captions. Every time counts from its first sample. */
export interface Track {
  samples: Int16Array
  sampleRate: number
  durationMs: number
  /** How far the mouth is open, 0 to 1, every `hopMs`. It is 0 at both ends. */
  mouth: number[]
  captions: Caption[]
}

export const hopMs = 10
/** Quieter than this is silence. */
const voiceDb = -50
/** The mouth is closed this far below the loud parts of the clip. */
const rangeDb = 30
/** Kept before the first voiced hop, so that a soft consonant is not cut. */
const leadInMs = 30

/** Clamps mono float samples (-1..1) to signed 16-bit PCM without Int16 wrap-around. */
export function toPcm16(audio: ArrayLike<number>): Int16Array {
  const out = new Int16Array(audio.length)
  for (let i = 0; i < audio.length; i++) {
    const sample = audio[i]!
    out[i] = Number.isNaN(sample) ? 0 : Math.max(-32768, Math.min(32767, Math.round(sample * 32767)))
  }
  return out
}

/** RMS in dBFS of the 20 ms around every hop. */
export function levels({ samples, sampleRate }: Pick<Clip, 'samples' | 'sampleRate'>) {
  const hop = sampleRate * hopMs / 1000
  return Array.from({ length: Math.ceil(samples.length / hop) + 1 }, (_, i) => {
    const part = samples.subarray(Math.max(0, Math.round((i - 1) * hop)), Math.round((i + 1) * hop))
    let sum = 0
    for (const sample of part) sum += sample * sample
    return 10 * Math.log10(sum / Math.max(1, part.length) / 32768 ** 2 + 1e-12)
  })
}

/**
 * Times the mouth and the captions from the PCM itself. The silence before the voice is cut, so that the voice, the
 * mouth and the caption all begin with the clip.
 */
export function track(text: string, { samples, sampleRate, pieces = [] }: Clip): Track {
  if (!(sampleRate >= 8000 && sampleRate <= 192000)) throw new RangeError('sampleRate')
  const hop = sampleRate * hopMs / 1000
  const first = levels({ samples, sampleRate }).findIndex(level => level >= voiceDb)
  if (first < 0) throw new Error('no voice')
  const cut = Math.max(0, Math.round((first - leadInMs / hopMs) * hop))
  const voice = samples.slice(cut)
  const level = levels({ samples: voice, sampleRate })
  return {
    samples: voice,
    sampleRate,
    durationMs: voice.length / sampleRate * 1000,
    mouth: openness(level),
    captions: captions(text, pieces, sample => {
      const from = Math.max(0, Math.floor((sample - cut) / hop))
      const voiced = level.findIndex((value, i) => i >= from && value >= voiceDb)
      return (voiced < 0 ? from : voiced) * hopMs
    })
  }
}

function openness(level: number[]) {
  const voiced = level.filter(value => value >= voiceDb).sort((a, b) => a - b)
  const loud = voiced[Math.floor(voiced.length * 0.9)]!
  const open = level.map(value => value < voiceDb ? 0 : Math.max(0, Math.min(1, 1 + (value - loud) / rangeDb)))
  // Symmetric, so that smoothing does not delay the mouth.
  const smooth = open.map((value, i) => ((open[i - 1] ?? 0) + 2 * value + (open[i + 1] ?? 0)) / 4)
  smooth[0] = smooth[smooth.length - 1] = 0
  return smooth
}

/** One caption for each piece found in `text`, which is shown as it was written. Otherwise all of `text` at once. */
function captions(text: string, pieces: { text: string, samples: number }[], voiceAt: (sample: number) => number): Caption[] {
  const starts: { index: number, sample: number }[] = []
  let index = 0
  let sample = 0
  for (const piece of pieces) {
    let words = piece.text.trim()
    // The synthesizer ends an unfinished text with a full stop of its own.
    if (text.indexOf(words, index) < 0) words = words.replace(/。$/, '')
    const at = text.indexOf(words, index)
    if (!words || at < 0) return [{ atMs: 0, text }]
    starts.push({ index: at, sample })
    index = at + words.length
    sample += piece.samples
  }
  if (starts.length < 2) return [{ atMs: 0, text }]
  return starts.map(({ index, sample }, i) => ({
    atMs: i ? voiceAt(sample) : 0,
    text: text.slice(i ? index : 0, starts[i + 1]?.index).trim()
  }))
}

/** The mouth and the caption `ms` after the first sample. */
export function at({ mouth, captions }: Track, ms: number) {
  const i = Math.max(0, ms / hopMs)
  const before = mouth[Math.floor(i)] ?? 0
  const after = mouth[Math.floor(i) + 1] ?? 0
  return {
    mouth: before + (after - before) * (i % 1),
    caption: captions.filter(caption => caption.atMs <= ms).at(-1)?.text ?? ''
  }
}

/** The model's own value for a mouth that is `open` from 0 to 1. */
export function onAxis({ min, max }: Pick<Axis, 'min' | 'max'>, open: number) {
  return min + (max - min) * open
}

export function wav({ samples, sampleRate }: Pick<Clip, 'samples' | 'sampleRate'>) {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const name = (offset: number, text: string) => bytes.set(new TextEncoder().encode(text), offset)
  name(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  name(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  name(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, sample, true))
  return bytes
}
