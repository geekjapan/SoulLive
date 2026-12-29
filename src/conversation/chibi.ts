import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { Message } from './session.js'

/** What the adapter loads. The runtime's catalog pins each model's revision, size and SHA-256 and checks them on load. */
export const pinned = { runtime: '0.6.0', asr: 'chibi-asr:int4', llm: 'chibi-llm:int4', max: 48 } as const

export interface Chibi {
  recognize(samples: Int16Array): Promise<string>
  reply(card: string, messages: Message[]): Promise<string>
  /** False once the worker has ended. It does not come back, see steady.ts. */
  alive(): boolean
  close(): Promise<void>
}

/**
 * chibi-asr and chibi-llm on a worker thread, so that inference does not hold up the caller's thread. `runtime` is the
 * folder of the chibi-runtime package and `models` a folder laid out as the Hugging Face repositories are. Both are
 * read from disk and nothing is fetched. Replies are greedy, so the same history gives the same reply.
 */
export async function chibi(runtime: string, models: string): Promise<Chibi> {
  const root = pathToFileURL(runtime.replace(/\/*$/, '/'))
  const { name, version } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  if (name !== 'chibi-runtime' || version !== pinned.runtime) throw new Error(`chibi-runtime ${pinned.runtime} が必要です。`)
  const worker = new Worker(new URL('./worker.js', import.meta.url), {
    name: 'talk',
    workerData: { root: root.href, base: pathToFileURL(models.replace(/\/*$/, '/')).href }
  })
  const waiting = new Map<number, { resolve: (text: string) => void, reject: (error: Error) => void }>()
  let next = 0
  let down: Error | undefined
  const fail = (error: Error) => {
    down = error
    for (const { reject } of waiting.values()) reject(error)
    waiting.clear()
  }
  const ask = (work: object) => new Promise<string>((resolve, reject) => {
    if (down) return reject(down)
    waiting.set(next, { resolve, reject })
    worker.postMessage({ id: next++, ...work })
  })
  worker.on('message', ({ id, text }: { id: number, text?: string }) => {
    const { resolve, reject } = waiting.get(id)!
    waiting.delete(id)
    if (text === undefined) reject(new Error('chibi で処理できません。'))
    else resolve(text)
  })
  worker.on('error', fail)
  worker.on('exit', () => fail(new Error('chibi が終了しました。')))
  try {
    await ask({ kind: 'ready' })
  } catch (error) {
    await worker.terminate()
    throw error
  }
  return {
    recognize: samples => ask({ kind: 'recognize', samples }),
    reply: (card, messages) => ask({ kind: 'reply', card, messages }),
    alive: () => !down,
    async close() { await worker.terminate() }
  }
}
