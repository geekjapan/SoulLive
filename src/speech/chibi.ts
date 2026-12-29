import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { Clip } from './clip.js'
import type { Synthesize } from './queue.js'

/** What the adapter loads. The runtime's catalog pins each model's revision, size and SHA-256 and checks them on load. */
export const pinned = { runtime: '0.6.0', tts: 'chibi-tts:int4', voice: 'mio' } as const

export interface Voice {
  synthesize: Synthesize
  close(): Promise<void>
}

/**
 * chibi-tts on a worker thread. `runtime` is the folder of the chibi-runtime package and `models` a folder laid out as
 * the Hugging Face repositories are. Both are read from disk and nothing is fetched. Synthesis cannot be interrupted, so
 * an abort ends the worker and the next text starts another one. Give it one text at a time.
 */
export async function chibiVoice(runtime: string, models: string): Promise<Voice> {
  const root = pathToFileURL(runtime.replace(/\/*$/, '/'))
  const { name, version } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  if (name !== 'chibi-runtime' || version !== pinned.runtime) throw new Error(`chibi-runtime ${pinned.runtime} が必要です。`)
  const workerData = { root: root.href, base: pathToFileURL(models.replace(/\/*$/, '/')).href }
  let worker: Worker | undefined
  let closed = false

  function open() {
    const opened = new Worker(new URL('./worker.js', import.meta.url), { name: 'voice', workerData })
    // An error is followed by the exit, also while nothing is asked.
    return opened.on('error', () => {}).on('exit', () => { if (worker === opened) worker = undefined })
  }
  // An empty text only loads the models.
  function ask(text: string, signal?: AbortSignal) {
    return new Promise<Clip | null>((resolve, reject) => {
      if (closed || signal?.aborted) return reject(new Error('chibi を使えません。'))
      const current = worker ??= open()
      const settle = () => {
        current.off('message', answer).off('exit', drop)
        signal?.removeEventListener('abort', drop)
      }
      const answer = (clip: Clip | null) => {
        settle()
        resolve(clip)
      }
      const drop = () => {
        settle()
        if (worker === current) worker = undefined
        void current.terminate()
        reject(new Error('chibi で読み上げられません。'))
      }
      current.on('message', answer).on('exit', drop)
      signal?.addEventListener('abort', drop, { once: true })
      current.postMessage(text)
    })
  }

  await ask('')
  return {
    async synthesize(text, signal) {
      const clip = await ask(text, signal)
      if (!clip) throw new Error('chibi で読み上げられません。')
      return clip
    },
    async close() {
      closed = true
      await worker?.terminate()
    }
  }
}
