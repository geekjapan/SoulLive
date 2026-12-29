import { maxSamples } from './conversation/audio.js'
import { chibi } from './conversation/chibi.js'
import { Conversation, type Reply, type Turn } from './conversation/session.js'
import { steady } from './conversation/steady.js'
import { Refusal, type Live } from './server.js'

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
  const stopListening = live.onSpeech(packet => { conversation.onSpeech(packet, packet.sessionId) })

  // Without a voice the text goes out by itself, and counts as spoken.
  function speak({ utteranceId, epoch, text }: Reply) {
    live.publishSpeech(sessionId, { kind: 'start', utteranceId, epoch, atMs: now(), caption: text })
    live.publishSpeech(sessionId, { kind: 'end', utteranceId, epoch, atMs: now() })
  }

  async function hear(input: string | Int16Array): Promise<Turn> {
    // Asking again is how the operator goes on after a failure. The history is still there.
    if (conversation.link === 'down') conversation.resume()
    const turn = await conversation.hear(input)
    if (turn.status === 'replied') speak(turn.reply)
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
    speak(reply)
    return reply
  })
  live.handle('/stop', 256, async () => {
    live.publishSpeech(sessionId, { kind: 'cancelAll', epoch: live.snapshot().speech.epoch + 1, atMs: now() })
  })

  return {
    conversation,
    close() {
      stopListening()
      engines.close()
    }
  }
}
