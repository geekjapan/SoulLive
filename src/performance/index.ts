import { resolvePart, type Axis, type Inputs, type Part, type Source } from '../contract.js'

/** Raw tracker values at the low, neutral and high calibration poses. */
export interface TrackingCalibration {
  min: number
  rest: number
  max: number
}

export interface TrackingBinding {
  channel: string
  calibration: TrackingCalibration
  sensitivity?: number
  /** Reverse displacement around neutral. */
  inverted?: boolean
}

export type PerformanceBindings = Partial<Record<Part, { axis: Axis, tracking?: TrackingBinding }>>

export interface TrackingTiming {
  /** A part times out this many milliseconds after its last valid sample. */
  timeoutMs: number
  returnMs: number
  acquireMs: number
}

export interface TrackingFrame {
  /** Capture time on the same session clock as PerformanceTick.atMs. */
  atMs: number
  channels: Readonly<Partial<Record<string, number>>>
}

export interface PerformanceTick {
  /** Current time on the session clock. Submit a tick even when tracking is silent. */
  atMs: number
  frame?: TrackingFrame
  inputs?: Omit<Inputs, 'tracking'>
  /** Model-axis value for the currently active utterance. Clear on end or cancel. */
  speechMouth?: number
}

export type PerformancePose = Partial<Record<Part, {
  uuid: Axis['uuid']
  value: number
  source: Source | 'speech' | null
}>>

interface Track {
  sampleAtMs: number
  target: number
  acquireAtMs: number
  acquireFrom: number
}

const parts = ['mouth', 'leftEye', 'rightEye', 'yaw', 'pitch', 'roll'] as const satisfies readonly Part[]
const otherSources = ['manual', 'ai', 'idle'] as const

function finite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validRange({ min, rest, max }: TrackingCalibration) {
  return finite(min) && finite(rest) && finite(max)
    && min < max && min <= rest && rest <= max && finite(max - min)
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function lerp(from: number, to: number, fraction: number) {
  return fraction === 1 ? to : from + (to - from) * fraction
}

function mapTracking(raw: number, axis: Axis, tracking: TrackingBinding) {
  const { min, rest, max } = tracking.calibration
  const sample = clamp(raw, min, max)
  if (sample === rest) return axis.rest

  const normalized = sample < rest ? (sample - rest) / (rest - min) : (sample - rest) / (max - rest)
  const direction = tracking.inverted ? -1 : 1
  const offset = clamp(normalized * (tracking.sensitivity ?? 1) * direction, -1, 1)
  return lerp(axis.rest, offset < 0 ? axis.min : axis.max, Math.abs(offset))
}

function trackingValue(track: Track, atMs: number, fallback: number, timing: TrackingTiming) {
  const sinceLoss = atMs - track.sampleAtMs - timing.timeoutMs
  if (sinceLoss >= timing.returnMs) return undefined

  const acquireElapsed = atMs - track.acquireAtMs - Math.max(0, sinceLoss)
  const acquireFraction = timing.acquireMs === 0 ? 1 : clamp(acquireElapsed / timing.acquireMs, 0, 1)
  const lastValue = lerp(track.acquireFrom, track.target, acquireFraction)

  if (sinceLoss <= 0) return lastValue
  return lerp(lastValue, fallback, sinceLoss / timing.returnMs)
}

/** Create one instance per model, tracker and session clock. Recreate it when bindings change. */
export function createPerformance(
  bindings: PerformanceBindings,
  { timeoutMs = 150, returnMs = 250, acquireMs = 120 }: Partial<TrackingTiming> = {}
) {
  if (!finite(timeoutMs) || timeoutMs <= 0
      || !finite(returnMs) || returnMs < 0
      || !finite(acquireMs) || acquireMs < 0) {
    throw new RangeError('Invalid tracking timing')
  }
  const timing = { timeoutMs, returnMs, acquireMs }

  const configured = parts.flatMap<{ part: Part, axis: Axis, tracking?: TrackingBinding }>(part => {
    const binding = bindings[part]
    if (!binding) return []
    const axis = { ...binding.axis }
    if (!validRange(axis)) throw new RangeError(`Invalid model axis for ${part}`)

    const tracking = binding.tracking
    if (!tracking) return [{ part, axis }]
    const sensitivity = tracking.sensitivity ?? 1
    if (!tracking.channel || !validRange(tracking.calibration) || !finite(sensitivity) || sensitivity < 0) {
      throw new RangeError(`Invalid tracking binding for ${part}`)
    }
    return [{ part, axis, tracking: { ...tracking, calibration: { ...tracking.calibration } } }]
  })

  const tracks: Partial<Record<Part, Track>> = {}
  let lastTickAtMs = 0
  let lastFrameAtMs = -1

  return {
    update({ atMs, frame, inputs, speechMouth }: PerformanceTick): PerformancePose {
      if (!finite(atMs) || atMs < lastTickAtMs) throw new RangeError('Invalid performance tick time')
      lastTickAtMs = atMs
      const freshFrame = frame && finite(frame.atMs) && frame.atMs >= 0 && frame.atMs > lastFrameAtMs
        && frame.atMs <= atMs && atMs - frame.atMs < timeoutMs ? frame : undefined
      if (freshFrame) lastFrameAtMs = freshFrame.atMs

      const pose: PerformancePose = {}
      for (const { part, axis, tracking } of configured) {
        const partInputs: Inputs = {}
        for (const source of otherSources) {
          const value = inputs?.[source]?.[part]
          if (finite(value)) partInputs[source] = { [part]: clamp(value, axis.min, axis.max) }
        }

        if (tracking) {
          const fallback = resolvePart(part, { ai: partInputs.ai, idle: partInputs.idle })?.value ?? axis.rest
          let track = tracks[part]
          const sample = freshFrame && Object.hasOwn(freshFrame.channels, tracking.channel)
            ? freshFrame.channels[tracking.channel] : undefined
          if (freshFrame && finite(sample)) {
            const target = mapTracking(sample, axis, tracking)
            if (track && atMs - track.sampleAtMs < timeoutMs) {
              track = { ...track, sampleAtMs: freshFrame.atMs, target }
            } else {
              const from = track ? trackingValue(track, atMs, fallback, timing) ?? fallback : fallback
              track = { sampleAtMs: freshFrame.atMs, target, acquireAtMs: atMs, acquireFrom: from }
            }
            tracks[part] = track
          }
          const tracked = track && trackingValue(track, atMs, fallback, timing)
          if (tracked !== undefined) partInputs.tracking = { [part]: tracked }
        }

        const resolved = resolvePart(part, partInputs, finite(speechMouth) ? speechMouth : undefined)
        pose[part] = {
          uuid: axis.uuid,
          value: resolved ? clamp(resolved.value, axis.min, axis.max) : axis.rest,
          source: resolved?.source ?? null
        }
      }
      return pose
    }
  }
}
