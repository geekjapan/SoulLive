import { Receiver, type Notice } from './receiver.js'
import { PageVoice } from './voice.js'

export interface PageOptions {
  /** Where the caption goes, over the model. Not the element whose children the model view replaces. */
  parent: HTMLElement
  load: (audioId: string, signal: AbortSignal) => Promise<ArrayBuffer>
  notify?: (notice: Notice) => void
}

/** Adds the voice and the caption to a read-only output page, and returns what its connection has to feed. */
export function openOutput({ parent, load, notify }: PageOptions) {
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
  function update() {
    const shown = active && !document.hidden
    receiver.show(shown)
    if (shown) voice.claim()
    else voice.release()
  }
  document.addEventListener('visibilitychange', update)
  window.addEventListener('obsSourceActiveChanged', event => {
    active = (event as CustomEvent<{ active: boolean }>).detail.active
    update()
  })
  update()
  return receiver
}
