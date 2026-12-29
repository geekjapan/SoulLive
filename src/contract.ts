export type ModelId = `sha256:${string}`
export type Format = 'inx' | 'inp'
export interface Axis {
  uuid: number
  name: string
  min: number
  max: number
  rest: number
}
export interface Model {
  id: ModelId
  format: Format
  mouth: Axis
}
export const defaultScene = { id: 'default', x: 0, y: 0, scale: 1 } as const
export type Part = 'mouth' | 'leftEye' | 'rightEye' | 'yaw' | 'pitch' | 'roll'
export type Source = 'manual' | 'tracking' | 'ai' | 'idle'
export type Inputs = Partial<Record<Source, Partial<Record<Part, number>>>>

export function resolvePart(part: Part, inputs: Inputs, speechMouth?: number) {
  if (part === 'mouth' && speechMouth !== undefined) {
    return { source: 'speech' as const, value: speechMouth }
  }
  for (const source of ['manual', 'tracking', 'ai', 'idle'] as const) {
    const value = inputs[source]?.[part]
    if (value !== undefined) return { source, value }
  }
  return null
}

export type SpeechEvent =
  | { kind: 'start', utteranceId: string, epoch: number, atMs: number }
  | { kind: 'end', utteranceId: string, epoch: number, atMs: number }
  | { kind: 'cancelAll', epoch: number, atMs: number }

export function acceptsSpeech(epoch: number, event: SpeechEvent) {
  return event.kind === 'cancelAll' ? event.epoch > epoch : event.epoch === epoch
}

export interface Snapshot {
  version: 1
  sessionId: string
  revision: number
  atMs: number
  scene: { id: string, x: number, y: number, scale: number }
  actor: null | { model: Model, mouth: number }
}

export interface MouthCommand {
  modelId: ModelId
  value: number
}

export const maxBytes = 32 * 1024 * 1024
