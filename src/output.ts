import type { Reserved, Snapshot, SpeechPacket } from './contract.js'
import { openOutput } from './obs/page.js'

// Only the output page loads this. view.ts has the one subscription and passes on what arrives.
let client = ''
let sessionId = ''
const { receiver, askVoice } = openOutput({
  parent: document.body,
  async load(audioId, signal) {
    const response = await fetch('/audio/' + encodeURIComponent(audioId), { signal })
    if (!response.ok) throw Error('音声を読めません。')
    return response.arrayBuffer()
  },
  async ask({ count, sound, ability }, signal) {
    if (!sessionId) return {}
    const response = await fetch(`/voice?client=${client}&session=${sessionId}&count=${count}&sound=${sound}&state=${ability}`,
      { signal, keepalive: true })
    // keepalive lets the last request of a closing page arrive. A page the service does not know has no permission.
    return response.ok ? response.json() : {}
  },
  notify(notice) {
    if (notice.kind === 'silent' && notice.reason !== 'elsewhere') console.warn('この発話の音声を出せませんでした。', notice.reason)
  }
})
const on = <T>(name: string, run: (detail: T) => void) =>
  window.addEventListener(name, event => run((event as CustomEvent<T>).detail))
// The operator's list has the same number. The title shows it also while the page itself stands still.
const label = document.createElement('p')
label.className = 'number'
label.hidden = true
document.body.append(label)
let hide: NodeJS.Timeout | undefined
on<{ id: string, number: number }>('client', ({ id, number }) => {
  client = id
  document.title = label.textContent = `SoulLive 出力 ${number}`
})
on('number', () => {
  clearTimeout(hide)
  label.hidden = false
  hide = setTimeout(() => { label.hidden = true }, 5000)
})
on<Snapshot>('snapshot', snapshot => {
  receiver.sync(snapshot)
  if (sessionId === snapshot.sessionId) return
  sessionId = snapshot.sessionId
  void askVoice()
})
on<SpeechPacket>('speech', packet => receiver.receive(packet))
on<Reserved>('reserve', reserved => receiver.reserve(reserved))
on('voice', () => void askVoice())
on('disconnect', () => receiver.disconnect())
