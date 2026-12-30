import { acceptsSpeech, type SpeechEvent } from '../contract.js'
import { permit, rest, type Performance } from '../conversation/performance.js'
import { at, track, type Clip, type Track } from './clip.js'

export interface Id {
  sessionId: string
  utteranceId: string
  epoch: number
}
/** What to say. The same text is spoken and captioned. */
export interface Line extends Id {
  text: string
  performance?: Performance
}
/** `signal` aborts when the line is cancelled or takes too long. What comes later is dropped. */
export type Synthesize = (text: string, signal: AbortSignal) => Promise<Clip>

export interface Failed extends Id {
  reason: 'failed' | 'timeout'
}
/** Where the voice, the mouth and the captions go. Nothing issued before a sink was attached is sent to it. */
export interface Sink {
  event?(event: SpeechEvent, sessionId: string): void
  /** Its audio can be read from now on. */
  reserved?(utterance: Id): void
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
  performance: Performance
}

export type Refusal = 'session' | 'stale' | 'duplicate' | 'empty' | 'full'

export interface Options {
  sessionId: string
  /** The session's monotonic clock in milliseconds, the one SpeechEvent uses. */
  now: () => number
  synthesize: Synthesize
  /**
   * Asks the speaker to begin an utterance as soon as it can, but not before notBeforeMs. Resolves with the time at which
   * it is heard, which the mouth and the captions then share, or with nothing when it will not be heard. Without this
   * nobody has to get ready.
   */
  begin?: (utterance: Id, notBeforeMs: number) => Promise<number | undefined>
  timeoutMs?: number
  /** The utterances held at once, the one playing included. */
  limit?: number
}

interface Utterance {
  line: Line
  track?: Track
  /** Set once the start is certain. */
  times?: { startAtMs: number, endAtMs: number }
  playing?: boolean
}

const late = Symbol('late')
/** The speaker is asked this long before the one before it ends. Until then the operator may still choose another one. */
const soonMs = 500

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
  /** The utterance whose start the speaker is asked for. */
  #beginning: Utterance | undefined

  constructor(options: Options) {
    this.#options = { timeoutMs: 20000, limit: 16, ...options }
  }

  get epoch() { return this.#epoch }

  /** Everything not finished yet, in order. */
  get pending() {
    return this.#queue.map(({ line, track, playing }) => ({
      utteranceId: line.utteranceId,
      state: playing ? 'playing' as const : track ? 'reserved' as const : 'preparing' as const
    }))
  }

  attach(sink: Sink) {
    this.#sinks.add(sink)
    return () => { this.#sinks.delete(sink) }
  }

  /** Returns why the line was refused, or null once it is in the queue. */
  add({ sessionId, utteranceId, epoch, text, performance }: Line): Refusal | null {
    if (sessionId !== this.#options.sessionId) return 'session'
    // A line of a newer epoch proves a cancellation that has not arrived yet.
    if (epoch > this.#epoch) this.accept({ kind: 'cancelAll', epoch, atMs: this.#options.now() }, sessionId)
    if (epoch !== this.#epoch) return 'stale'
    if (this.#seen.has(utteranceId)) return 'duplicate'
    if (!text.trim()) return 'empty'
    if (this.#queue.length >= this.#options.limit) return 'full'
    this.#seen.add(utteranceId)
    this.#queue.push({ line: { sessionId, utteranceId, epoch, text, performance: permit(performance ?? rest) } })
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
    this.#preparing = this.#beginning = undefined
    this.#send(event)
    return true
  }

  /** The audio of a reserved or playing utterance. Undefined once it has ended or was cancelled. */
  audio(utteranceId: string): Pick<Track, 'samples' | 'sampleRate'> | undefined {
    return this.#queue.find(({ line }) => line.utteranceId === utteranceId)?.track
  }

  /** Null while nothing sounds: the mouth goes back to the other inputs and the caption is empty. */
  update(): Frame | null {
    this.#advance()
    const head = this.#queue[0]
    if (!head?.playing) return null
    const { sessionId, utteranceId, epoch, performance } = head.line
    const { track, times } = head
    const { startAtMs, endAtMs } = times!
    const atMs = Math.min(this.#options.now(), endAtMs)
    const positionMs = atMs - startAtMs
    return { sessionId, utteranceId, epoch, atMs, positionMs, performance: performance ?? rest, ...at(track!, positionMs) }
  }

  // A sink may add or cancel, so the queue is read again after every notice.
  #advance() {
    this.#arrange()
    const now = this.#options.now()
    for (let head = this.#queue[0]; head?.times; head = this.#queue[0]) {
      const { utteranceId, epoch } = head.line
      const { startAtMs, endAtMs } = head.times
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

  /** Fixes the starts, one after the other. Each needs the end of the one before it. */
  #arrange() {
    const { begin, now } = this.#options
    for (let i = 0; i < this.#queue.length && !this.#beginning; i++) {
      const next = this.#queue[i]!
      if (next.times) continue
      if (!next.track) return
      const { track, line: { text, ...id } } = next
      const notBeforeMs = this.#queue[i - 1]?.times!.endAtMs ?? 0
      const fix = (atMs: number) => {
        const startAtMs = Math.max(atMs, notBeforeMs)
        next.times = { startAtMs, endAtMs: startAtMs + track.durationMs }
      }
      if (!begin) {
        fix(now())
        continue
      }
      if (now() < notBeforeMs - soonMs) return
      this.#beginning = next
      void begin(id, notBeforeMs).catch(() => undefined).then(atMs => {
        // Cancelled meanwhile.
        if (this.#beginning !== next) return
        this.#beginning = undefined
        fix(atMs ?? now())
        this.#advance()
      })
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

  // One at a time and in order.
  async #prepare() {
    const next = this.#queue.find(({ track }) => !track)
    if (this.#preparing || !next) return
    const { synthesize, timeoutMs } = this.#options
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
      next.track = made
      this.#tell(sink => sink.reserved?.(id))
      this.#advance()
    } else {
      this.#queue = this.#queue.filter(item => item !== next)
      this.#seen.delete(id.utteranceId)
      this.#tell(sink => sink.failed?.({ ...id, reason: control.signal.reason === late ? 'timeout' : 'failed' }))
    }
    void this.#prepare()
  }
}
