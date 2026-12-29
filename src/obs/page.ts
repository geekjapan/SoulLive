import { Receiver, type Notice } from './receiver.js'
import { leaseMs } from './turn.js'
import { PageVoice } from './voice.js'

export interface PageOptions {
  /** Where the caption goes, over the model. Not the element whose children the model view replaces. */
  parent: HTMLElement
  load: (audioId: string, signal: AbortSignal) => Promise<ArrayBuffer>
  /** Asks the service for the voice. Resolves with the beginning of the permission, or nothing without one. */
  ask: (state: { count: number, sound: 'on' | 'off', ability: string }, signal: AbortSignal) => Promise<{ sinceMs?: number }>
  notify?: (notice: Notice) => void
}

const askEveryMs = 500

/** Adds the voice and the caption to a read-only output page, and returns what its connection has to feed. */
export function openOutput({ parent, load, ask, notify }: PageOptions) {
  const line = document.createElement('p')
  line.className = 'caption'
  line.hidden = true
  parent.append(line)
  const voice = new PageVoice()
  const receiver = new Receiver({
    voice, load, notify,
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
  /** Asks one request at a time, so that an answer is never older than the state it changes. */
  async function askVoice() {
    clearTimeout(next)
    if (asking) {
      again = true
      return
    }
    asking = true
    again = false
    const sentAtMs = performance.now()
    let granted: { sinceMs?: number } = {}
    try {
      granted = await ask({ count: ++count, sound: voice.soundingMs ? 'on' : 'off', ability: shown ? voice.ability : 'hidden' },
        AbortSignal.timeout(leaseMs / 2))
    } catch {
      // No answer is no refusal. The lease that is held runs out by itself.
      granted = { sinceMs: NaN }
    }
    const { sinceMs } = granted
    if (sinceMs === undefined || !shown) voice.hold(undefined)
    else if (!Number.isNaN(sinceMs)) voice.hold({ sinceMs, untilMs: sentAtMs + leaseMs })
    asking = false
    // The page that has to give the voice away says so as soon as it is silent.
    const quietMs = voice.soundingMs
    next = setTimeout(askVoice, again ? 0 : Math.min(askEveryMs, quietMs || askEveryMs))
  }
  function update() {
    shown = active && !document.hidden
    receiver.show(shown)
    if (shown) void askVoice()
    else leave()
  }
  /** A page that closes may only learn that it is hidden, and nothing of it runs later. So it is silent now and says so. */
  function leave() {
    if (!voice.finish()) return
    ask({ count: ++count, sound: 'off', ability: 'hidden' }, AbortSignal.timeout(leaseMs)).catch(() => {})
  }
  document.addEventListener('visibilitychange', update)
  window.addEventListener('obsSourceActiveChanged', event => {
    active = (event as CustomEvent<{ active: boolean }>).detail.active
    update()
  })
  document.addEventListener('click', () => voice.wake())
  // What ends without this leaves everyone silent, because nobody can tell whether it is.
  window.addEventListener('pagehide', leave)
  update()
  return { receiver, askVoice }
}
