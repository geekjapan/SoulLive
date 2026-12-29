import type { Chibi } from './chibi.js'
import type { Engines } from './session.js'

export interface Steady extends Required<Engines> {
  /** Nobody waits for what was asked so far. It is not asked again if its worker ends. */
  abandon(): void
  /** Ends the current worker, also when it is busy with an answer nobody waits for. The next request opens another. */
  restart(): void
  close(): void
}

/**
 * Engines that outlive their worker. One that has ended is opened again and gets the same request once more, so the
 * conversation keeps its session and its history. When opening fails the request fails, and the next one tries again.
 * The conversation waits for one request at a time, so nobody waits for a request once there is a newer one.
 */
export function steady(open: () => Promise<Chibi>): Steady {
  let current: Promise<Chibi> | undefined
  let closed = false
  let latest = 0
  /** Workers that restart ended on purpose, together with what they were busy with. */
  const ended = new WeakSet<Promise<Chibi>>()
  async function use(work: (chibi: Chibi) => Promise<string>, id = ++latest, again = true): Promise<string> {
    if (closed) throw new Error('chibi を終了しました。')
    const opened = current ??= open()
    let chibi: Chibi | undefined
    try {
      chibi = await opened
      return await work(chibi)
    } catch (error) {
      if (chibi?.alive() || ended.has(opened)) throw error
      // Another request on the same worker may have replaced it already.
      if (current === opened) current = undefined
      if (id !== latest) throw error
      if (!chibi || !again) throw error
    }
    return use(work, id, false)
  }
  function restart() {
    if (current) ended.add(current)
    void current?.then(chibi => chibi.close(), () => {})
    current = undefined
  }
  return {
    recognize: samples => use(chibi => chibi.recognize(samples)),
    reply: (card, messages) => use(chibi => chibi.reply(card, messages)),
    abandon() { latest++ },
    restart,
    close() {
      closed = true
      restart()
    }
  }
}
