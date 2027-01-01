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

const attackMs = 25
const releaseMs = 90
const still = 0.002

/**
 * During an active utterance, the pose follows its requested axes with a 25 ms time constant. The 90 ms return to
 * rest applies once there is no active utterance. reset() clears immediately on emergency stop or model change.
 * Never outputs mouth.
 */
export function createActor() {
  type Origin = { utteranceId: string, epoch: number }
  let current: Shares = {}
  let origin: Origin | undefined
  let previous: { origin: Origin, shares: Shares } | undefined
  let lastMs: number | undefined

  function updateSpeech(atMs: number, rig: Rig, acting?: Acting & Partial<Origin>) {
    if (acting?.utteranceId !== undefined && acting.epoch !== undefined &&
        (origin?.utteranceId !== acting.utteranceId || origin?.epoch !== acting.epoch)) {
      // Only the immediately preceding utterance can contribute a tail. A never becomes part of B's own pose.
      previous = origin?.epoch === acting.epoch ? { origin, shares: current } : undefined
      origin = { utteranceId: acting.utteranceId, epoch: acting.epoch }
      current = {}
    }
    const decay = Math.exp(-Math.max(0, atMs - (lastMs ?? atMs)) / (acting ? attackMs : releaseMs))
    lastMs = atMs
    const { expression, gaze, gesture } = acting?.performance ?? rest
    const wanted = [faces[expression], gazes[gaze], gestures[gesture](acting?.positionMs ?? 0)]
    const next: Shares = {}, tail: Shares = {}
    const values: Values = {}, own: Values = {}, prior: Values = {}
    for (const part of parts) {
      const axis = rig[part]
      if (!axis || part === 'mouth') continue
      const target = Math.max(-1, Math.min(1, wanted.reduce((sum, shares) => sum + (shares[part] ?? 0), 0)))
      const before = current[part] ?? 0
      const share = Math.abs(target - before) < still ? target : target + (before - target) * decay
      const carried = (previous?.shares[part] ?? 0) * decay
      const kept = Math.abs(carried) >= still ? carried : 0
      const value = (amount: number) => axis.rest + amount * (amount < 0 ? axis.rest - axis.min : axis.max - axis.rest)
      if (share) {
        next[part] = share
        own[part] = value(share)
      }
      if (kept) {
        tail[part] = kept
        prior[part] = value(kept)
      }
      if (share || kept) values[part] = value(Math.max(-1, Math.min(1, share + kept)))
    }
    current = next
    if (previous && Object.keys(tail).length) {
      previous.shares = tail
      return { values, carry: { ...previous.origin, own, prior } }
    }
    previous = undefined
    return { values }
  }

  return {
    reset() {
      current = {}
      origin = previous = undefined
      lastMs = undefined
    },
    updateSpeech,
    update(atMs: number, rig: Rig, acting?: Acting): Values {
      return updateSpeech(atMs, rig, acting).values
    }
  }
}
