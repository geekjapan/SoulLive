import type { Mode } from './contract.js'
import { maxSamples } from './conversation/audio.js'
import { chibi } from './conversation/chibi.js'
import { Conversation, defaultCard, readCard, type Reply, type Turn } from './conversation/session.js'
import { steady } from './conversation/steady.js'
import { createActor } from './performance/act.js'
import { createIdle } from './performance/idle.js'
import { Refusal, type Live } from './server.js'
import type { SettingsStore } from './settings.js'
import { chibiVoice, type Voice } from './speech/chibi.js'
import { onAxis, wav } from './speech/clip.js'
import { Speech, type Failed, type Refusal as Refused, type Synthesize } from './speech/queue.js'
import { defaultTuning, faceBindings, readChannels, readTuning, type FaceTuning } from './tracking/face.js'
import { createTracker, type Channels, type Frame as TrackingFrame } from './tracking/tracker.js'

/** What became of the voice of a reply: its audio is ready, it could not be made, or it was not taken. */
export type Voiced = 'ready' | 'cancelled' | Failed['reason'] | Refused

const frameMs = 1000 / 60
/** How many control pages are known at a time. The one that asked for nothing for longest gives way to a new one. */
const maxPages = 1024

export interface Options {
  /** The folder of the chibi-runtime package, and one laid out as the Hugging Face repositories are. */
  runtime: string
  models: string
  timeoutMs?: number
  settings?: SettingsStore
}

/** Joins the conversation to the service. The operator's requests come in here, and all speech goes out in one order. */
export function connect(live: Live, { runtime, models, timeoutMs, settings }: Options) {
  const { sessionId, now } = live
  const engines = steady(() => chibi(runtime, models))
  const conversation = new Conversation({ sessionId, now, engines, ...timeoutMs && { timeoutMs } })
  const stopListening = live.onSpeech(packet => {
    conversation.onSpeech(packet, packet.sessionId)
  })

  let voice: Promise<Voice> | undefined
  const synthesize: Synthesize = async (text, signal) => {
    voice ??= chibiVoice(runtime, models)
    // A voice that could not be opened is tried again with the next line. An open one repairs itself.
    voice.catch(() => { voice = undefined })
    return (await voice).synthesize(text, signal)
  }
  // Every start, end and cancellation of the session begins here.
  const speech = new Speech({
    sessionId, now, synthesize, ...timeoutMs && { timeoutMs },
    begin: ({ utteranceId, epoch }, notBeforeMs) =>
      live.begin({ sessionId, epoch, utteranceId, audioId: utteranceId }, notBeforeMs)
  })
  const actor = createActor()
  const idler = createIdle()
  const tracker = createTracker()
  const restored = settings?.load()
  let card = restored?.card
  conversation.setCard(card)
  let neutral: Channels = restored ? { ...restored.neutral } : {}
  let tuning: FaceTuning = restored
    ? { sensitivity: restored.tuning.sensitivity, inverted: { ...restored.tuning.inverted } }
    : { sensitivity: defaultTuning.sensitivity, inverted: {} }
  if (restored && restored.mode !== live.snapshot().mode) live.setMode(restored.mode)
  const persistSettings = (nextCard: string | null = card ?? null) => {
    return settings?.save({
      version: 1,
      mode: live.snapshot().mode,
      tuning: { sensitivity: tuning.sensitivity, inverted: { ...tuning.inverted } },
      neutral: { ...neutral },
      ...nextCard !== null && { card: nextCard }
    })
  }
  const stopModeListening = live.onMode(() => { persistSettings() })
  let tuningVersion = 0
  const tuningSeq = new Map<string, number>()
  const currentTuning = () => ({ sessionId, sensitivity: tuning.sensitivity, inverted: { ...tuning.inverted }, version: tuningVersion })
  live.controlEvent('tuning', currentTuning())
  let boundModel: string | undefined
  let rebind = false
  let lastMode: Mode | undefined
  let sample: TrackingFrame | undefined
  const lines = new Map<string, { text: string, settle: (voiced: Voiced) => void }>()
  function applyTick(frame: ReturnType<Speech['update']>) {
    const snap = live.snapshot()
    const model = snap.actor?.model
    if (!model) {
      boundModel = undefined
      rebind = false
      lastMode = undefined
      tracker.clear()
      actor.reset()
      return
    }
    if (boundModel !== model.id) {
      tracker.bind(faceBindings(model.rig, neutral, tuning), false)
      actor.reset()
      boundModel = model.id
      rebind = false
    } else if (rebind) {
      tracker.bind(faceBindings(model.rig, neutral, tuning), true)
      rebind = false
    }
    if (lastMode !== snap.mode) {
      if (snap.mode !== 'tracking') {
        tracker.clear()
        sample = undefined
      }
      if (snap.mode !== 'ai') actor.reset()
      lastMode = snap.mode
    }
    const t = now()
    const idle = snap.mode === 'manual' ? {} : idler.update(t, model.rig)
    const { values: ai, carry } = actor.updateSpeech(t, model.rig, snap.mode === 'ai' ? frame ?? undefined : undefined)
    const fallback = { ...idle, ...ai }
    // Every tick updates tracking even without a sample so elapsed time handles face-loss return.
    const tracking = tracker.update(t, snap.mode === 'tracking' ? sample : undefined, fallback)
    sample = undefined
    const mouth = model.rig.mouth
    live.perform(model.id, { tracking, ai, idle },
      frame ? { ...frame, value: mouth && onAxis(mouth, frame.mouth) } : undefined, carry)
  }
  speech.attach({
    event(event) {
      if (event.kind === 'cancelAll') {
        actor.reset()
        for (const { settle } of lines.values()) settle('cancelled')
        lines.clear()
      }
      const said = event.kind === 'start' ? { caption: lines.get(event.utteranceId)!.text, audioId: event.utteranceId } : {}
      if (event.kind === 'end') lines.delete(event.utteranceId)
      if (!live.publishSpeech(sessionId, { ...event, ...said })) console.error('発話の順序が合いません。', event)
      if (event.kind === 'cancelAll') applyTick(null)
    },
    reserved({ utteranceId, epoch }) {
      live.reserve({ sessionId, epoch, utteranceId, audioId: utteranceId })
      lines.get(utteranceId)?.settle('ready')
    },
    failed: ({ utteranceId, reason }) => drop(utteranceId, reason)
  })
  live.serveAudio(audioId => {
    const track = speech.audio(audioId)
    return track && wav(track)
  })
  /** Only this line goes. The ones before and after it are still spoken. */
  function drop(utteranceId: string, voiced: Voiced) {
    conversation.drop(utteranceId)
    lines.get(utteranceId)?.settle(voiced)
    lines.delete(utteranceId)
  }
  const speak = (reply: Reply) => new Promise<Voiced>(settle => {
    lines.set(reply.utteranceId, { text: reply.text, settle })
    const refused = speech.add(reply)
    if (refused) drop(reply.utteranceId, refused)
  })

  // The mouth, tracking, AI performance, and idle breathing/blinking resolve per part at 60 Hz.
  const frames = setInterval(() => applyTick(speech.update()), frameMs)
  const channelsIn = (channels: unknown) => {
    const known = readChannels(channels)
    if (!known) throw new Refusal(400)
    return known
  }

  async function hear(input: string | Int16Array, epoch: number): Promise<Turn & { voice?: Voiced }> {
    // Asking again is how the operator goes on after a failure. The history is still there.
    if (conversation.link === 'down') conversation.resume()
    const turn = await conversation.hear(input, epoch)
    if (turn.status === 'replied') return { ...turn, voice: await speak(turn.reply) }
    // The worker may still be busy with the answer that came too late.
    if (turn.status === 'disconnected' && turn.reason === 'timeout') engines.restart()
    return turn
  }
  const textOf = (body: Buffer) => {
    const { text } = JSON.parse(body.toString())
    if (typeof text !== 'string') throw new Refusal(400)
    return text
  }
  /**
   * How often each control page has pressed stop, as far as anything that arrived from it tells. A page is only in here
   * from the moment it was given its number. One that is not any more, or was numbered by an earlier start of the
   * service, can no longer tell what it sent before a stop, so nothing it asks for is spoken.
   */
  const stops = new Map<number, number>()
  let issued = 0
  live.handle('/page', 256, async read => {
    await read()
    stops.set(++issued, 0)
    if (stops.size > maxPages) stops.delete(stops.keys().next().value!)
    return { page: `${sessionId}.${issued}`, epoch: conversation.epoch }
  })
  /** The last stop, and the last one that came from another page than that. Only a known page has a number. */
  let last = { page: 0, epoch: 0 }, other = last
  function stop(page = 0) {
    speech.cancelAll()
    if (last.page !== page) other = last
    last = { page, epoch: conversation.epoch }
  }
  /**
   * Every request and every stop says from which page it comes, how often stop had been pressed there, itself included,
   * and which epoch the page knew of. The browser may use a connection for each and lets some of them wait, so they arrive
   * in any order. Whatever tells of a new stop brings that stop into force at once, and the stop itself then finds nothing
   * left to do. Returns the epoch the request belongs to, which from here on alone decides whether it is wanted, or
   * undefined when it was sent before a stop: one of its own page by the count, and one of another page by the epoch.
   */
  function admit(from: string | undefined) {
    const [, session, digits, pressed, epoch] = from?.match(/^([0-9a-f-]{36})\.(\d{1,15})\.(\d{1,9})\.(\d{1,15})$/) ?? []
    if (!session) throw new Refusal(400)
    const page = Number(digits), count = Number(pressed)
    const known = session === sessionId ? stops.get(page) : undefined
    if (known === undefined) throw new Refusal(410)
    // The order of the map is the order of the last use, not that of the numbers.
    stops.delete(page)
    stops.set(page, Math.max(known, count))
    const elsewhere = last.page === page ? other : last
    const early = count < known || Number(epoch) < elsewhere.epoch
    if (count > known) stop(page)
    return early ? undefined : conversation.epoch
  }
  /** Answers a request unless everything was stopped after it was sent, also while its body was still on the way. */
  function accept(path: string, limit: number, answer: (body: Buffer, epoch: number) => Promise<object>, stopped: object) {
    live.handle(path, limit, async (read, from) => {
      const epoch = admit(from)
      const body = await read()
      return epoch === conversation.epoch ? answer(body, epoch) : stopped
    })
  }
  // Control-only: a read or edit always goes through the authenticated POST gate.
  live.handle('/persona', 4096, async read => {
    const change: unknown = JSON.parse((await read()).toString())
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Refusal(400)
    const keys = Object.keys(change)
    if (keys.length) {
      if (keys.length !== 1 || !('card' in change)) throw new Refusal(400)
      const next = readCard(change.card)
      if (change.card !== null && next === undefined) throw new Refusal(400)
      if (persistSettings(next ?? null) === false) throw new Refusal(500)
      card = next
      conversation.setCard(card)
    }
    return { card: conversation.card, defaultCard, customized: card !== undefined }
  })
  const stale: Turn = { status: 'dropped', reason: 'stale' }
  accept('/talk', 4096, async (body, epoch) => hear(textOf(body), epoch), stale)
  accept('/hear', maxSamples * 2, async (body, epoch) => {
    if (body.length % 2) throw new Refusal(400)
    return hear(new Int16Array(new Uint8Array(body).buffer), epoch)
  }, stale)
  accept('/say', 4096, async body => {
    const reply = conversation.say(textOf(body))
    if (!reply) throw new Refusal(400)
    return { ...reply, voice: await speak(reply) }
  }, { voice: 'stale' satisfies Voiced })
  live.handle('/stop', 256, async (read, from) => {
    // Silence waits for nothing: not for the body, and not for a page that is known. Only a known one can tell that its
    // stop is in force already.
    try {
      admit(from)
    } catch {
      stop()
    }
    // The body is read like every other, for its size and to leave the connection usable.
    await read()
  })
  live.handle('/track', 512, async read => {
    const arrivedMs = now()
    const { channels, ageMs } = JSON.parse((await read()).toString())
    if (!(ageMs >= 0 && ageMs < 60000)) throw new Refusal(400)
    // Requests can overtake each other; an older capture must not replace a newer one.
    const next = { atMs: arrivedMs - ageMs, channels: channelsIn(channels) }
    if (!sample || next.atMs > sample.atMs) sample = next
  })
  live.handle('/track/neutral', 512, async read => {
    neutral = channelsIn(JSON.parse((await read()).toString()).channels)
    rebind = true
    persistSettings()
  })
  live.handle('/track/tuning', 512, async (read, from) => {
    const parsed = readTuning(JSON.parse((await read()).toString()))
    if (!parsed) throw new Refusal(400)
    if (parsed.sensitivity === undefined && parsed.inverted === undefined) return currentTuning()
    if (parsed.seq !== undefined) {
      const key = parsed.client ?? (from?.split('.').slice(0, 2).join('.') || 'default')
      const known = tuningSeq.get(key) ?? 0
      if (parsed.seq <= known) return currentTuning()
      tuningSeq.delete(key)
      tuningSeq.set(key, parsed.seq)
      if (tuningSeq.size > maxPages) tuningSeq.delete(tuningSeq.keys().next().value!)
    }
    tuning = {
      sensitivity: parsed.sensitivity ?? tuning.sensitivity,
      inverted: parsed.inverted ? { ...tuning.inverted, ...parsed.inverted } : tuning.inverted
    }
    tuningVersion++
    rebind = true
    persistSettings()
    const next = currentTuning()
    live.controlEvent('tuning', next)
    return next
  })

  return {
    conversation,
    close() {
      clearInterval(frames)
      speech.cancelAll()
      stopListening()
      stopModeListening()
      engines.close()
      void voice?.then(voice => voice.close(), () => {})
    }
  }
}
