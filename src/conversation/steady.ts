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
 */
export function steady(open: () => Promise<Chibi>): Steady {
  let current: Promise<Chibi> | undefined
  let closed = false
  async function use(work: (chibi: Chibi) => Promise<string>, again = true): Promise<string> {
    if (closed) throw new Error('chibi を終了しました。')
    const opened = current ??= open()
    let chibi: Chibi | undefined
    try {
      chibi = await opened
      return await work(chibi)
    } catch (error) {
      // After a restart nobody waits for this request any more.
      if (chibi?.alive() || current !== opened) throw error
      current = undefined
      if (!chibi || !again) throw error
    }
    return use(work, false)
  }
  function restart() {
    void current?.then(chibi => chibi.close(), () => {})
    current = undefined
  }
  return {
    recognize: samples => use(chibi => chibi.recognize(samples)),
    reply: (card, messages) => use(chibi => chibi.reply(card, messages)),
    restart,
    close() {
      closed = true
      restart()
    }
  }
}
