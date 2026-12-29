import type { Chibi } from './chibi.js'
import type { Engines } from './session.js'

export interface Steady extends Required<Engines> {
  /** Ends the current worker, also when it is busy with an answer nobody waits for. The next request opens another. */
  restart(): void
  close(): void
}

/**
 * Engines that outlive their worker. One that has ended is opened again and gets the same request once more, so the
 * conversation keeps its session and its history. When opening fails the request fails, and the next one tries again.
 * A request that is no longer wanted opens no worker and is given to none. Only the conversation knows which are.
 */
export function steady(open: () => Promise<Chibi>): Steady {
  let current: Promise<Chibi> | undefined
  let closed = false
  /** Workers that restart ended on purpose, together with what they were busy with. */
  const ended = new WeakSet<Promise<Chibi>>()
  async function use(work: (chibi: Chibi) => Promise<string>, wanted: () => boolean, again = true): Promise<string> {
    // Asked before a worker is opened for the request, and again before it runs, because opening takes a while.
    const check = () => {
      if (closed) throw new Error('chibi を終了しました。')
      if (!wanted()) throw new Error('この依頼は、もう待たれていません。')
    }
    check()
    const opened = current ??= open()
    let chibi: Chibi | undefined
    try {
      chibi = await opened
      check()
      return await work(chibi)
    } catch (error) {
      if (chibi?.alive() || ended.has(opened)) throw error
      // Another request on the same worker may have replaced it already.
      if (current === opened) current = undefined
      if (!chibi || !again) throw error
    }
    return use(work, wanted, false)
  }
  function restart() {
    if (current) ended.add(current)
    void current?.then(chibi => chibi.close(), () => {})
    current = undefined
  }
  return {
    recognize: (samples, wanted) => use(chibi => chibi.recognize(samples), wanted),
    reply: (card, messages, wanted) => use(chibi => chibi.reply(card, messages), wanted),
    restart,
    close() {
      closed = true
      restart()
    }
  }
}
