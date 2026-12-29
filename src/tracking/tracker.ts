import { parts, type Axis, type Part, type Values } from '../contract.js'

/** Raw tracker values at the low, neutral and high poses. */
export interface Calibration {
  min: number
  rest: number
  max: number
}
export interface Binding {
  axis: Axis
  channel: string
  calibration: Calibration
  /** The value at the neutral pose, where it is not the model's rest value. */
  neutral?: number
  /** Reverse displacement around neutral. */
  inverted?: boolean
}
export type Bindings = Partial<Record<Part, Binding>>
export type Channels = Readonly<Partial<Record<string, number>>>

export interface Timing {
  /** A part is lost this many milliseconds after its last valid sample was taken. Finding a face can take 200 of them. */
  timeoutMs: number
  returnMs: number
  acquireMs: number
}
export interface Frame {
  /** Capture time on the clock of `update`. */
  atMs: number
  channels: Channels
}

interface Track {
  sampleAtMs: number
  target: number
  acquireAtMs: number
  acquireFrom: number
}

function validRange({ min, rest, max }: Calibration) {
  return [min, rest, max].every(Number.isFinite) && min < max && min <= rest && rest <= max
}
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const lerp = (from: number, to: number, share: number) => share === 1 ? to : from + (to - from) * share

/** The two sides of neutral have scales of their own, in the tracker as in the model. */
function onAxis(raw: number, { axis, neutral = axis.rest, calibration: { min, rest, max }, inverted }: Binding) {
  const sample = clamp(raw, min, max)
  if (sample === rest) return neutral
  const share = sample < rest ? (sample - rest) / (rest - min) : (sample - rest) / (max - rest)
  const offset = inverted ? -share : share
  return lerp(neutral, offset < 0 ? axis.min : axis.max, Math.abs(offset))
}

/**
 * Turns the samples of one face into values on the model's axes. Each part is found and lost for itself: it moves to a new
 * face within acquireMs, and after a loss it holds and then goes back to what it would show without tracking.
 */
export function createTracker({ timeoutMs = 500, returnMs = 250, acquireMs = 120 }: Partial<Timing> = {}) {
  let bindings: Bindings = {}
  let tracks: Partial<Record<Part, Track>> = {}
  let lastMs = 0
  let lastFrameMs = -1

  function valueOf(track: Track, atMs: number, fallback: number) {
    const sinceLoss = atMs - track.sampleAtMs - timeoutMs
    if (sinceLoss >= returnMs) return undefined
    const elapsed = atMs - track.acquireAtMs - Math.max(0, sinceLoss)
    const last = lerp(track.acquireFrom, track.target, acquireMs === 0 ? 1 : clamp(elapsed / acquireMs, 0, 1))
    return sinceLoss <= 0 ? last : lerp(last, fallback, sinceLoss / returnMs)
  }

  return {
    /** Another model or neutral pose. What was tracked before does not carry over. */
    bind(next: Bindings) {
      for (const [part, { axis, calibration }] of Object.entries(next)) {
        if (!validRange(axis) || !validRange(calibration)) throw RangeError('Invalid tracking range: ' + part)
      }
      bindings = structuredClone(next)
      tracks = {}
    },
    /**
     * Call at every tick, also without a frame, because time alone ends a track. fallback is what the parts show without
     * tracking, and the model's rest value where it says nothing. Returns only the parts that are tracked.
     */
    update(atMs: number, frame?: Frame, fallback: Values = {}): Values {
      if (!Number.isFinite(atMs) || atMs < lastMs) throw RangeError('Time goes back')
      lastMs = atMs
      const fresh = frame && frame.atMs > lastFrameMs && frame.atMs <= atMs && atMs - frame.atMs < timeoutMs ? frame : undefined
      if (fresh) lastFrameMs = fresh.atMs
      const values: Values = {}
      for (const part of parts) {
        const binding = bindings[part]
        if (!binding) continue
        const back = fallback[part] ?? binding.axis.rest
        const sample = fresh && Object.hasOwn(fresh.channels, binding.channel) ? fresh.channels[binding.channel] : undefined
        let track = tracks[part]
        if (fresh && Number.isFinite(sample)) {
          const target = onAxis(sample!, binding)
          track = tracks[part] = track && atMs - track.sampleAtMs < timeoutMs
            ? { ...track, sampleAtMs: fresh.atMs, target }
            : { sampleAtMs: fresh.atMs, target, acquireAtMs: atMs, acquireFrom: (track && valueOf(track, atMs, back)) ?? back }
        }
        const value = track && valueOf(track, atMs, back)
        if (value !== undefined) values[part] = value
      }
      return values
    }
  }
}
