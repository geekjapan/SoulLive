import type { Part, Rig } from '../contract.js'
import type { Bindings, Channels } from './tracker.js'

/** The fields used from the FaceLandmarkerResult of MediaPipe Tasks Vision, for one face. */
export interface FaceResult {
  faceLandmarks: readonly (readonly unknown[])[]
  faceBlendshapes: readonly { categories: readonly { categoryName: string, score: number }[] }[]
  facialTransformationMatrixes: readonly { rows: number, columns: number, data: readonly number[] }[]
}

/**
 * How each part follows the face. Angles are in degrees to either side of neutral, scores go from 0 up. The signs were
 * measured with Stella: pitch and roll run against its axes, and an eye closes as its score grows. MediaPipe's left eye
 * is that of the person, as ParamEyeLOpen is that of the character.
 */
const follows = {
  mouth: { channel: 'jawOpen', reach: 0.7, score: true, inverted: false },
  leftEye: { channel: 'eyeBlinkLeft', reach: 0.5, score: true, inverted: true },
  rightEye: { channel: 'eyeBlinkRight', reach: 0.5, score: true, inverted: true },
  yaw: { channel: 'yaw', reach: 30, score: false, inverted: false },
  pitch: { channel: 'pitch', reach: 20, score: false, inverted: true },
  roll: { channel: 'roll', reach: 25, score: false, inverted: true }
} as const satisfies Record<Part, { channel: string, reach: number, score: boolean, inverted: boolean }>

/** neutral holds the channels of the face at rest. What it leaves out is taken as 0. */
export function faceBindings(rig: Rig, neutral: Channels = {}): Bindings {
  const bindings: Bindings = {}
  for (const [part, { channel, reach, score, inverted }] of Object.entries(follows) as [Part, typeof follows[Part]][]) {
    const axis = rig[part]
    if (!axis) continue
    const rest = neutral[channel] ?? 0
    bindings[part] = {
      axis, channel, inverted,
      // The mouth of a face at rest is closed, whatever the model shows without any input.
      ...part === 'mouth' && { neutral: axis.min },
      calibration: score ? { min: 0, rest, max: Math.max(reach, rest + 0.2) } : { min: rest - reach, rest, max: rest + reach }
    }
  }
  return bindings
}

/** Reads what a page sent. Returns nothing unless every value is a known channel in its possible range. */
export function readChannels(input: unknown): Channels | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const known = Object.values(follows)
  for (const [name, value] of Object.entries(input)) {
    const follow = known.find(({ channel }) => channel === name)
    if (!follow || typeof value !== 'number' || !(value >= (follow.score ? 0 : -180) && value <= (follow.score ? 1 : 180))) {
      return undefined
    }
  }
  return input as Channels
}

/** Without a face, or with nothing usable in it, there is no sample. */
export function channelsOf(result: FaceResult): Channels | undefined {
  if (!result.faceLandmarks[0]?.length) return undefined
  const channels: Record<string, number> = {}
  for (const { categoryName, score } of result.faceBlendshapes[0]?.categories ?? []) {
    if ((categoryName === 'eyeBlinkLeft' || categoryName === 'eyeBlinkRight' || categoryName === 'jawOpen') &&
        score >= 0 && score <= 1) channels[categoryName] = score
  }
  const matrix = result.facialTransformationMatrixes[0]
  if (matrix?.rows === 4 && matrix.columns === 4 && matrix.data.length === 16 && matrix.data.every(Number.isFinite)) {
    // Column-major rotation, in YXZ order.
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
        // Looking straight up or down, yaw and roll turn about the same line.
        channels.yaw = Math.atan2(-m[2]!, m[0]!) * degrees
        channels.roll = 0
      }
    }
  }
  return Object.keys(channels).length ? channels : undefined
}
