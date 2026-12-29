import { acceptsSpeech, type SpeechEvent } from '../contract.js'
import { at, track, type Clip, type Track } from './clip.js'

export interface Id {
  sessionId: string
  utteranceId: string
  epoch: number
}
/** What to say. The same text is spoken and captioned. */
export interface Line extends Id {
  text: string
}
/** `signal` aborts when the line is cancelled or takes too long. What comes later is dropped. */
export type Synthesize = (text: string, signal: AbortSignal) => Promise<Clip>

/** A prepared utterance and the time it will play. */
export interface Reserved extends Id {
  startAtMs: number
  endAtMs: number
}
export interface Failed extends Id {
  reason: 'failed' | 'timeout'
}
/** Where the voice, the mouth and the captions go. Nothing issued before a sink was attached is sent to it. */
export interface Sink {
  event?(event: SpeechEvent, sessionId: string): void
  reserved?(utterance: Reserved): void
  /** The utterance is dropped without a start, and the next one goes on. */
  failed?(utterance: Failed): void
}

/** What is sounding now. */
export interface Frame extends Id {
  atMs: number
  positionMs: number
  /** 0 closed, 1 open. */
  mouth: number
  caption: string
}

export type Refusal = 'session' | 'stale' | 'duplicate' | 'empty' | 'full'

export interface Options {
  sessionId: string
  /** The session's monotonic clock in milliseconds, the one SpeechEvent uses. */
  now: () => number
  synthesize: Synthesize
  /** The least time from `reserved` to the start, for a sink that has to load the audio first. */
  leadMs?: number
  timeoutMs?: number
  /** The utterances held at once, the one playing included. */
  limit?: number
}

interface Utterance {
  line: Line
  ready?: { track: Track, startAtMs: number, endAtMs: number }
  playing?: boolean
}

const late = Symbol('late')

/**
 * Plays lines one at a time in the order they were added. One clock times the audio, the mouth and the captions. Call
 * `update` for every frame: it issues the starts and ends that are due and tells what is sounding.
 */
export class Speech {
  #options
  #epoch = 0
  #queue: Utterance[] = []
  /** The ids of this epoch. Lines of older epochs are refused anyway. */
  #seen = new Set<string>()
  #sinks = new Set<Sink>()
  #outbox: { sinks: Sink[], notice: (sink: Sink) => void }[] = []
  #telling = false
  #preparing: AbortController | undefined

  constructor(options: Options) {
    this.#options = { leadMs: 0, timeoutMs: 20000, limit: 16, ...options }
  }

  get epoch() { return this.#epoch }

  /** Everything not finished yet, in order. */
  get pending() {
    return this.#queue.map(({ line, ready, playing }) => ({
      utteranceId: line.utteranceId,
      state: playing ? 'playing' as const : ready ? 'reserved' as const : 'preparing' as const
    }))
  }

  attach(sink: Sink) {
    this.#sinks.add(sink)
    return () => { this.#sinks.delete(sink) }
  }

  /** Returns why the line was refused, or null once it is in the queue. */
  add({ sessionId, utteranceId, epoch, text }: Line): Refusal | null {
    if (sessionId !== this.#options.sessionId) return 'session'
    // A line of a newer epoch proves a cancellation that has not arrived yet.
    if (epoch > this.#epoch) this.accept({ kind: 'cancelAll', epoch, atMs: this.#options.now() }, sessionId)
    if (epoch !== this.#epoch) return 'stale'
    if (this.#seen.has(utteranceId)) return 'duplicate'
    if (!text.trim()) return 'empty'
    if (this.#queue.length >= this.#options.limit) return 'full'
    this.#seen.add(utteranceId)
    this.#queue.push({ line: { sessionId, utteranceId, epoch, text } })
    void this.#prepare()
    return null
  }

  /** Drops everything that is being prepared, reserved or playing. */
  cancelAll(): SpeechEvent {
    const event = { kind: 'cancelAll', epoch: this.#epoch + 1, atMs: this.#options.now() } as const
    this.accept(event, this.#options.sessionId)
    return event
  }

  /** A cancellation from another part of the session. False when it is not one or is already known. */
  accept(event: SpeechEvent, sessionId: string): boolean {
    if (event.kind !== 'cancelAll' || sessionId !== this.#options.sessionId || !Number.isSafeInteger(event.epoch) ||
        !acceptsSpeech(this.#epoch, event)) return false
    // What ended before the cancellation was spoken to its end.
    this.#advance()
    if (!acceptsSpeech(this.#epoch, event)) return false
    this.#epoch = event.epoch
    this.#queue = []
    this.#seen.clear()
    this.#preparing?.abort()
    this.#preparing = undefined
    this.#send(event)
    return true
  }

  /** The audio of a reserved or playing utterance. Undefined once it has ended or was cancelled. */
  audio(utteranceId: string): Pick<Track, 'samples' | 'sampleRate'> | undefined {
    return this.#queue.find(({ line }) => line.utteranceId === utteranceId)?.ready?.track
  }

  /** Null while nothing sounds: the mouth goes back to the other inputs and the caption is empty. */
  update(): Frame | null {
    this.#advance()
    const head = this.#queue[0]
    if (!head?.playing) return null
    const { sessionId, utteranceId, epoch } = head.line
    const { track, startAtMs, endAtMs } = head.ready!
    const atMs = Math.min(this.#options.now(), endAtMs)
    const positionMs = atMs - startAtMs
    return { sessionId, utteranceId, epoch, atMs, positionMs, ...at(track, positionMs) }
  }

  // A sink may add or cancel, so the queue is read again after every notice.
  #advance() {
    const now = this.#options.now()
    for (let head = this.#queue[0]; head?.ready; head = this.#queue[0]) {
      const { utteranceId, epoch } = head.line
      const { startAtMs, endAtMs } = head.ready
      if (!head.playing) {
        if (now < startAtMs) return
        head.playing = true
        this.#send({ kind: 'start', utteranceId, epoch, atMs: startAtMs })
      } else {
        if (now < endAtMs) return
        this.#queue.shift()
        this.#send({ kind: 'end', utteranceId, epoch, atMs: endAtMs })
      }
    }
  }

  #send(event: SpeechEvent) {
    this.#tell(sink => sink.event?.(event, this.#options.sessionId))
  }

  // Every sink gets the notices in the same order, also when one of them adds or cancels while it is told.
  #tell(notice: (sink: Sink) => void) {
    this.#outbox.push({ sinks: [...this.#sinks], notice })
    if (this.#telling) return
    this.#telling = true
    try {
      for (let next = this.#outbox.shift(); next; next = this.#outbox.shift()) {
        for (const sink of next.sinks) if (this.#sinks.has(sink)) next.notice(sink)
      }
    } finally {
      this.#telling = false
    }
  }

  // One at a time and in order, so everything before the line being prepared already has its time.
  async #prepare() {
    const next = this.#queue.find(({ ready }) => !ready)
    if (this.#preparing || !next) return
    const { synthesize, timeoutMs, leadMs, now } = this.#options
    const { text, ...id } = next.line
    const control = this.#preparing = new AbortController()
    const timer = setTimeout(() => control.abort(late), timeoutMs)
    let made: Track | undefined
    try {
      const stopped = new Promise<never>((_, reject) => {
        control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true })
      })
      made = track(text, await Promise.race([synthesize(text, control.signal), stopped]))
    } catch {} finally {
      clearTimeout(timer)
    }
    if (this.#preparing !== control) return
    this.#preparing = undefined
    if (made) {
      const before = this.#queue[this.#queue.indexOf(next) - 1]?.ready?.endAtMs ?? 0
      const startAtMs = Math.max(now() + leadMs, before)
      const endAtMs = startAtMs + made.durationMs
      next.ready = { track: made, startAtMs, endAtMs }
      this.#tell(sink => sink.reserved?.({ ...id, startAtMs, endAtMs }))
      this.#advance()
    } else {
      this.#queue = this.#queue.filter(item => item !== next)
      this.#seen.delete(id.utteranceId)
      this.#tell(sink => sink.failed?.({ ...id, reason: control.signal.reason === late ? 'timeout' : 'failed' }))
    }
    void this.#prepare()
  }
}
