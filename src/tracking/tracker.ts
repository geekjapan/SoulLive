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
  /** The model value at the neutral pose when it differs from axis.rest. */
  neutral?: number
  /** Scale factor applied around neutral before clamping to the model axis range. */
  sensitivity?: number
  /** Reverse displacement around neutral, or swap endpoints for one-sided channels. */
  inverted?: boolean
  /** One-sided score channels (such as blink and jawOpen) map progress from rest..max across the axis span. */
  unipolar?: boolean
}
export type Bindings = Partial<Record<Part, Binding>>
export type Channels = Readonly<Partial<Record<string, number>>>

export interface Timing {
  /** A part times out this many milliseconds after its last valid sample. */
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
  raw: number
  target: number
  acquireAtMs: number
  acquireFrom: number
}

function validRange({ min, rest, max }: Calibration) {
  return [min, rest, max].every(Number.isFinite) && min < max && min <= rest && rest <= max
}
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const lerp = (from: number, to: number, share: number) => share === 1 ? to : from + (to - from) * share

/** Maps one raw tracking sample to the model axis using neutral calibration, sensitivity, and inversion. */
function onAxis(raw: number, { axis, neutral = axis.rest, calibration: { min, rest, max }, sensitivity = 1, inverted, unipolar }: Binding) {
  const sample = clamp(raw, min, max)
  if (unipolar) {
    const span = max - rest
    const progress = span > 0 ? clamp(Math.max(0, sample - rest) / span * sensitivity, 0, 1) : 0
    const low = axis.min
    const high = neutral > axis.min ? neutral : axis.max
    return inverted ? lerp(high, low, progress) : lerp(low, high, progress)
  }
  if (sample === rest) return neutral
  const share = sample < rest ? (sample - rest) / (rest - min) : (sample - rest) / (max - rest)
  const offset = clamp(share * sensitivity * (inverted ? -1 : 1), -1, 1)
  return lerp(neutral, offset < 0 ? axis.min : axis.max, Math.abs(offset))
}

/**
 * Converts face samples into model axis values per part. Each part acquires smoothly within acquireMs, holds through
 * brief misses up to timeoutMs, and returns naturally over returnMs to whatever fallback would show without tracking.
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
    /** Rebinds to a model or calibration/tuning update. Prior tracks drop on model change and stay on tuning updates. */
    bind(next: Bindings, keepTracks = false) {
      for (const [part, { axis, calibration, sensitivity = 1 }] of Object.entries(next)) {
        if (!validRange(axis) || !validRange(calibration) || !Number.isFinite(sensitivity) || sensitivity < 0) {
          throw RangeError('Invalid tracking binding: ' + part)
        }
      }
      bindings = structuredClone(next)
      if (!keepTracks) {
        tracks = {}
        return
      }
      for (const part of Object.keys(tracks) as Part[]) {
        const binding = bindings[part]
        if (!binding) delete tracks[part]
        else tracks[part]!.target = onAxis(tracks[part]!.raw, binding)
      }
    },
    /** Drops active tracked parts immediately while keeping bindings. */
    clear() {
      tracks = {}
    },
    /**
     * Call at every tick, including ticks without a frame, because elapsed time drives loss recovery.
     * fallback is what each part shows without tracking (or axis.rest when omitted). Returns only tracked parts.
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
            ? { ...track, sampleAtMs: fresh.atMs, raw: sample!, target }
            : { sampleAtMs: fresh.atMs, raw: sample!, target, acquireAtMs: atMs, acquireFrom: (track && valueOf(track, atMs, back)) ?? back }
        }
        const value = track && valueOf(track, atMs, back)
        if (value !== undefined) values[part] = value
      }
      return values
    }
  }
}
