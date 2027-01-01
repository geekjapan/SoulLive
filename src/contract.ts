export type ModelId = `sha256:${string}`
export type Format = 'inx' | 'inp' | 'iki'
export interface Axis {
  uuid: number
  name: string
  min: number
  max: number
  rest: number
}
export const parts = ['mouth', 'leftEye', 'rightEye', 'yaw', 'pitch', 'roll'] as const
export type Part = typeof parts[number]
/** Model axes by part. A part the model does not have is absent, so callers can tell it apart from rest. */
export type Rig = { mouth: Axis } & Partial<Record<Part, Axis>>
export interface Model {
  id: ModelId
  format: Format
  rig: Rig
}
export interface Scene {
  id: string
  x: number
  y: number
  scale: number
}
export const defaultScene: Readonly<Scene> = { id: 'default', x: 0, y: 0, scale: 1 }
export const sceneLimits = { offset: 1, minScale: 0.1, maxScale: 4 } as const

export type Source = 'manual' | 'tracking' | 'ai' | 'idle'
/** What moves the model automatically. Manual holds and speech mouth take priority in every mode. */
export const modes = ['manual', 'tracking', 'ai'] as const
export type Mode = typeof modes[number]
export type Values = Partial<Record<Part, number>>
export type Inputs = Partial<Record<Source, Values>>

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
/** Parts without an entry return to the model's rest value. */
export type Pose = Partial<Record<Part, { source: Source | 'speech', value: number }>>
export type ActingFallback = Partial<Record<Part, NonNullable<Pose[Part]> | null>>

export interface SpeechIdentity { sessionId: string, epoch: number, utteranceId: string }
export type OutputSpeech = SpeechIdentity & { ending?: true, previous?: SpeechIdentity }

export type SpeechEvent =
  // caption is the text to show. audioId is an opaque reference owned by the speech side, never a path or URL.
  | { kind: 'start', utteranceId: string, epoch: number, atMs: number, caption?: string, audioId?: string }
  | { kind: 'end', utteranceId: string, epoch: number, atMs: number }
  | { kind: 'cancelAll', epoch: number, atMs: number }
/** What the service delivers. seq increases by one per event within a session. */
export type SpeechPacket = SpeechEvent & { sessionId: string, seq: number }

export function acceptsSpeech(epoch: number, event: SpeechEvent) {
  return event.kind === 'cancelAll' ? event.epoch > epoch : event.epoch === epoch
}

/** One receiver's view of speech. active is what may sound and be captioned now. */
export interface SpeechState {
  sessionId: string
  epoch: number
  seq: number
  active: null | Extract<SpeechPacket, { kind: 'start' }>
}

/** Call for every Snapshot. A missed event or another session drops the active utterance and never restores one. */
export function syncSpeech(state: SpeechState | undefined, { sessionId, speech }: Snapshot): SpeechState {
  if (state?.sessionId === sessionId && state.seq >= speech.seq) return state
  return { sessionId, epoch: speech.epoch, seq: speech.seq, active: null }
}

/** Returns the same object when the packet is ignored: another session, replayed, reordered or cancelled. */
export function receiveSpeech(state: SpeechState, packet: SpeechPacket): SpeechState {
  const { sessionId, epoch, seq } = packet
  if (sessionId !== state.sessionId || seq <= state.seq || epoch < state.epoch) return state
  // A newer epoch proves a cancellation, even if its cancelAll arrives late.
  let active = epoch > state.epoch ? null : state.active
  if (packet.kind === 'start') active = packet
  if (packet.kind === 'end' && active?.utteranceId === packet.utteranceId) active = null
  return { sessionId, epoch, seq, active }
}

export interface Snapshot {
  version: 2
  sessionId: string
  revision: number
  /** When the state last changed. */
  atMs: number
  /** When this copy was sent. Subtract it from the receiver's clock to place event times. */
  sentAtMs: number
  scene: Scene
  /** Whether players advance physics with time. */
  physics: boolean
  mode: Mode
  /** The current cancellation epoch and the last event issued. Past utterances are never included. */
  speech: { epoch: number, seq: number }
  actor: null | {
    model: Model
    /** Changes when the operator confirms a model or asks the outputs to read it again. */
    loadRevision: number
    manual: Values
    pose: Pose
    /** Identifies a speech pose and carries the resolved mouth for outputs that did not take its start. */
    speechMouth?: Omit<SpeechIdentity, 'sessionId'> & { fallback: Pose['mouth'] | null }
    /** Only AI axes actually selected for an utterance, including its natural release. */
    speechActing?: Omit<SpeechIdentity, 'sessionId'> & {
      fallback: ActingFallback
      carry?: Omit<SpeechIdentity, 'sessionId'> & { own: ActingFallback, prior: ActingFallback }
    }
  }
}

export interface ManualCommand {
  modelId: ModelId
  /** The model installation this page drew. Older clients may omit it. */
  loadRevision?: number
  part: Part
  /** null releases the manual hold and returns the part to the next source. */
  value: number | null
}

/**
 * Tells the outputs that GET /audio/{audioId} answers from now until the utterance ends or is cancelled, so that its
 * audio can be loaded before the start. It says nothing about the time of the start.
 */
export interface Reserved {
  sessionId: string
  epoch: number
  utteranceId: string
  audioId: string
}

/**
 * Asks the output that has the voice to begin a reserved utterance: from its first sample, as soon as it is ready and not
 * before notBeforeMs. It answers with GET /began. After untilMs it must not begin any more. Times are on the session's clock.
 */
export interface Begin extends Reserved {
  notBeforeMs: number
  untilMs: number
}
/** Why an utterance was not heard, although an output has the voice. failed: its audio could not be read. late: no answer in time. switched: another output was chosen meanwhile. */
export type Missed = 'failed' | 'late' | 'switched'

/**
 * none: nobody is selected. waiting: it was not shown yet that the last output is silent. ready: it sounds from the next utterance on.
 * blocked: its browser does not let it sound. hidden: it is not on air. lost: it does not answer.
 */
export type VoiceState = 'none' | 'waiting' | 'ready' | 'blocked' | 'hidden' | 'lost'

/** Output pages connected now, and how many of them could not show the current model. Only the control side gets this. */
export interface OutputStatus {
  connected: number
  failed: number
  /** Whether POST /model/restore has another model to return to, one that the outputs proved to show. */
  restorable: boolean
  /**
   * The output pages by number, in the order they were opened. Each shows its number as its title and keeps it beyond a
   * restart of the service. The selected one stays listed while it is away.
   */
  pages: { number: number, name: string, connected: boolean }[]
  /**
   * The only output that may sound, or null. state tells whether it does. holder is an output that may still sound,
   * and everyone waits until it says that it is silent: another one, or the selected one when it does not answer.
   * record tells what is wrong with the note of who may sound, which outlives the service. unsaved: it could not be written,
   * so the output could not change. broken or unreadable: nobody knows who may sound, so nobody does.
   * missed tells why the last utterance was not heard, although the output was ready.
   */
  voice: { output: number | null, state: VoiceState, holder: number | null, record: 'unsaved' | 'broken' | 'unreadable' | null, missed: Missed | null }
}

export const maxBytes = 32 * 1024 * 1024
