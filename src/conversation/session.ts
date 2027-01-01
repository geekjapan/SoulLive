import { acceptsSpeech, type SpeechEvent } from '../contract.js'
import { maxSamples } from './audio.js'
import { clean, everything, permit, select, type Allowed, type Performance } from './performance.js'

export interface Message { role: 'user' | 'assistant', content: string }

/**
 * Local inference. `recognize` takes 16 kHz PCM. Neither is given anything but the audio, the card and the messages.
 * `wanted` turns false once nobody waits for the answer any more.
 */
export interface Engines {
  recognize?(samples: Int16Array, wanted: () => boolean): Promise<string>
  reply(card: string, messages: Message[], wanted: () => boolean): Promise<string>
}

/**
 * One line for the speech side: the same text is spoken and shown as the caption of this utteranceId. The speech side
 * answers with SpeechEvents of the same session, utteranceId and epoch. atMs is on that session's clock.
 */
export interface Reply {
  sessionId: string
  utteranceId: string
  epoch: number
  atMs: number
  source: 'ai' | 'manual'
  text: string
  performance: Performance
}

export type Turn =
  | { status: 'replied', heard: string, startedAtMs: number, heardAtMs: number, reply: Reply }
  | { status: 'dropped', reason: 'stale' | 'empty' | 'too-long' }
  | { status: 'disconnected', reason: 'offline' | 'timeout' | 'failed' }

export interface Options {
  engines: Engines
  /** The service session this conversation belongs to. Another session's events and times are never taken. */
  sessionId: string
  /** That session's monotonic clock in milliseconds, the one SpeechEvent uses. */
  now: () => number
  /** The character: one sentence with the name, age, first-person pronoun, way of speaking and likes. */
  card?: string
  allowed?: Allowed
  timeoutMs?: number
  /** The exchanges kept as history. */
  turns?: number
  id?: () => string
}

export const defaultCard = '名前はソウル、年齢は十九歳、一人称はわたし、口調はやわらかいくだけた口調、好きなものは歌とおしゃべり。'

export function readCard(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 500 || /[\p{Cc}\p{Cf}]/u.test(input)) return undefined
  return input.trim() || undefined
}

const late = Symbol('late')
const cancelled = Symbol('cancelled')

export class Conversation {
  #options
  #epoch = 0
  #link: 'up' | 'down' = 'up'
  #exchanges: { utteranceId: string, user: string, assistant: string, spoken: boolean }[] = []
  #utterances = new Map<string, 'queued' | 'speaking'>()
  #tail: Promise<unknown> = Promise.resolve()
  #release = () => {}

  constructor(options: Options) {
    this.#options = { card: defaultCard, allowed: everything, timeoutMs: 20000, turns: 4, id: () => crypto.randomUUID(), ...options }
  }

  get card() { return this.#options.card }
  setCard(card: string | undefined) { this.#options.card = card ?? defaultCard }

  get epoch() { return this.#epoch }
  /** 'down' after an engine failed or timed out: turns answer 'disconnected' until `resume`, and `say` keeps working. */
  get link() { return this.#link }

  history(): Message[] {
    return this.#exchanges.slice(-this.#options.turns).flatMap(({ user, assistant }) =>
      [{ role: 'user' as const, content: user }, { role: 'assistant' as const, content: assistant }])
  }

  /**
   * A comment or recognized text, or 16 kHz PCM to recognize first. Turns run one at a time, in the order heard. `epoch`
   * is the one in which it was asked for, and it is dropped once that has passed.
   */
  hear(input: string | Int16Array, epoch = this.#epoch): Promise<Turn> {
    const startedAtMs = this.#options.now()
    const turn = this.#tail.then(() => this.#turn(input, epoch, startedAtMs))
    this.#tail = turn
    return turn
  }

  /** A line the operator wrote, spoken without the engines and kept out of the history. */
  say(text: string, performance: Partial<Performance> = {}): Reply | null {
    const line = clean(text)
    return line ? this.#emit('manual', line, permit(performance, this.#options.allowed)) : null
  }

  /** The operator continues with the AI after a disconnection. The history is as it was. */
  resume() {
    this.#link = 'up'
  }

  /** Stops everything said or being prepared so far. The event is for the speech side. */
  interrupt(): SpeechEvent {
    const event = { kind: 'cancelAll', epoch: this.#epoch + 1, atMs: this.#options.now() } as const
    this.onSpeech(event, this.#options.sessionId)
    return event
  }

  /**
   * What the speech side of `sessionId` reports. False for an event to ignore: another session, an older generation, an
   * utterance that was cancelled or never came from here, a second start, or an end without a start. A cancelled
   * exchange leaves the history unless it was spoken to its end.
   */
  onSpeech(event: SpeechEvent, sessionId: string): boolean {
    if (sessionId !== this.#options.sessionId || !acceptsSpeech(this.#epoch, event)) return false
    if (event.kind === 'cancelAll') {
      this.#epoch = event.epoch
      this.#release()
      this.#utterances.clear()
      this.#exchanges = this.#exchanges.filter(exchange => exchange.spoken)
      return true
    }
    const state = this.#utterances.get(event.utteranceId)
    if (state !== (event.kind === 'start' ? 'queued' : 'speaking')) return false
    if (event.kind === 'start') this.#utterances.set(event.utteranceId, 'speaking')
    else {
      this.#utterances.delete(event.utteranceId)
      const exchange = this.#exchanges.find(exchange => exchange.utteranceId === event.utteranceId)
      if (exchange) exchange.spoken = true
      // Older ones make room only now. Until its end this one could still be cancelled, and they would be missing.
      const spoken = this.#exchanges.filter(exchange => exchange.spoken).slice(-this.#options.turns)
      this.#exchanges = this.#exchanges.filter(exchange => !exchange.spoken || spoken.includes(exchange))
    }
    return true
  }

  /**
   * The speech side could not make this utterance. Nobody heard it, so it alone leaves the history. False once it has
   * started or is unknown.
   */
  drop(utteranceId: string): boolean {
    if (this.#utterances.get(utteranceId) !== 'queued') return false
    this.#utterances.delete(utteranceId)
    this.#exchanges = this.#exchanges.filter(exchange => exchange.utteranceId !== utteranceId)
    return true
  }

  async #turn(input: string | Int16Array, epoch: number, startedAtMs: number): Promise<Turn> {
    const { engines, now, card, allowed } = this.#options
    const stale = { status: 'dropped', reason: 'stale' } as const
    let over = false
    const wanted = () => !over && epoch === this.#epoch
    if (!wanted()) return stale
    if (this.#link === 'down') return { status: 'disconnected', reason: 'offline' }
    try {
      let heard = input
      if (typeof heard !== 'string') {
        if (!heard.length) return { status: 'dropped', reason: 'empty' }
        if (heard.length > maxSamples) return { status: 'dropped', reason: 'too-long' }
        if (!engines.recognize) throw new Error('no recognizer')
        heard = await this.#within(engines.recognize(heard, wanted))
        if (!wanted()) return stale
      }
      heard = clean(heard)
      if (!heard) return { status: 'dropped', reason: 'empty' }
      const heardAtMs = now()
      const answer = await this.#within(engines.reply(card, [...this.history(), { role: 'user', content: heard }], wanted))
      if (!wanted()) return stale
      const { text, performance } = select(answer, allowed)
      if (!text) return { status: 'dropped', reason: 'empty' }
      const reply = this.#emit('ai', text, performance)
      this.#exchanges = [...this.#exchanges, { utteranceId: reply.utteranceId, user: heard, assistant: text, spoken: false }]
      return { status: 'replied', heard, startedAtMs, heardAtMs, reply }
    } catch (error) {
      if (error === cancelled) return stale
      this.#link = 'down'
      return { status: 'disconnected', reason: error === late ? 'timeout' : 'failed' }
    } finally {
      over = true
    }
  }

  #emit(source: Reply['source'], text: string, performance: Performance): Reply {
    const { sessionId, id, now } = this.#options
    const reply = { sessionId, utteranceId: id(), epoch: this.#epoch, atMs: now(), source, text, performance }
    this.#utterances.set(reply.utteranceId, 'queued')
    return reply
  }

  // One turn runs at a time, so a cancellation has one wait to release. The engine's own late answer is never read.
  async #within<T>(work: Promise<T>): Promise<T> {
    let timer
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(reject, this.#options.timeoutMs, late)
        this.#release = () => reject(cancelled)
      })])
    } finally {
      clearTimeout(timer)
    }
  }
}
