import { parts, type Part, type Rig } from '../contract.js'
import type { Bindings, Channels } from './tracker.js'

/** Fields used from MediaPipe Tasks Vision FaceLandmarkerResult in single-face mode. */
export interface FaceResult {
  faceLandmarks: readonly (readonly unknown[])[]
  faceBlendshapes: readonly { categories: readonly { categoryName: string, score: number }[] }[]
  facialTransformationMatrixes: readonly { rows: number, columns: number, data: readonly number[] }[]
}

/** Operator tuning applied on top of per-model default rig bindings. */
export interface FaceTuning {
  sensitivity: number
  inverted: Partial<Record<Part, boolean>>
}
export const defaultTuning: FaceTuning = { sensitivity: 1, inverted: {} }
export const sensitivityLimits = { min: 0.2, max: 2.5 } as const

/**
 * How each part follows the face. Angles are in degrees around neutral, scores go from 0 upward.
 * Signs were measured with Stella: pitch and roll oppose its axes, and eyes close as blink scores rise.
 */
const follows = {
  mouth: { channel: 'jawOpen', reach: 0.7, score: true, inverted: false },
  leftEye: { channel: 'eyeBlinkLeft', reach: 0.5, score: true, inverted: true },
  rightEye: { channel: 'eyeBlinkRight', reach: 0.5, score: true, inverted: true },
  yaw: { channel: 'yaw', reach: 30, score: false, inverted: false },
  pitch: { channel: 'pitch', reach: 20, score: false, inverted: true },
  roll: { channel: 'roll', reach: 25, score: false, inverted: true }
} as const satisfies Record<Part, { channel: string, reach: number, score: boolean, inverted: boolean }>

/** Binds only axes present in `rig`, applying neutral calibration, sensitivity, and per-part inversion. */
export function faceBindings(rig: Rig, neutral: Channels = {}, tuning: FaceTuning = defaultTuning): Bindings {
  const bindings: Bindings = {}
  for (const [part, { channel, reach, score, inverted }] of Object.entries(follows) as [Part, typeof follows[Part]][]) {
    const axis = rig[part]
    if (!axis) continue
    const rest = neutral[channel] ?? 0
    bindings[part] = {
      axis,
      channel,
      sensitivity: tuning.sensitivity,
      inverted: Boolean(tuning.inverted[part]) !== inverted,
      ...score && { unipolar: true },
      // Neutral face mouth is closed regardless of model rest value.
      ...part === 'mouth' && { neutral: axis.min },
      calibration: score ? { min: 0, rest, max: Math.max(reach, rest + 0.2) } : { min: rest - reach, rest, max: rest + reach }
    }
  }
  return bindings
}

/** Validates incoming tracking channels. Returns undefined if any key or range is invalid. */
export function readChannels(input: unknown): Channels | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const known = Object.values(follows)
  for (const [name, value] of Object.entries(input)) {
    const follow = known.find(({ channel }) => channel === name)
    if (!follow || typeof value !== 'number' || !(value >= (follow.score ? 0 : -180) && value <= (follow.score ? 1 : 180))) {
      return undefined
    }
  }
  return input as Channels
}

export interface FaceTuningPatch extends Partial<FaceTuning> {
  seq?: number
  client?: string
}

/** Validates sensitivity and per-part inversion updates from the control page. */
export function readTuning(input: unknown): FaceTuningPatch | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const out: FaceTuningPatch = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === 'sensitivity') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < sensitivityLimits.min || value > sensitivityLimits.max) {
        return undefined
      }
      out.sensitivity = value
    } else if (key === 'inverted') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
      const flags: Partial<Record<Part, boolean>> = {}
      for (const [part, flag] of Object.entries(value)) {
        if (!parts.includes(part as Part) || typeof flag !== 'boolean') return undefined
        flags[part as Part] = flag
      }
      out.inverted = flags
    } else if (key === 'seq') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined
      out.seq = value
    } else if (key === 'client') {
      if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined
      out.client = value
    } else {
      return undefined
    }
  }
  return out
}

/** Extracts tracking channels from a MediaPipe result. Returns undefined when no usable face is present. */
export function channelsOf(result: FaceResult): Channels | undefined {
  if (!result.faceLandmarks[0]?.length) return undefined
  const channels: Record<string, number> = {}
  for (const { categoryName, score } of result.faceBlendshapes[0]?.categories ?? []) {
    if ((categoryName === 'eyeBlinkLeft' || categoryName === 'eyeBlinkRight' || categoryName === 'jawOpen') &&
        score >= 0 && score <= 1) channels[categoryName] = score
  }
  const matrix = result.facialTransformationMatrixes[0]
  if (matrix?.rows === 4 && matrix.columns === 4 && matrix.data.length === 16 && matrix.data.every(Number.isFinite)) {
    // Column-major rotation matrix in YXZ order. Angles are in degrees.
    const m = matrix.data
    const horizontal = Math.hypot(m[8]!, m[10]!)
    const scale = Math.hypot(horizontal, m[9]!)
    const degrees = 180 / Math.PI
    if (scale > 0) {
      channels.pitch = Math.atan2(-m[9]!, horizontal) * degrees
      if (horizontal > scale * 1e-6) {
        channels.yaw = Math.atan2(m[8]!, m[10]!) * degrees
        channels.roll = Math.atan2(m[1]!, m[5]!) * degrees
      } else {
        channels.yaw = Math.atan2(-m[2]!, m[0]!) * degrees
        channels.roll = 0
      }
    }
  }
  return Object.keys(channels).length ? channels : undefined
}
