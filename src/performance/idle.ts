import type { Axis, Rig, Values } from '../contract.js'

const breathPeriodMs = 4000
const swayPeriodMs = 5300
const blinkPeriodMs = 4000
const blinkStartMs = 3200
const blinkDurationMs = 160

function offsetAxis(axis: Axis, share: number) {
  return axis.rest + share * (share < 0 ? axis.rest - axis.min : axis.max - axis.rest)
}

/**
 * Generates subtle idle breathing (pitch/roll) and periodic blinking (leftEye/rightEye) as the lowest-priority layer.
 * Only outputs parts present in the model rig, and never touches mouth.
 */
export function createIdle() {
  return {
    update(atMs: number, rig: Rig): Values {
      const t = Math.max(0, Number.isFinite(atMs) ? atMs : 0)
      const values: Values = {}
      if (rig.pitch) {
        const breath = Math.sin(t / breathPeriodMs * 2 * Math.PI) * 0.04
        values.pitch = offsetAxis(rig.pitch, breath)
      }
      if (rig.roll) {
        const sway = Math.sin(t / swayPeriodMs * 2 * Math.PI) * 0.02
        values.roll = offsetAxis(rig.roll, sway)
      }
      const inCycle = t % blinkPeriodMs
      if (inCycle >= blinkStartMs && inCycle < blinkStartMs + blinkDurationMs) {
        const close = Math.sin((inCycle - blinkStartMs) / blinkDurationMs * Math.PI) * 0.9
        if (rig.leftEye) values.leftEye = offsetAxis(rig.leftEye, -close)
        if (rig.rightEye) values.rightEye = offsetAxis(rig.rightEye, -close)
      }
      return values
    }
  }
}
