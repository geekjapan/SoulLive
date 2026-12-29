// npm run verify:voice -- MODEL.inx RESULT_DIR switch|broken
// One voice in the whole service: four outputs in three Firefox profiles run at once while the operator switches,
// connections break and processes stop or die. Each browser plays into its own channel of one PulseAudio sink, so a
// single recording shows on one clock which output sounded when. Needs PulseAudio with the sinks out1 to out3, whose
// sound arrives in channels 1 to 3 of the source all.monitor. See docs/verification.md.
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { firefox } from 'playwright'
import { start } from '../../dist/src/server.js'
import { guardMs, leaseMs } from '../../dist/src/obs/turn.js'
import { choose, until } from '../../tools/browser.mjs'
import { record, runs, speaker, wall, watch } from './probe.mjs'

const [model, folder, part] = process.argv.slice(2)
if (part !== 'switch' && part !== 'broken') throw Error('npm run verify:voice -- MODEL.inx RESULT_DIR switch|broken')
await mkdir(folder, { recursive: true })
const live = await start(0, 0)
const origin = new URL(live.control).origin

/** Stands between the outputs of the first browser and the service. While cut it keeps connections and moves nothing. */
const link = { cut: false, open: new Set(), streams: new Set() }
const proxy = createServer((req, res) => {
  link.open.add(res)
  res.on('close', () => link.open.delete(res))
  if (link.cut) return
  const { host } = new URL(live.output)
  const onward = request(live.output.slice(0, -1) + req.url, { headers: { ...req.headers, host } }, reply => {
    res.writeHead(reply.statusCode, reply.headers)
    res.flushHeaders()
    reply.on('data', chunk => { if (!link.cut) res.write(chunk) })
    reply.on('end', () => { if (!link.cut) res.end() })
    reply.on('error', () => res.destroy())
    if (req.url === '/events') {
      link.streams.add(res)
      res.on('close', () => { link.streams.delete(res); reply.destroy() })
    }
  })
  onward.on('error', () => res.destroy())
  onward.end()
})
proxy.listen(0, '127.0.0.1')
await once(proxy, 'listening')
const viaProxy = `http://127.0.0.1:${proxy.address().port}/`

const servers = []
async function browser(sink) {
  const server = await firefox.launchServer({ headless: false, env: { ...process.env, PULSE_SINK: sink } })
  servers.push(server)
  const connected = await firefox.connect(server.wsEndpoint())
  // Playwright starts each browser as a process group of its own.
  const signal = name => process.kill(-server.process().pid, name)
  const errors = []
  return {
    signal, errors, version: connected.version(),
    async open(url) {
      const context = await connected.newContext({ viewport: { width: 400, height: 400 }, deviceScaleFactor: 1 })
      context.setDefaultTimeout(10000)
      await watch(context)
      const page = await context.newPage()
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(url)
      return page
    }
  }
}

const { said, say, speak, cancel } = speaker(live)

const checks = []
const note = (name, value = {}) => {
  checks.push({ name, at: wall(), ...value })
  console.error(name, JSON.stringify(value))
}
let failure
const stop = await record('all.monitor', 3, folder + '/outputs.wav')
try {
  const [A, B, C] = await Promise.all(['out1', 'out2', 'out3'].map(browser))
  const desk = await C.open(live.control)
  assert.equal(await choose(desk, model), '')
  const ready = page => until(page, () => probe.snapshots && probe.tapped && document.querySelector('canvas'), null, 20000)
  // The numbers follow this order.
  const pages = []
  for (const [where, url] of [[A, viaProxy], [A, viaProxy], [B, live.output], [C, live.output]]) {
    pages.push(await where.open(url))
    await ready(pages.at(-1))
  }
  const [a1, a2, b, c] = pages
  const state = () => desk.locator('#voice-status').innerText()
  const states = { ready: '音声を出せます', waiting: '切り替え中', blocked: 'クリックしてください', lost: '通信できません', none: '音声を出す配信画面がありません' }
  const reaches = async (name, timeout) => {
    await until(desk, ([text, output]) => probe.voice?.output === output &&
      document.querySelector('#voice-status').textContent.includes(text), [states[name], chosen], timeout)
    return wall()
  }
  /** The operator's own list. Returns when it was chosen. */
  let chosen = null
  async function select(number) {
    const at = wall()
    chosen = number
    await desk.locator('#voice-output').selectOption(number === null ? '' : String(number))
    return at
  }
  const captionOf = (page, text) => until(page, text => document.querySelector('.caption').checkVisibility() &&
    document.querySelector('.caption').textContent === text, text)
  /** Picture, caption and manual control go on in these pages. */
  let mouth = 0
  async function alive(where, text) {
    mouth = mouth ? 0 : 1
    // Its window may be covered, where Playwright would wait for a frame before it clicks.
    await desk.locator(`[data-action=${mouth ? 'max' : 'min'}]`).dispatchEvent('click')
    await Promise.all(where.map(page => until(page, value => Number(document.querySelector('canvas').dataset.mouth) === value, mouth)))
    if (text) await Promise.all(where.map(page => captionOf(page, text)))
  }

  let one
  if (part === 'switch') {
    assert.deepEqual(await desk.locator('#voice-output option').allInnerTexts(),
      ['担当なし（音声を出さない）', ...[1, 2, 3, 4].map(n => `出力 ${n}（Firefox）`)])
    assert.equal(await desk.locator('#voice-output').inputValue(), '')
    one = await say('誰も選んでいない', null)
    await alive(pages, one.name)
    await one.finish()
    await reaches('none')
    note('初期状態は担当なし')

    // Firefox lets a page sound only after a click. Running a script in it from here would count as one.
    const quiet = await C.open(live.output)
    await until(desk, () => document.querySelectorAll('#voice-output option').length === 6)
    await select(5)
    await reaches('blocked')
    await speak('再生が許可されていない', null)
    await quiet.mouse.click(5, 5)
    await reaches('ready')
    await speak('許可された後', 2)
    await quiet.close()
    for (const page of pages) await page.mouse.click(5, 5)
    note('自動再生の許可')

    const at = await select(1)
    note('明示した切替', { waitedMs: await reaches('ready') - at })
    await speak('4 画面を同時に表示', 0)
    const late = await C.open(live.output)
    await ready(late)
    await late.mouse.click(5, 5)
    await sleep(1000)
    assert.equal(await desk.locator('#voice-output').inputValue(), '1')
    await speak('後から開いた画面がある', 0)
    await late.close()

    // Switching while an utterance goes on.
    one = await say('発話中に切り替える', 0, 2500)
    await sleep(700)
    one.cutAt = await select(3)
    const switched = await reaches('ready') - one.cutAt
    await alive(pages, one.name)
    await one.finish()
    await speak('切替の次', 1)
    note('発話中の切替', { waitedMs: switched })

    // Silencing everything while an utterance goes on.
    one = await say('発話中に担当なしへ', 1, 2500)
    await sleep(700)
    one.cutAt = await select(null)
    await alive(pages, one.name)
    await one.finish()
    await speak('担当なしの間', null)
    await select(3)
    await reaches('ready')
    await speak('担当を戻した次', 1)
    note('消音')

    // Two sources of one browser, which share a process.
    await select(2)
    await reaches('ready')
    one = await say('同じブラウザーの 2 画面', 0)
    await one.finish()
    const heard = await Promise.all([a1, a2].map(page => page.evaluate(from => probe.sounds.filter(([at]) => at > from).length, one.at - 50)))
    assert.equal(heard[0], 0)
    assert(heard[1] > 0)
    note('同じブラウザーの 2 画面', { blocks: heard })

    // The connection breaks and comes back.
    await select(1)
    await reaches('ready')
    one = await say('接続が切れる', 0, 2500)
    await sleep(700)
    const lost = await a1.evaluate(() => probe.lost)
    one.cutAt = wall()
    for (const stream of link.streams) stream.destroy()
    await until(a1, n => probe.lost > n, lost)
    await one.finish()
    await until(a1, () => fetch('/').then(() => true))
    await sleep(6000)
    assert.equal(await desk.locator('#voice-output').inputValue(), '1')
    await reaches('ready')
    assert.equal(await desk.locator('#voice-output option').count(), 5)
    await speak('再接続の次', 0)
    await alive(pages)
    note('再接続')
  } else {
    for (const page of pages) await page.mouse.click(5, 5)
    await select(1)
    await reaches('ready')
    // Nothing passes any more, and the page still runs. It has to stop by itself before the next one may start.
    one = await say('通信だけが途絶える', 0, 7000)
    await sleep(700)
    link.cut = true
    one.cutAt = wall()
    one.deadline = one.cutAt + leaseMs
    await select(3)
    await reaches('waiting')
    await sleep(500)
    await alive([b, c], one.name)
    const taken = await reaches('ready', 10000) - one.cutAt
    assert(await a1.evaluate(() => performance.now() > 0))
    await one.finish()
    await speak('途絶の次', 1)
    link.cut = false
    for (const res of link.open) res.destroy()
    await sleep(6000)
    await speak('途絶から戻った後', 1)
    await alive(pages)
    note('通信の途絶', { waitedMs: taken, limitMs: leaseMs + guardMs })

    // The whole browser stands still while it sounds, and wakes up while another one does.
    await select(1)
    await reaches('ready')
    one = await say('止まったブラウザー', 0, 7000)
    await sleep(700)
    one.cutAt = wall()
    A.signal('SIGSTOP')
    await select(3)
    const resumed = await reaches('ready', 10000) - one.cutAt
    await one.finish()
    const frozen = one
    one = await say('停止中の次', 1, 1500)
    await sleep(500)
    frozen.wokeAt = wall()
    A.signal('SIGCONT')
    note('停止から再開', { waitedMs: resumed })
    await one.finish()
    await sleep(2000)
    await speak('再開の次', 1)

    // The holder dies while it sounds.
    await select(1)
    await reaches('ready')
    one = await say('強制終了', 0, 2500)
    await sleep(700)
    one.cutAt = wall()
    A.signal('SIGKILL')
    await reaches('lost', 10000)
    const lostMs = wall() - one.cutAt
    assert.equal(await desk.locator('#voice-output option:checked').innerText(), '出力 1（Firefox） 切断中')
    await one.finish()
    await speak('担当が失われた間', null)
    const at = await select(3)
    const after = await reaches('ready') - at
    await speak('強制終了の次', 1)
    await alive([b, c])
    note('強制終了', { lostMs, waitedMs: after })

    // Cancelling is not switching: the same output goes on with the next utterance.
    one = await say('取消', 1, 2500)
    await sleep(700)
    one.cutAt = wall()
    cancel()
    await sleep(400)
    await speak('取消の次', 1)

    // Opening the page again makes it another output, which nobody has selected.
    one = await say('読み直す', 1, 2500)
    await sleep(700)
    one.cutAt = wall()
    await b.reload()
    await ready(b)
    await b.mouse.click(5, 5)
    await one.finish()
    await reaches('lost', 10000)
    await speak('読み直した画面は未選択', null)
    await select(Number(await desk.locator('#voice-output option').last().getAttribute('value')))
    await reaches('ready')
    await speak('選び直した次', 1)
    note('読み直し')
  }
  assert.deepEqual([...A.errors, ...B.errors, ...C.errors], [])
  await writeFile(folder + '/taps.json', JSON.stringify(await Promise.all([b, c].map(page => page.evaluate(() => probe)))))
  checks.push({ name: 'browser', version: B.version })
} catch (error) {
  failure = error
} finally {
  await stop()
  for (const server of servers) await server.kill().catch(() => {})
  proxy.close()
  proxy.closeAllConnections()
  live.close()
}

const wav = await readFile(folder + '/outputs.wav')
const tracks = [0, 1, 2].map(channel => runs(wav, channel, 3, said.map(one => one.frequency)))
// The recording's own time against the wall clock, from the starts of what was heard.
const first = said.map((one, i) => ({ one, run: one.track === null ? undefined : tracks[one.track].find(run => run.tone === i) }))
const offsets = first.filter(({ run }) => run).map(({ one, run }) => run.from - one.at).sort((a, b) => a - b)
const offset = offsets[offsets.length >> 1]
// What a stopped browser had already mixed leaves it at the moment it wakes, behind everything the page controls. This
// is a known limit, so it is kept apart and reported, and it must stay as short as one buffer of the device.
const leaks = []
for (const [i, one] of said.entries()) if (one.wokeAt) {
  tracks[one.track] = tracks[one.track].filter(run => {
    const leaked = run.tone === i && run.from - offset > one.wokeAt - 20
    if (leaked) leaks.push({ name: one.name, afterWakingMs: run.from - offset - one.wokeAt, lengthMs: run.to - run.from })
    return !leaked
  })
}
let overlapMs = 0
for (const [i, track] of tracks.entries()) for (const other of tracks.slice(i + 1)) {
  for (const x of track) for (const y of other) overlapMs += Math.max(0, Math.min(x.to, y.to) - Math.max(x.from, y.from))
}
const rows = said.map((one, i) => {
  const heard = tracks.flatMap((track, channel) => track.filter(run => run.tone === i).map(run => ({ channel, ...run })))
  return {
    name: one.name, frequency: one.frequency, expected: one.track, times: heard.length, channels: heard.map(run => run.channel),
    startMs: heard[0] && heard[0].from - offset - one.at, lengthMs: heard[0] && heard[0].to - heard[0].from, plannedMs: one.ms,
    ...one.cutAt && heard[0] && { soundAfterCutMs: heard.at(-1).to - offset - one.cutAt }
  }
})
const result = {
  passed: false, time: new Date().toISOString(), leaseMs, guardMs, overlapMs, leaks,
  startSpreadMs: [offsets[0] - offset, offsets.at(-1) - offset], rows, checks
}
try {
  if (failure) throw failure
  assert.equal(overlapMs, 0)
  assert(leaks.every(({ afterWakingMs, lengthMs }) => afterWakingMs < 50 && lengthMs < 25), JSON.stringify(leaks))
  for (const { name, expected, channels, lengthMs, plannedMs, soundAfterCutMs } of rows) {
    assert.deepEqual(channels, expected === null ? [] : [expected], name)
    if (expected !== null && soundAfterCutMs === undefined) assert(Math.abs(lengthMs - plannedMs) < 15, `${name}: ${lengthMs}`)
    if (soundAfterCutMs !== undefined) assert(soundAfterCutMs < leaseMs + guardMs, name)
  }
  assert.equal(tracks.flat().length, rows.filter(({ expected }) => expected !== null).length)
  result.passed = true
} finally {
  await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify({ passed: result.passed, overlapMs, leaks, startSpreadMs: result.startSpreadMs }))
  for (const row of rows) console.log(JSON.stringify(row))
}
