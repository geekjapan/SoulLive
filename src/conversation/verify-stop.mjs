// npm run verify:stop
// What the control page does with a stop while requests are on their way. The models are stand-ins, so only the order,
// the connections of the browser and what the operator reads count. Nothing has to be heard here.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '../../dist/src/live.js'
import { open, until } from '../../tools/browser.mjs'

const slowMs = 3000
const runtime = await mkdtemp(join(tmpdir(), 'soullive-stop-'))
await mkdir(join(runtime, 'js'))
await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
await writeFile(join(runtime, 'js/asr.mjs'), `export const load = async () => ({ recognize: () => JSON.stringify({ sel: '音声' }) })`)
await writeFile(join(runtime, 'js/llm.mjs'), `export const load = async () => ({
  reply(card, messages) {
    const { content } = messages.at(-1)
    const end = Date.now() + (content.startsWith('遅い') ? ${slowMs} : 0)
    while (Date.now() < end) {}
    return content + 'への返答'
  }
})`)
await writeFile(join(runtime, 'js/tts.mjs'), `export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak: () => ({ audio: Float32Array.from({ length: 2400 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 })
})`)

const session = await open()
const { live } = session
const joined = connect(live, { runtime, models: runtime })
const captions = []
live.onSpeech(packet => { if (packet.kind === 'start') captions.push(packet.caption) })
const wait = '返答を待っています…', stale = '停止したため、この返答は使いません。'

async function desk() {
  const page = await session.desk()
  const sent = []
  page.on('request', request => {
    if (request.method() === 'POST' && !request.url().endsWith('/page')) sent.push([new URL(request.url()).pathname, request.headers()['x-control-page']])
  })
  // One route that stays: with the last one gone the browser would let everything pass that is still held.
  const holds = new Map()
  let routed = false
  const send = async (text, button = 'AI に返答させる') => {
    await page.locator('#line').fill(text)
    await page.getByText(button, { exact: true }).click()
  }
  return {
    page, sent, send,
    say: text => send(text, 'そのまま話す'),
    stop: () => page.getByText('発話を停止').click(),
    /** What the operator reads, line by line. */
    status: () => page.locator('#talk-status').evaluate(status =>
      [...status.childNodes].map(({ textContent }) => textContent).filter(Boolean)),
    reads: text => until(page, text => document.querySelector('#talk-status').textContent.includes(text), text),
    settled: text => until(page, text => document.querySelector('#talk-log').textContent.includes(text) &&
      !document.querySelector('#talk-status').textContent, text),
    /** Holds the next request to path, or its answer, until it is let go. */
    async hold(path, part) {
      const [gate, reached, over] = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
      holds.set(path, async route => {
        const response = part === 'answer' ? await route.fetch() : undefined
        reached.resolve()
        const broken = await gate.promise
        // The page may have given it up meanwhile.
        await (broken ? route.abort() : response ? route.fulfill({ response }) : route.continue()).catch(() => {})
        over.resolve()
      })
      if (!routed) {
        routed = true
        await page.route(url => ['/page', '/talk', '/say', '/stop'].includes(url.pathname), route => {
          const { pathname } = new URL(route.request().url())
          const held = holds.get(pathname)
          holds.delete(pathname)
          return held ? held(route) : route.continue()
        })
      }
      return { reached: reached.promise, async release(broken) { gate.resolve(broken); await over.promise } }
    }
  }
}
const epoch = () => live.snapshot().speech.epoch
const moment = () => new Promise(resolve => setTimeout(resolve, 200))
async function reaches(next) {
  for (const end = performance.now() + 15000; epoch() < next;) {
    assert(performance.now() < end, '停止が届かない')
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

const detail = {}
const checks = {
  async '返答待ちが接続を使い切っていても、停止は返答を待たずに届く'() {
    const { page, send, stop, status, reads, settled } = await desk()
    await send('準備')
    await settled('準備への返答')
    for (let count = 1; count <= 8; count++) await send('遅い' + count)
    await reads(wait)
    const before = epoch(), began = performance.now()
    await stop()
    await reaches(before + 1)
    detail.stopMs = Math.round(performance.now() - began)
    assert(detail.stopMs < 1000, `停止が届くまで ${detail.stopMs} ms`)
    assert.deepEqual(await status(), [stale])
    await send('次')
    await until(page, () => document.querySelector('#talk-log').textContent.includes('次への返答') &&
      !document.querySelector('#talk-status').textContent, null, 15000)
    assert.deepEqual(captions.filter(text => text.startsWith('遅い')), [])
  },
  async '停止を何度目に押した後の依頼かを、画面ごとの番号とともに送る'() {
    const [one, other] = [await desk(), await desk()]
    for (const { send, stop, say, settled } of [one, other]) {
      await send('一')
      await settled('一への返答')
      const next = epoch() + 1
      await stop()
      await reaches(next)
      await say('二')
      await settled('手動：二')
    }
    const pages = [one, other].map(({ sent }) => {
      const page = sent[0][1].replace(/\.0$/, '')
      assert.deepEqual(sent, [['/talk', page + '.0'], ['/stop', page + '.1'], ['/say', page + '.1']])
      return page
    })
    assert.notEqual(pages[0], pages[1])
  },
  async '番号がまだ届かなくても停止はすぐに効き、停止より前の依頼は送らず、後の依頼は届いてから送る'() {
    const { page, sent, say, stop, hold, reads, settled } = await desk()
    const number = await hold('/page', 'answer')
    await page.reload()
    await number.reached
    sent.length = 0
    await say('番号の前')
    await reads(wait)
    const next = epoch() + 1
    await stop()
    await reaches(next)
    await reads(stale)
    await say('番号の後')
    await moment()
    assert.deepEqual(sent, [['/stop', undefined]])
    await number.release()
    await settled('手動：番号の後')
    assert.deepEqual(sent.map(([path]) => path), ['/stop', '/say'])
    assert.equal(epoch(), next)
  },
  async '上限で外れた画面は再読込を案内し、停止は効き、再読込の後は話せる'() {
    const { page, say, stop, reads, settled } = await desk()
    await say('外れる前')
    await settled('手動：外れる前')
    const { origin, hash } = new URL(live.control)
    for (let count = 0; count < 1024; count++) {
      const { status } = await fetch(origin + '/page', { method: 'POST', headers: { Origin: origin, 'X-Control-Key': hash.slice(1) }, body: '{}' })
      assert.equal(status, 200)
    }
    await say('外れた後')
    await reads('画面を再読み込みしてから')
    const next = epoch() + 1
    await stop()
    await reaches(next)
    await page.reload()
    await say('開き直した後')
    await settled('手動：開き直した後')
    assert(!captions.includes('外れた後'))
  },
  async '停止より前の送信が後から届いても話さず、後の送信は停止より先に届いても話す'() {
    const { send, say, stop, hold, settled } = await desk()
    for (const [path, ask] of [['/talk', send], ['/say', say]]) {
      const early = await hold(path, 'request')
      await ask('前' + path)
      await early.reached
      const next = epoch() + 1
      await stop()
      await reaches(next)
      await early.release()
      const late = await hold('/stop', 'request')
      await stop()
      await late.reached
      await ask('後' + path)
      await settled('後' + path)
      assert.equal(epoch(), next + 1)
      await late.release()
      await moment()
      assert.equal(epoch(), next + 1)
      while (!captions.some(text => text.startsWith('後' + path))) await moment()
      assert.deepEqual(captions.filter(text => text.startsWith('前')), [])
    }
  },
  async '同じ画面で停止した依頼の遅い応答は、次の依頼の待機を変えない'() {
    const { send, stop, hold, status, reads, settled } = await desk()
    const old = await hold('/talk', 'answer')
    await send('古い')
    await old.reached
    await stop()
    await reads(stale)
    const next = await hold('/talk', 'answer')
    await send('新しい')
    await next.reached
    assert.deepEqual(await status(), [wait])
    await old.release()
    await moment()
    assert.deepEqual(await status(), [wait])
    await next.release()
    await settled('新しいへの返答')
  },
  async '別の画面が停止した依頼の遅い応答は、次の依頼の待機もエラーも消さない'() {
    const [one, other] = [await desk(), await desk()]
    const { send, hold, status, reads } = one
    for (const broken of [false, true]) {
      // The answer that the service gives after the stop is the one that is late.
      const old = await hold('/talk', 'answer')
      await send('遅い依頼')
      await moment()
      const before = epoch()
      await other.stop()
      await reaches(before + 1)
      await old.reached
      const next = await hold('/talk', 'request')
      await send('新しい')
      await next.reached
      if (broken) {
        await next.release(true)
        await reads('サービスに接続できません')
        await old.release()
        await reads(stale)
        assert.match((await status()).join('\n'), /サービスに接続できません/)
      } else {
        await old.release()
        await reads(stale)
        assert.deepEqual(await status(), [stale, wait])
        await next.release()
        await until(one.page, () => document.querySelector('#talk-log').textContent.includes('新しいへの返答'))
        assert.deepEqual(await status(), [stale])
      }
    }
  }
}

const results = {}
try {
  for (const [name, run] of Object.entries(checks)) {
    if (process.argv[2] && !name.includes(process.argv[2])) continue
    results[name] = await run().then(() => 'ok', error => String(error.stack).replaceAll('\n', ' ').slice(0, 900))
    for (const context of session.browser.contexts()) await context.close()
  }
  assert.deepEqual(session.errors, [])
} finally {
  joined.close()
  await session.close()
  await rm(runtime, { recursive: true })
}
console.log(JSON.stringify({ ...detail, ...results }, null, 2))
assert(Object.values(results).every(result => result === 'ok'))
