import { parentPort, workerData } from 'node:worker_threads'
import { pinned } from './chibi.js'
import type { Message } from './session.js'

type Work =
  | { id: number, kind: 'ready' }
  | { id: number, kind: 'recognize', samples: Int16Array }
  | { id: number, kind: 'reply', card: string, messages: Message[] }

const { root, base } = workerData as { root: string, base: string }
const loading = Promise.all([
  import(new URL('js/asr.mjs', root).href).then(asr => asr.load(pinned.asr, { base })),
  import(new URL('js/llm.mjs', root).href).then(llm => llm.load(pinned.llm, { base, seed: 0 }))
])
loading.catch(() => {})

parentPort!.on('message', async (work: Work) => {
  let text: string | undefined
  try {
    const [recognizer, chat] = await loading
    if (work.kind === 'ready') text = ''
    else if (work.kind === 'recognize') {
      const heard = JSON.parse(recognizer.recognize(work.samples))
      text = String(heard.sel || heard.ctc || '')
    } else text = String(chat.reply(work.card, work.messages, { greedy: true, max: pinned.max }))
  } catch {}
  parentPort!.postMessage({ id: work.id, text })
})
