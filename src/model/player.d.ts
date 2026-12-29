import type { Axis, Format } from '../contract.js'

export interface Player {
  canvas: HTMLCanvasElement
  draw(value: number, width: number, height: number): void
  dispose(): void
}

export function openPlayer(bytes: Uint8Array, format: Format, axis: Axis): Promise<Player>
