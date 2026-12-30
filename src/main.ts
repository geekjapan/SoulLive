import { access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { connect } from './live.js'
import { fileMemory } from './obs/memory.js'
import { start } from './server.js'
import { fileSettings } from './settings.js'

const models = process.env.SOULLIVE_MODELS ?? '.runtime/chibi'
// The output that may still sound, for the next start. Its browser can stand still while this service ends.
const live = await start(undefined, undefined, fileMemory('.runtime/voice-holder'))
// Closing the terminal ends the service too. The browser may be closed afterwards, and then nobody could tell that it is silent.
let joined: ReturnType<typeof connect> | undefined
let ending = false
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, async () => {
  if (ending) return
  ending = true
  joined?.close()
  await live.silence()
  live.close()
  process.exit()
})
joined = connect(live, {
  runtime: fileURLToPath(new URL('..', import.meta.resolve('chibi-runtime'))),
  models,
  settings: fileSettings('.runtime/settings.json')
})
await access(models).catch(() => console.log('会話用のモデルがありません。使う場合は npm run models で取得してください。'))
console.log('操作用 URL（共有禁止）', live.control)
console.log('OBS ブラウザソース', live.output)
