import { start } from './server.js'

const live = await start()
console.log('操作用 URL（共有禁止）', live.control)
console.log('OBS ブラウザソース', live.output)
