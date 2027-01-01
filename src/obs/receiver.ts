import type { Begin, Missed, Reserved, SpeechEvent, OutputSpeech, SpeechIdentity } from '../contract.js'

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
export interface Playing {
  /** When its first sample is heard, on the clock of `now`. */
  atMs: number
  stop(): void
}
/** The way to the speakers. */
export interface Voice<Sound> {
  decode(data: ArrayBuffer): Promise<Sound>
  /**
   * Plays all of the sound as soon as the device can, but not before earliestMs, on the clock of `now`. Returns nothing
   * while the page may not sound, or the way to the listener is not open yet.
   */
  play(sound: Sound, earliestMs: number): Playing | undefined
  /** Ends whatever is heard, not only what `play` returned. */
  quiet(): void
}

export type Began = Id & ({ atMs: number } | { missed: Missed })

export interface Options<Sound> {
  voice: Voice<Sound>
  /** An empty string clears the caption. */
  caption: (text: string) => void
  /** The accepted start when it is due, or undefined when that page gives it up. */
  speechPose?: (speech?: OutputSpeech) => void
  load: (audioId: string, signal: AbortSignal) => Promise<ArrayBuffer>
  /** The page's monotonic clock in milliseconds. */
  now: () => number
  /** Answers a `begin`, with the time on the session's clock. Resolves with false when the others go on without the voice. */
  began: (answer: Began) => Promise<boolean>
}

interface Loading<Sound> { control: AbortController, sound: Promise<Sound> }
/** offsetMs stays what it was at the start, so a better estimate does not shorten the end. */
interface Utterance extends Id {
  timers: NodeJS.Timeout[]
  offsetMs: number
  started?: OutputSpeech
}
/** The page may not be able to sound yet when it is asked to begin. */
const retryMs = 20

/**
 * Plays and captions what one output page is told, on the session's clock. The voice comes first: this page says when it
 * is heard, and the service starts the captions of all pages and the mouth for that time. Only what begins while the page
 * is connected and shown is taken. Losing either drops it, and nothing brings it back.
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
  #ending: SpeechIdentity | undefined
  /** What was begun: sounding, or due after the one that sounds. */
  #voices = new Map<string, { playing: Playing, offsetMs: number, end?: NodeJS.Timeout }>()
  #begun = new Set<string>()
  /** Incremented whenever the page leaves the air so an in-flight load cannot play after returning. */
  #leaves = 0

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
    if (!shown) {
      this.#leaves++
      this.#drop()
      for (const [utteranceId, { control }] of this.#reserved) {
        if (this.#begun.has(utteranceId)) control.abort()
      }
    } else if (this.#session) this.#session.joinedAtMs = this.#options.now() - this.#session.offsetMs
  }

  /** How many utterances it keeps audio for. */
  get kept() { return this.#reserved.size + this.#voices.size }

  /** Optional. An utterance that was not reserved is loaded when it has to begin. */
  reserve({ sessionId, epoch, utteranceId, audioId }: Reserved) {
    const session = this.#session
    if (!this.#connected || sessionId !== session?.id || epoch !== session.epoch || this.#begun.has(utteranceId) ||
        this.#reserved.has(utteranceId)) return
    this.#reserved.set(utteranceId, this.#load(audioId))
  }

  /** Gets the audio ready, however long that takes, and only then fixes the start. */
  async begin({ sessionId, epoch, utteranceId, audioId, notBeforeMs, untilMs }: Begin) {
    const session = this.#session
    if (!this.#connected || sessionId !== session?.id || epoch !== session.epoch || this.#begun.has(utteranceId)) return
    this.#begun.add(utteranceId)
    const { offsetMs } = session
    const { voice, now, began } = this.#options
    const leaves = this.#leaves
    if (!this.#shown) {
      this.#unload(utteranceId)
      return void began({ utteranceId, epoch, missed: 'late' })
    }
    const loading = this.#reserved.get(utteranceId) ?? this.#load(audioId)
    this.#reserved.set(utteranceId, loading)
    let playing: Playing | undefined
    let missed: Missed = 'late'
    try {
      const sound = await loading.sound
      while (this.#shown && this.#leaves === leaves && this.#reserved.get(utteranceId) === loading && now() < untilMs + offsetMs) {
        playing = voice.play(sound, notBeforeMs + offsetMs)
        if (playing) break
        await new Promise(resolve => setTimeout(resolve, retryMs))
      }
    } catch {
      if (this.#leaves === leaves) missed = 'failed'
    }
    // Cancelled or disconnected meanwhile.
    if (this.#reserved.get(utteranceId) !== loading) return
    this.#reserved.delete(utteranceId)
    if (!playing) return void began({ utteranceId, epoch, missed })
    this.#voices.set(utteranceId, { playing, offsetMs })
    if (!await began({ utteranceId, epoch, atMs: playing.atMs - offsetMs })) this.#silence(utteranceId)
  }

  receive(packet: Packet) {
    const session = this.#session
    if (!this.#connected || packet.sessionId !== session?.id || !(packet.seq > session.seq) ||
        !(packet.epoch >= session.epoch)) return
    session.seq = packet.seq
    // A newer generation proves a cancellation, even if its cancelAll never arrived.
    if (packet.epoch > session.epoch) this.#cancel(packet.epoch)
    // Whoever was to sound it has begun by now. An end that follows a lost start says the same.
    if (packet.kind !== 'cancelAll') this.#unload(packet.utteranceId)
    if (packet.kind === 'start') this.#start(packet, session)
    if (packet.kind === 'end') {
      const voice = this.#voices.get(packet.utteranceId)
      if (voice) {
        clearTimeout(voice.end)
        const wait = packet.atMs + voice.offsetMs - this.#options.now()
        if (wait > 0) voice.end = setTimeout(() => this.#silence(packet.utteranceId), wait)
        else this.#silence(packet.utteranceId)
      }
      const ended = this.#active
      if (ended?.utteranceId === packet.utteranceId) {
        if (ended.started) {
          const { sessionId, utteranceId, epoch } = ended.started
          this.#ending = { sessionId, utteranceId, epoch }
        }
        this.#at(ended, packet.atMs, () => this.#clearActive(true))
      }
    }
  }

  #start({ utteranceId, epoch, atMs, caption = '', captions = [{ atMs: 0, text: caption }] }:
      Extract<Packet, { kind: 'start' }>, { id: sessionId, joinedAtMs, offsetMs }: { id: string, joinedAtMs: number, offsetMs: number }) {
    const repeated = this.#seen.has(utteranceId)
    this.#seen.add(utteranceId)
    if (repeated || !this.#shown || !(atMs >= joinedAtMs)) return
    if (this.#active) {
      const ended = this.#active.utteranceId === this.#ending?.utteranceId
      if (!ended) this.#ending = undefined
      this.#clearActive(ended)
    }
    // What is seen goes by the same estimate of the clock as the voice, so neither runs ahead of the other.
    const utterance: Utterance = this.#active = { utteranceId, epoch, timers: [], offsetMs: this.#voices.get(utteranceId)?.offsetMs ?? offsetMs }
    for (const { atMs: after, text } of captions) {
      this.#at(utterance, atMs + after, () => this.#options.caption(text))
    }
    this.#at(utterance, atMs, () => {
      const previous = this.#ending
      this.#ending = undefined
      utterance.started = { sessionId, utteranceId, epoch, ...previous && { previous } }
      this.#options.speechPose?.(utterance.started)
    })
  }

  #load(audioId: string): Loading<Sound> {
    const control = new AbortController()
    const { load, voice } = this.#options
    const sound = load(audioId, control.signal).then(data => voice.decode(data))
    // The failure is told when the utterance has to begin.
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
    this.#begun.clear()
  }

  /** Gives up what was not begun, or only one of it. */
  #unload(only?: string) {
    for (const [utteranceId, { control }] of this.#reserved) if (only === undefined || only === utteranceId) {
      control.abort()
      this.#reserved.delete(utteranceId)
    }
  }

  #silence(utteranceId: string) {
    const voice = this.#voices.get(utteranceId)
    if (!voice) return
    clearTimeout(voice.end)
    voice.playing.stop()
    this.#voices.delete(utteranceId)
  }

  #clearActive(ending = false) {
    const active = this.#active
    if (!active) return
    active.timers.forEach(clearTimeout)
    this.#active = undefined
    this.#options.caption('')
    if (ending && active.started) {
      const { sessionId, utteranceId, epoch } = active.started
      this.#ending = { sessionId, utteranceId, epoch }
      this.#options.speechPose?.({ ...active.started, ending: true })
    } else this.#options.speechPose?.()
  }

  /** Ends everything that is heard, seen or due. */
  #drop() {
    this.#ending = undefined
    for (const voice of this.#voices.values()) clearTimeout(voice.end)
    this.#options.voice.quiet()
    this.#voices.clear()
    if (this.#active) this.#clearActive()
    else this.#options.speechPose?.()
  }
}
