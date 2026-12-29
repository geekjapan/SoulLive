import { maxSamples } from './conversation/audio.js'
import { chibi } from './conversation/chibi.js'
import { Conversation, type Reply, type Turn } from './conversation/session.js'
import { steady } from './conversation/steady.js'
import { Refusal, type Live } from './server.js'
import { chibiVoice, type Voice } from './speech/chibi.js'
import { onAxis, wav } from './speech/clip.js'
import { faceBindings, readChannels } from './tracking/face.js'
import { createTracker, type Channels, type Frame } from './tracking/tracker.js'
import { Speech, type Failed, type Refusal as Refused, type Synthesize } from './speech/queue.js'

/** What became of the voice of a reply: its audio is ready, it could not be made, or it was not taken. */
export type Voiced = 'ready' | 'cancelled' | Failed['reason'] | Refused

/** The outputs load the audio in this time. Later than that they start late. */
const leadMs = 300
const frameMs = 1000 / 60

export interface Options {
  /** The folder of the chibi-runtime package, and one laid out as the Hugging Face repositories are. */
  runtime: string
  models: string
  timeoutMs?: number
}

/** Joins the conversation to the service. The operator's requests come in here, and all speech goes out in one order. */
export function connect(live: Live, { runtime, models, timeoutMs }: Options) {
  const { sessionId, now } = live
  const engines = steady(() => chibi(runtime, models))
  const conversation = new Conversation({ sessionId, now, engines, ...timeoutMs && { timeoutMs } })
  const stopListening = live.onSpeech(packet => {
    if (packet.kind === 'cancelAll') engines.abandon()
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
  const speech = new Speech({ sessionId, now, synthesize, leadMs, ...timeoutMs && { timeoutMs } })
  const lines = new Map<string, { text: string, settle: (voiced: Voiced) => void }>()
  speech.attach({
    event(event) {
      if (event.kind === 'cancelAll') {
        for (const { settle } of lines.values()) settle('cancelled')
        lines.clear()
      }
      const said = event.kind === 'start' ? { caption: lines.get(event.utteranceId)!.text, audioId: event.utteranceId } : {}
      if (event.kind === 'end') lines.delete(event.utteranceId)
      if (!live.publishSpeech(sessionId, { ...event, ...said })) console.error('発話の順序が合いません。', event)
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

  const tracker = createTracker()
  let neutral: Channels = {}
  /** The model that the tracker is bound to, and the last sample that it has not seen. */
  let bound: string | undefined
  let sample: Frame | undefined
  // The mouth follows the voice frame by frame. The epoch and the utterance keep a late frame from another line.
  const frames = setInterval(() => {
    const frame = speech.update()
    const model = live.snapshot().actor?.model
    if (!model) return
    if (bound !== model.id) {
      tracker.bind(faceBindings(model.rig, neutral))
      bound = model.id
    }
    // Also without a sample: only time tells that a face is gone.
    const tracking = tracker.update(now(), sample)
    sample = undefined
    live.perform(model.id, { tracking }, frame ? { ...frame, value: onAxis(model.rig.mouth, frame.mouth) } : undefined)
  }, frameMs)
  const channelsIn = (channels: unknown) => {
    const known = readChannels(channels)
    if (!known) throw new Refusal(400)
    return known
  }

  async function hear(input: string | Int16Array): Promise<Turn & { voice?: Voiced }> {
    // Asking again is how the operator goes on after a failure. The history is still there.
    if (conversation.link === 'down') conversation.resume()
    const turn = await conversation.hear(input)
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
  live.handle('/talk', 4096, async body => hear(textOf(body)))
  live.handle('/hear', maxSamples * 2, async body => {
    if (body.length % 2) throw new Refusal(400)
    return hear(new Int16Array(new Uint8Array(body).buffer))
  })
  live.handle('/say', 4096, async body => {
    const reply = conversation.say(textOf(body))
    if (!reply) throw new Refusal(400)
    return { ...reply, voice: await speak(reply) }
  })
  live.handle('/track', 512, async body => {
    const { channels, ageMs } = JSON.parse(body.toString())
    if (!(ageMs >= 0 && ageMs < 60000)) throw new Refusal(400)
    // Requests can overtake each other, and an older face must not replace a newer one.
    const next = { atMs: now() - ageMs, channels: channelsIn(channels) }
    if (!sample || next.atMs > sample.atMs) sample = next
  })
  live.handle('/track/neutral', 512, async body => {
    neutral = channelsIn(JSON.parse(body.toString()).channels)
    bound = undefined
  })
  live.handle('/stop', 256, async () => {
    speech.cancelAll()
  })

  return {
    conversation,
    close() {
      clearInterval(frames)
      speech.cancelAll()
      stopListening()
      engines.close()
      void voice?.then(voice => voice.close(), () => {})
    }
  }
}
