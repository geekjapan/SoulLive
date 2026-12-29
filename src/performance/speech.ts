import { acceptsSpeech, type SpeechEvent } from '../contract.js'

export type PerformanceSpeechEvent = SpeechEvent & { sessionId: string }
export interface SpeechMouthSample {
  sessionId: string
  utteranceId: string
  epoch: number
  atMs: number
  value: number
}

export function createSpeechMouth(sessionId: string) {
  let epoch = 0
  let active: Extract<SpeechEvent, { kind: 'start' }> | undefined
  let lastEventAtMs = -1
  const startsAtLastEventTime = new Set<string>()

  function accept(atMs: number, event: PerformanceSpeechEvent) {
    if (event.sessionId !== sessionId || !Number.isSafeInteger(event.epoch)
        || !Number.isFinite(event.atMs) || event.atMs < 0 || event.atMs > atMs
        || !acceptsSpeech(epoch, event)) return

    if (event.kind === 'cancelAll') {
      epoch = event.epoch
      active = undefined
      lastEventAtMs = event.atMs
      startsAtLastEventTime.clear()
      return
    }

    if (event.atMs < lastEventAtMs) return
    if (event.kind === 'end' && event.utteranceId !== active?.utteranceId) return
    if (event.kind === 'start' && (event.utteranceId === active?.utteranceId
      || (event.atMs === lastEventAtMs && startsAtLastEventTime.has(event.utteranceId)))) return

    if (event.atMs > lastEventAtMs) startsAtLastEventTime.clear()
    lastEventAtMs = event.atMs
    if (event.kind === 'start') {
      active = event
      startsAtLastEventTime.add(event.utteranceId)
    } else {
      active = undefined
    }
  }

  return (atMs: number, event?: PerformanceSpeechEvent, sample?: SpeechMouthSample) => {
    if (event) accept(atMs, event)
    if (active && sample?.sessionId === sessionId && sample.epoch === epoch
        && sample.utteranceId === active.utteranceId && sample.atMs >= active.atMs && sample.atMs <= atMs
        && Number.isFinite(sample.value)) return sample.value
  }
}
