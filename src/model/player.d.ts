import type { Axis, Format, Rig } from '../contract.js'

/** One component of a loaded parameter. value and internal are read back from the engine. */
export interface RigAxis extends Axis {
  component: 0 | 1
  label?: string
  value: number
  internal: number
}

export interface Player {
  canvas: HTMLCanvasElement
  axes(): RigAxis[]
  /** Only the mouth. Every other axis is at rest. */
  draw(value: number, width: number, height: number): void
  /**
   * The complete pose. Omitted axes return to rest. A monotonic time in ms advances physics, and leaving it out
   * stops time. Throws before touching the shown picture when the size, time or a value is invalid.
   */
  drawPose(pose: readonly { uuid: number, component?: 0 | 1, value: number }[],
    width: number, height: number, nowMs?: number): void
  dispose(): void
}

/**
 * Resolves once the engine agreed with rig and drew the model at rest. Rejects a model that cannot be decoded,
 * uploaded to this GPU or seen. format 'iki' needs the separate Iki module.
 */
export function openPlayer(bytes: Uint8Array, format: Format, rig: Rig): Promise<Player>
