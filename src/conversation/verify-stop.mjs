// npm run verify:stop
// What the control page does with a stop while requests are on their way. The models are stand-ins, so only the order,
// the connections of the browser, what the operator reads and when the sound ends count. Needs a sound output, which may
// be a virtual one.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '../../dist/src/live.js'
import { open, until } from '../../tools/browser.mjs'
import { watch } from '../obs/probe.mjs'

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
  speak: text => ({ audio: Float32Array.from({ length: text.startsWith('長い') ? 240000 : 2400 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 })
})`)

const session = await open()
const { live } = session
const joined = connect(live, { runtime, models: runtime })
const captions = []
live.onSpeech(packet => { if (packet.kind === 'start') captions.push(packet.caption) })
const wait = '返答を待っています…', stale = '停止したため、この返答は使いません。'

/** A control page. Pages of one context share the connections of the browser, as its tabs do. */
async function desk(context) {
  context ??= await session.browser.newContext({ viewport: { width: 1080, height: 720 } })
  context.setDefaultTimeout(15000)
  const page = await context.newPage()
  page.on('pageerror', error => session.errors.push(error.message))
  const sent = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && ['/talk', '/hear', '/say', '/stop'].includes(path)) {
      sent.push([path, request.headers()['x-control-page']])
    }
  })
  // One route that stays: with the last one gone the browser would let everything pass that is still held.
  const holds = new Map()
  const socket = { broken: false }
  await page.routeWebSocket(url => url.pathname === '/events', async ws => {
    if (socket.broken) return ws.close()
    socket.close = () => ws.close()
    const server = ws.connectToServer()
    ws.onMessage(async message => {
      const { stop, page } = JSON.parse(message)
      if (stop) sent.push(['/stop', page])
      const held = holds.get('/stop')
      holds.delete('/stop')
      if (held) await held({ continue: async () => server.send(message), abort: async () => ws.close() })
      else server.send(message)
    })
  })
  let routed = false
  await page.goto(live.control)
  await until(page, () => document.querySelector('#operator').shadowRoot.querySelector('#link')?.dataset.phase === 'open')
  const send = async (text, button = 'AI に返答させる') => {
    await page.locator('#line').fill(text)
    // A tab behind another one has no frames, for which a real click would wait.
    await page.getByText(button, { exact: true }).dispatchEvent('click')
  }
  return {
    page, sent, send, socket,
    say: text => send(text, 'そのまま話す'),
    /** Returns when it was pressed. */
    stop: () => page.evaluate(() => {
      const at = performance.timeOrigin + performance.now()
      document.querySelector('#operator').shadowRoot.querySelector('.stop').click()
      return at
    }),
    /** What the operator reads about the stop. */
    told: text => until(page, text => document.querySelector('#operator').shadowRoot.querySelector('#live-status').textContent.includes(text), text),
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
  async '8 つのタブがそれぞれ返答を待っていても、どのタブからの停止も 200 ms 未満で消音する'() {
    const listening = await session.browser.newContext({ viewport: { width: 320, height: 320 } })
    await watch(listening)
    const output = await listening.newPage()
    await output.goto(live.output)
    await until(output, () => probe.snapshots && probe.tapped)
    await output.mouse.click(5, 5)
    const context = await session.browser.newContext({ viewport: { width: 1080, height: 720 } })
    const tabs = []
    for (let i = 0; i < 8; i++) tabs.push(await desk(context))
    await tabs[0].page.locator('#voice-output').selectOption({ index: 1 })
    await until(tabs[0].page, () => document.querySelector('#voice-status').textContent.includes('音声を出せます'))
    detail.silentAfterMs = []
    for (const [i, { stop, told }] of tabs.entries()) {
      const before = await output.evaluate(() => probe.sounds.length)
      await tabs[(i + 1) % 8].say('長い声 ' + i)
      await until(output, before => probe.sounds.length > before + 20, before, 15000)
      for (const [k, { send, reads }] of tabs.entries()) {
        await send(`遅い ${i}-${k}`)
        await reads(wait)
      }
      const at = await stop()
      await told('停止しました。')
      for (const { page, status } of tabs) {
        await until(page, wait => !document.querySelector('#talk-status').textContent.includes(wait), wait)
        assert.deepEqual(await status(), [stale])
      }
      await moment()
      // Not only the voice: whatever the page sends to the speakers.
      const last = await output.evaluate(() => probe.traces.at(-1)[1])
      detail.silentAfterMs.push(Math.round(last - at))
      // It has to sound until then, or it would prove nothing.
      assert(last > at - 50, `停止の前に終わっている ${last - at}`)
      assert(last - at < 200, `消音まで ${last - at} ms`)
      // Nothing that was pressed before is heard later, also not what the browser had kept waiting.
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(await output.evaluate(at => probe.traces.filter(([from]) => from > at + 200).length, at), 0)
    }
    assert.deepEqual(captions.filter(text => text.startsWith('遅い ')), [])
    // The worker still goes through what it was busy with at each stop. The next check has to find it free.
    await tabs[0].send('片付け')
    await until(tabs[0].page, () => document.querySelector('#talk-log').textContent.includes('片付けへの返答'), null, 40000)
    // A ninth one opens and speaks as well.
    const next = await desk(context)
    await next.say('9 つ目')
    await next.settled('手動：9 つ目')
  },
  async '停止は、確認できるまで停止済みと言わず、届かない時は次の操作を示す'() {
    const { send, stop, hold, told, reads, status, settled, socket, page } = await desk()
    await send('遅い返答')
    await reads(wait)
    const late = await hold('/stop', 'request')
    const next = epoch() + 1
    await stop()
    await late.reached
    await told('確認を待っています')
    assert.deepEqual(await status(), ['停止を送りました。確認を待っています…'])
    // It takes too long, and then it arrives after all.
    await told('停止を確認できません。声が続いているときは、OBS で')
    await reads('停止を確認できないため、この返答が話されることがあります。')
    assert.equal(epoch(), next - 1)
    await late.release()
    await told('停止しました。')
    assert.equal(epoch(), next)
    assert.deepEqual(await status(), [stale])

    // Without the socket it goes out like every request, once, and without that either it says so.
    socket.broken = true
    socket.close()
    await until(page, () => document.querySelector('#operator').shadowRoot.querySelector('#link').dataset.phase === 'lost')
    await stop()
    await told('停止しました。')
    assert.equal(epoch(), next + 1)
    await say2()
    const gone = await hold('/stop', 'request')
    await send('遅い返答')
    await reads(wait)
    await stop()
    await gone.reached
    await gone.release(true)
    await told('停止を確認できません。声が続いているときは、OBS で')
    await reads('停止を確認できないため')
    assert.equal(epoch(), next + 1)
    async function say2() {
      await send('続き')
      await settled('続きへの返答')
    }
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
      // The last part is the epoch the page knew.
      const page = sent[0][1].replace(/\.0\.\d+$/, '')
      const known = Number(sent[0][1].split('.').at(-1))
      assert.deepEqual(sent, [['/talk', `${page}.0.${known}`], ['/stop', `${page}.1.${known}`], ['/say', `${page}.1.${known + 1}`]])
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
    const { send, stop, hold, status, settled } = await desk()
    const old = await hold('/talk', 'answer')
    await send('古い')
    await old.reached
    // Not what the page says about it, so that an earlier version gets to the check below as well.
    const before = epoch()
    await stop()
    await reaches(before + 1)
    await moment()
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
