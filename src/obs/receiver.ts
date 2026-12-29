import type { SpeechEvent } from '../contract.js'

/** The part of a Snapshot that places speech: the session, its clock when this was sent, and what was issued. */
export interface Session {
  sessionId: string
  sentAtMs: number
  speech: { epoch: number, seq: number }
}
/** Text that replaces the previous one atMs after the start of its utterance. */
export interface Caption { atMs: number, text: string }

interface Id { utteranceId: string, epoch: number }
type Start = Extract<SpeechEvent, { kind: 'start' }>
/**
 * A speech event as the service delivers it, when it is due. seq increases by one per event within a session.
 * caption covers the whole utterance and captions, when present, replaces it.
 */
export type Packet = { sessionId: string, seq: number } & (
  | Exclude<SpeechEvent, Start>
  | Start & { audioId?: string, caption?: string, captions?: readonly Caption[] }
)
/** Tells that the audio of a coming utterance can be loaded. audioId is an opaque name for `load`, never a path. */
export interface Reserved extends Id { sessionId: string, audioId: string }

/** blocked: the browser does not let the page sound. elsewhere: another page has the voice. late: nothing is left. */
export type Refusal = 'blocked' | 'elsewhere' | 'late'
export interface Played { lagMs: number, skippedMs: number }
/** Sounds at most one thing at a time. */
export interface Voice<Sound> {
  decode(data: ArrayBuffer): Promise<Sound>
  /** atMs is when it should be heard, on the clock of `now`. */
  play(sound: Sound, atMs: number): Played | Refusal
  stop(): void
}

export type Notice = Id & ({ kind: 'playing' } & Played | { kind: 'silent', reason: Refusal | 'failed' })

export interface Options<Sound> {
  voice: Voice<Sound>
  /** An empty string clears the caption. */
  caption: (text: string) => void
  load: (audioId: string, signal: AbortSignal) => Promise<ArrayBuffer>
  /** The page's monotonic clock in milliseconds. */
  now: () => number
  notify?: (notice: Notice) => void
}

interface Loading<Sound> { control: AbortController, sound: Promise<Sound> }
/** offsetMs stays what it was at the start, so a better estimate does not shorten the end. */
interface Utterance extends Id {
  loading?: { control: AbortController }
  timers: NodeJS.Timeout[]
  offsetMs: number
  lagMs: number
}

/**
 * Plays and captions what one output page is told, on the session's clock. Only an utterance that starts while the
 * page is connected and shown is taken. Losing either drops it, and nothing brings it back.
 */
export class Receiver<Sound> {
  #options
  #session: { id: string, epoch: number, seq: number, offsetMs: number, joinedAtMs: number } | undefined
  #connected = false
  #shown = true
  /** The utterances of this generation that have started. Older generations are refused anyway. */
  #seen = new Set<string>()
  #reserved = new Map<string, Loading<Sound>>()
  #active: Utterance | undefined

  constructor(options: Options<Sound>) {
    this.#options = options
  }

  /** Call for every Snapshot, as soon as it arrives. */
  sync({ sessionId, sentAtMs, speech: { epoch, seq } }: Session) {
    // The delay of the quickest delivery so far is the closest estimate of the distance between the clocks.
    const offsetMs = this.#options.now() - sentAtMs
    const known = this.#session?.id === sessionId ? this.#session : undefined
    if (!known) {
      this.#clear()
      this.#session = { id: sessionId, epoch, seq, offsetMs, joinedAtMs: sentAtMs }
    } else {
      known.offsetMs = Math.min(known.offsetMs, offsetMs)
      if (!this.#connected) known.joinedAtMs = sentAtMs
      if (seq > known.seq) {
        // An event was missed, so nobody knows whether the utterance still goes on.
        known.seq = seq
        this.#drop()
      }
      if (epoch > known.epoch) this.#cancel(epoch)
    }
    this.#connected = true
  }

  /** Call when the connection is lost or replaced. A cancellation could no longer arrive, so everything stops. */
  disconnect() {
    this.#connected = false
    this.#drop()
    this.#unload()
  }

  /** Whether the page is on air. */
  show(shown: boolean) {
    if (shown === this.#shown) return
    this.#shown = shown
    if (!shown) this.#drop()
    else if (this.#session) this.#session.joinedAtMs = this.#options.now() - this.#session.offsetMs
  }

  /** Optional. An utterance that was not reserved is loaded when it starts. */
  reserve({ sessionId, epoch, utteranceId, audioId }: Reserved) {
    const session = this.#session
    if (!this.#connected || sessionId !== session?.id || epoch !== session.epoch || this.#seen.has(utteranceId) ||
        this.#reserved.has(utteranceId)) return
    this.#reserved.set(utteranceId, this.#load(audioId))
  }

  receive(packet: Packet) {
    const session = this.#session
    if (!this.#connected || packet.sessionId !== session?.id || !(packet.seq > session.seq) ||
        !(packet.epoch >= session.epoch)) return
    session.seq = packet.seq
    // A newer generation proves a cancellation, even if its cancelAll never arrived.
    if (packet.epoch > session.epoch) this.#cancel(packet.epoch)
    if (packet.kind === 'start') this.#start(packet, session)
    if (packet.kind === 'end') {
      const ended = this.#active
      // A voice that began late is late to finish too.
      if (ended?.utteranceId === packet.utteranceId) this.#at(ended, packet.atMs + ended.lagMs, () => this.#drop())
    }
  }

  #start({ utteranceId, epoch, atMs, audioId, caption = '', captions = [{ atMs: 0, text: caption }] }:
      Extract<Packet, { kind: 'start' }>, { joinedAtMs, offsetMs }: { joinedAtMs: number, offsetMs: number }) {
    const reserved = this.#reserved.get(utteranceId)
    this.#reserved.delete(utteranceId)
    const repeated = this.#seen.has(utteranceId)
    this.#seen.add(utteranceId)
    if (repeated || !this.#shown || !(atMs >= joinedAtMs)) return reserved?.control.abort()
    this.#drop()
    const loading = reserved ?? (audioId === undefined ? undefined : this.#load(audioId))
    const utterance = this.#active = { utteranceId, epoch, loading, timers: [], offsetMs, lagMs: 0 }
    for (const { atMs: after, text } of captions) {
      this.#at(utterance, atMs + after, () => this.#options.caption(text))
    }
    if (loading) void this.#play(utterance, atMs, loading.sound)
  }

  async #play(utterance: Utterance, atMs: number, loading: Promise<Sound>) {
    const { utteranceId, epoch } = utterance
    let result: Played | Refusal | 'failed'
    try {
      const sound = await loading
      if (this.#active !== utterance) return
      result = this.#options.voice.play(sound, atMs + utterance.offsetMs)
    } catch {
      if (this.#active !== utterance) return
      result = 'failed'
    }
    if (typeof result === 'string') {
      this.#options.notify?.({ kind: 'silent', utteranceId, epoch, reason: result })
    } else {
      utterance.lagMs = result.lagMs
      this.#options.notify?.({ kind: 'playing', utteranceId, epoch, ...result })
    }
  }

  #load(audioId: string): Loading<Sound> {
    const control = new AbortController()
    const { load, voice } = this.#options
    const sound = load(audioId, control.signal).then(data => voice.decode(data))
    // The failure is told when the utterance starts.
    sound.catch(() => {})
    return { control, sound }
  }

  /** Runs at a time of the session's clock unless the utterance is dropped before. */
  #at({ timers, offsetMs }: Utterance, sessionMs: number, run: () => void) {
    const wait = sessionMs + offsetMs - this.#options.now()
    if (wait > 0) timers.push(setTimeout(run, wait))
    else run()
  }

  #cancel(epoch: number) {
    this.#session!.epoch = epoch
    this.#clear()
  }

  #clear() {
    this.#drop()
    this.#unload()
    this.#seen.clear()
  }

  #unload() {
    for (const { control } of this.#reserved.values()) control.abort()
    this.#reserved.clear()
  }

  #drop() {
    const dropped = this.#active
    if (!dropped) return
    this.#active = undefined
    this.#options.voice.stop()
    this.#options.caption('')
    dropped.timers.forEach(clearTimeout)
    dropped.loading?.control.abort()
  }
}
