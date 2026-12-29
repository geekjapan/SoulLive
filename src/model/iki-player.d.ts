import type { Axis } from '../contract.js'

export interface IkiAxis extends Axis {
  component: 0
  label?: string
  value: number
  internal: number
}

export interface IkiPlayer {
  canvas: HTMLCanvasElement
  axes(): IkiAxis[]
  draw(value: number, width: number, height: number): void
  /** Complete pose. Omitted axes return to rest. A monotonic time in ms enables physics. */
  drawPose(pose: readonly { uuid: number, component?: 0, value: number }[],
    width: number, height: number, nowMs?: number): void
  dispose(): void
}

export function openIki(bytes: Uint8Array, axis: Axis): Promise<IkiPlayer>
