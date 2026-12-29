import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { connect } from './live.js'
import { start } from './server.js'

const models = process.env.SOULLIVE_MODELS ?? '.runtime/chibi'
// The output that may still sound, for the next start. Its browser can stand still while this service ends.
const holder = '.runtime/voice-holder'
const live = await start(undefined, undefined, {
  load: () => existsSync(holder) ? readFileSync(holder, 'utf8') : undefined,
  save: id => id ? writeFileSync(holder, id) : rmSync(holder, { force: true })
})
connect(live, { runtime: fileURLToPath(new URL('..', import.meta.resolve('chibi-runtime'))), models })
await access(models).catch(() => console.log('会話用のモデルがありません。使う場合は npm run models で取得してください。'))
console.log('操作用 URL（共有禁止）', live.control)
console.log('OBS ブラウザソース', live.output)
