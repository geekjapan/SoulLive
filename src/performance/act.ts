import { parts, type Part, type Rig, type Values } from '../contract.js'
import { rest, type Performance } from '../conversation/performance.js'

/** Displacement from the rest value of a part toward an axis end: -1 is min, 1 is max. */
type Shares = Partial<Record<Part, number>>

// Only parts present in the contract are moved. Positive pitch tilts up; ParamAngleX (yaw) uses screen/viewer
// perspective (negative turns toward screen left, positive turns toward screen right), matching real model rigs.
const faces: Record<Performance['expression'], Shares> = {
  neutral: {},
  smile: { leftEye: -0.2, rightEye: -0.2, roll: 0.15 },
  surprised: { pitch: 0.3 },
  sad: { leftEye: -0.35, rightEye: -0.35, pitch: -0.4 },
  angry: { leftEye: -0.25, rightEye: -0.25, pitch: -0.2 },
  thinking: { roll: -0.35 }
}
// Eyes have no gaze axis in the contract, so the head turns in viewer/screen coordinates (left = screen left).
const gazes: Record<Performance['gaze'], Shares> = {
  center: {},
  left: { yaw: -0.4 },
  right: { yaw: 0.4 },
  up: { pitch: 0.4 },
  down: { pitch: -0.4 }
}
const beatMs = 1000
/** Two smooth swings over beatMs, then still. */
const swing = (positionMs: number) => positionMs >= 0 && positionMs < beatMs ? Math.sin(positionMs / beatMs * 4 * Math.PI) : 0
const gestures: Record<Performance['gesture'], (positionMs: number) => Shares> = {
  none: () => ({}),
  nod: positionMs => ({ pitch: -0.6 * Math.abs(swing(positionMs)) }),
  shake: positionMs => ({ yaw: 0.6 * swing(positionMs) }),
  tilt: () => ({ roll: 0.4 }),
  // Without an arm axis in the contract, wave performs a rhythmic greeting head sway and gentle upbeat lift.
  wave: positionMs => ({ roll: 0.45 * swing(positionMs), pitch: 0.15 * Math.abs(swing(positionMs)) })
}

/** Performance currently synchronized to the active utterance clock. */
export interface Acting {
  performance: Performance
  positionMs: number
}

const settleMs = 90
const still = 0.002

/**
 * Converts the active utterance's allowlisted performance into model axis values. Changes are eased smoothly on start,
 * utterance switches, and end; reset() clears immediately on emergency stop or model change. Never outputs mouth.
 */
export function createActor() {
  let current: Shares = {}
  let lastMs: number | undefined
  return {
    reset() {
      current = {}
      lastMs = undefined
    },
    update(atMs: number, rig: Rig, acting?: Acting): Values {
      const step = 1 - Math.exp(-Math.max(0, atMs - (lastMs ?? atMs)) / settleMs)
      lastMs = atMs
      const { expression, gaze, gesture } = acting?.performance ?? rest
      const wanted = [faces[expression], gazes[gaze], gestures[gesture](acting?.positionMs ?? 0)]
      const next: Shares = {}
      const values: Values = {}
      for (const part of parts) {
        const axis = rig[part]
        if (!axis || part === 'mouth') continue
        const target = Math.max(-1, Math.min(1, wanted.reduce((sum, shares) => sum + (shares[part] ?? 0), 0)))
        const before = current[part] ?? 0
        const share = Math.abs(target - before) < still ? target : before + (target - before) * step
        if (!share) continue
        next[part] = share
        values[part] = axis.rest + share * (share < 0 ? axis.rest - axis.min : axis.max - axis.rest)
      }
      current = next
      return values
    }
  }
}
