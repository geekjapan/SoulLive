import type { OutputSpeech } from '../contract.js'
import { Receiver, type Began } from './receiver.js'
import { leaseMs } from './turn.js'
import { PageVoice } from './voice.js'

export interface PageOptions {
  /** Where the caption goes, over the model. Not the element whose children the model view replaces. */
  parent: HTMLElement
  load: (audioId: string, signal: AbortSignal) => Promise<ArrayBuffer>
  /** Asks the service for the voice. Resolves with whether the page may sound. */
  ask: (state: { count: number, sound: 'on' | 'off', ability: string }, signal: AbortSignal) => Promise<boolean>
  began: (answer: Began) => Promise<boolean>
  speechPose?: (speech?: OutputSpeech) => void
}

const askEveryMs = 500
/** The page that has to give the voice away says so as soon as it is silent. */
const pollMs = 10

/** Adds the voice and the caption to a read-only output page, and returns what its connection has to feed. */
export function openOutput({ parent, load, ask, began, speechPose }: PageOptions) {
  const line = document.createElement('p')
  line.className = 'caption'
  line.hidden = true
  parent.append(line)
  const voice = new PageVoice()
  const receiver = new Receiver({
    voice, load, began, speechPose,
    now: () => performance.now(),
    caption(text) {
      line.textContent = text
      line.hidden = !text
    }
  })

  // OBS hides the page of a source that no scene shows, and tells separately whether it is in the program.
  let active = true
  let shown = true
  let next: NodeJS.Timeout | undefined
  let count = 0
  let asking = false
  let again = false
  /** A call that came while another was asking and may not get lost. It is passed on to the next request, only once. */
  let retryAgain = false
  /** How often the page left the air. What it was allowed before is over, however soon it comes back. */
  let left = 0
  /** Asks one request at a time, so that an answer is never older than the state it changes. */
  async function askVoice(retryOnError = false) {
    clearTimeout(next)
    if (leaving) return
    if (asking) {
      again = true
      if (retryOnError) retryAgain = true
      return
    }
    asking = true
    again = false
    retryAgain = false
    const sentAtMs = performance.now(), leftBefore = left
    let granted: boolean | undefined
    try {
      granted = await ask({ count: ++count, sound: voice.sounding ? 'on' : 'off', ability: shown ? voice.ability : 'hidden' },
        AbortSignal.timeout(leaseMs / 2))
    } catch {
      // No answer is no refusal. The permission that is held runs out by itself.
      if (retryOnError) again = true
    }
    if (leaving) {
      asking = false
      return
    }
    if (leftBefore !== left) again = true
    else if (granted === false || !shown) voice.hold()
    else if (granted) voice.hold(sentAtMs + leaseMs)
    asking = false
    const nextRetry = again && retryAgain
    retryAgain = false
    const dueMs = performance.now() + (again ? 0 : askEveryMs), ending = voice.ending
    const wait = () => {
      const leftMs = dueMs - performance.now()
      if (leftMs <= 0 || ending && !voice.sounding) void askVoice(nextRetry)
      else next = setTimeout(wait, ending ? Math.min(leftMs, pollMs) : leftMs)
    }
    wait()
  }
  function update() {
    shown = active && !document.hidden
    receiver.show(shown)
    if (shown) void askVoice()
    else leave()
  }
  let leaving = false
  /**
   * A page that closes may only learn that it is hidden, and nothing of it runs later. So it is silent now and says so.
   * One that cannot tell says nothing. If it stays open, it goes on asking and tells as soon as it can.
   */
  function leave(ending = false) {
    if (ending && leaving) return
    clearTimeout(next)
    if (ending) {
      leaving = true
      shown = false
      receiver.show(false)
    }
    left++
    const silent = voice.finish()
    if (!ending && !leaving) {
      void askVoice(silent)
      return
    }
    if (!silent) return
    void ask({ count: ++count, sound: 'off', ability: 'hidden' }, AbortSignal.timeout(leaseMs)).catch(() => {})
  }
  document.addEventListener('visibilitychange', update)
  window.addEventListener('obsSourceActiveChanged', event => {
    active = (event as CustomEvent<{ active: boolean }>).detail.active
    update()
  })
  document.addEventListener('click', () => voice.wake())
  // What ends without this leaves everyone silent, because nobody can tell whether it is.
  window.addEventListener('pagehide', () => leave(true))
  // A page restored from the browser's back-forward cache resumes asking for the voice.
  window.addEventListener('pageshow', event => {
    if (!(event as PageTransitionEvent).persisted && !leaving) return
    leaving = false
    update()
  })
  update()
  return { receiver, askVoice }
}
