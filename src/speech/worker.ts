import { parentPort, workerData } from 'node:worker_threads'
import { pinned } from './chibi.js'
import type { Clip } from './clip.js'

const { root, base } = workerData as { root: string, base: string }
// A failed load ends the worker, which the other side takes as the answer.
const speaker = await import(new URL('js/tts.mjs', root).href).then(tts => tts.load(pinned.tts, { base }))

parentPort!.on('message', (text: string) => {
  let clip: Clip | null = null
  try {
    if (text) {
      const pieces: { text: string, samples: number }[] = []
      const { audio, sampleRate } = speaker.speak(text, {
        voice: pinned.voice,
        durations({ sentence, frames }: { sentence: string, frames: number[] }) {
          const ms = frames.reduce((sum, count) => sum + count, 0) * speaker.frameMs
          pieces.push({ text: sentence, samples: Math.round(ms * speaker.sampleRate / 1000) })
          return frames
        }
      }) as { audio: Float32Array, sampleRate: number }
      clip = { samples: Int16Array.from(audio, sample => Math.round(sample * 32767)), sampleRate, pieces }
    }
  } catch {}
  parentPort!.postMessage(clip)
})
