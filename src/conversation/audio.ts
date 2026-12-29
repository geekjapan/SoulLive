export const asrRate = 16000
/** The recognizer reads one utterance of up to 20 s. */
export const maxSamples = 20 * asrRate

/**
 * Mono samples at `sampleRate` as 16 kHz PCM for the recognizer. Floats are -1..1. A Hann-windowed sinc filters out
 * what 16 kHz cannot hold before the rate changes.
 */
export function toPcm16k(samples: Float32Array | Int16Array, sampleRate: number): Int16Array {
  if (!(sampleRate >= 8000 && sampleRate <= 192000)) throw new RangeError('sampleRate')
  const scale = samples instanceof Int16Array ? 1 : 32767
  if (sampleRate === asrRate) return Int16Array.from(samples, sample => clamp(sample * scale))
  const step = sampleRate / asrRate
  const cutoff = Math.min(1, 1 / step)
  const reach = Math.ceil(16 / cutoff)
  const out = new Int16Array(Math.floor(samples.length / step))
  for (let i = 0; i < out.length; i++) {
    const at = i * step
    const first = Math.max(0, Math.ceil(at - reach))
    const last = Math.min(samples.length - 1, Math.floor(at + reach))
    let sum = 0
    for (let k = first; k <= last; k++) {
      const x = at - k
      const window = 0.5 + 0.5 * Math.cos(Math.PI * x / reach)
      const phase = Math.PI * x * cutoff
      sum += samples[k]! * window * cutoff * (phase === 0 ? 1 : Math.sin(phase) / phase)
    }
    out[i] = clamp(sum * scale)
  }
  return out
}

function clamp(value: number) {
  return Math.max(-32768, Math.min(32767, Math.round(value)))
}
