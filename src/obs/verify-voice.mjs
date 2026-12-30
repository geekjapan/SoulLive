// npm run verify:voice -- MODEL.inx RESULT_DIR switch|broken|frozen|restart|ended|leave|return
// One voice in the whole service: four outputs in three Firefox profiles run at once while the operator switches,
// connections break and processes stop or die. Each browser plays into its own channel of one PulseAudio sink, so a
// single recording shows on one clock which output sounded when. Needs PulseAudio with the sinks out1 to out3, whose
// sound arrives in channels 1 to 3 of the source all.monitor. See docs/verification.md.
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { firefox } from 'playwright'
import { start } from '../../dist/src/server.js'
import { fileMemory } from '../../dist/src/obs/memory.js'
import { guardMs, leaseMs } from '../../dist/src/obs/turn.js'
import { carrier } from '../../dist/src/obs/voice.js'
import { choose, until } from '../../tools/browser.mjs'
import { loudestBetween, record, runs, speaker, traces, wall, watch } from './probe.mjs'

const [model, folder, part] = process.argv.slice(2)
if (!['switch', 'broken', 'frozen', 'restart', 'ended', 'leave', 'return'].includes(part)) {
  throw Error('npm run verify:voice -- MODEL.inx RESULT_DIR switch|broken|frozen|restart|ended|leave|return')
}
await mkdir(folder, { recursive: true })
// What the service writes to disk, so that its next start knows it.
const run = { boot: 'first', upS: 1 }
const memory = fileMemory(folder + '/voice-holder', () => ({ ...run }))
let live = await start(0, 0, memory)
const origin = new URL(live.control).origin

/**
 * Stands between the outputs of the first browser and the service. While cut it keeps connections and moves nothing. said
 * is what its pages told about their sound. The answers to one of them wait while slow holds its id and a promise.
 */
const link = { cut: false, failVoice: 0, onVoiceFail: undefined, holdEvents: undefined, onEventsHeld: undefined, open: new Set(), streams: new Set(), said: [], slow: undefined }
const proxy = createServer(async (req, res) => {
  link.open.add(res)
  res.on('close', () => link.open.delete(res))
  const asked = req.url.match(/^\/voice\?client=([^&]*).*&sound=(on|off|closing)&state=(\w+)/)
  if (asked) link.said.push({ at: wall(), client: asked[1], sound: asked[2], state: asked[3] })
  if (link.cut) return
  if (asked && link.failVoice) {
    res.writeHead(link.failVoice).end()
    link.onVoiceFail?.(wall(), asked[1])
    return
  }
  if (req.url === '/events' && link.holdEvents) {
    link.onEventsHeld?.()
    await link.holdEvents
    if (res.destroyed) return
  }
  const { host } = new URL(live.output)
  const onward = request(live.output.slice(0, -1) + req.url, { headers: { ...req.headers, host } }, async reply => {
    if (asked && asked[1] === link.slow?.client) await link.slow.until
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

const { said, say, speak, cancel, use } = speaker(live)
/** How long sound may go on after it was told to stop, or after its process has. */
const stopMs = 200
/**
 * It has to sound until then, or the check would also pass when it had ended by itself. The recording is placed on the
 * wall clock by its starts, which differ by up to 20 ms, and a stopped process leaves up to 50 ms of its device unfilled.
 */
const earlyMs = 100
/** How far a voice may be from its caption. By ITU-R BT.1359 a voice that is 125 ms late is noticed. */
const lateMs = 120
/** How much of what it had mixed a stopped browser may let out when it goes on. */
const restMs = 50
/** Too short to tell its tone from the next one. */
const shortMs = 10
/** The highest sample of a tone. Two at once in one channel go beyond it, wherever they come from. */
const loudest = 9000
/** Sound that two pages of one sink let out at once, as the pages tell it. */
let sharedMs = 0
async function together(...pair) {
  const [x, y] = await Promise.all(pair.map(page => page.evaluate(() => probe.traces)))
  for (const [from, to] of x) for (const [start, end] of y) sharedMs += Math.max(0, Math.min(to, end) - Math.max(from, start))
  return [x.length, y.length]
}

const checks = []
const note = (name, value = {}) => {
  checks.push({ name, at: wall(), ...value })
  console.error(name, JSON.stringify(value))
}
let failure
const stop = await record('all.monitor', 3, folder + '/outputs.wav')
try {
  const [A, B, C] = await Promise.all(['out1', 'out2', 'out3'].map(browser))
  let desk = await C.open(live.control)
  assert.equal(await choose(desk, model), '')
  const ready = page => until(page, () => probe.snapshots && probe.tapped && document.querySelector('canvas'), null, 20000)
  // The numbers follow this order.
  const pages = []
  for (const [where, url] of [[A, viaProxy], [A, viaProxy], [B, live.output], [C, live.output]]) {
    pages.push(await where.open(url))
    await ready(pages.at(-1))
  }
  const [a1, a2, b, c] = pages
  /** The page itself shows the number that the operator reads in the list. */
  const numberOf = async page => Number((await page.title()).match(/^SoulLive 出力 (\d+)$/)[1])
  assert.deepEqual(await Promise.all(pages.map(numberOf)), [1, 2, 3, 4])
  const state = () => desk.locator('#voice-status').innerText()
  const states = { ready: '音声を出せます', waiting: '音声を保留しています', blocked: 'クリックしてください', lost: '通信できません', none: '音声を出す配信画面がありません', unsaved: '記録できない' }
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
  /** The page tells what to do while everyone waits, and leaves no way to go on without proof. */
  async function held(number) {
    assert.match(await state(), new RegExp(`音声を保留しています。出力 ${number} .*SoulLive 出力 ${number}」.*閉じて.*PC を再起動`))
    assert.equal(await desk.locator('#voice button:visible').count(), 1)
  }
  /** The record as a restart of the computer leaves it. The computer itself goes on, so this only stands in for one. */
  async function pretendRestart() {
    run.boot += '+'
    await startAgain()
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

  async function startAgain() {
    const { control, output } = live
    live.close()
    live = await start(Number(new URL(control).port), Number(new URL(output).port), memory)
    use(live)
    await desk.close()
    desk = await C.open(live.control)
    assert.equal(await choose(desk, model), '')
    mouth = 0
  }

  /** Notes when the page itself saw this begin, which places the recording on the wall clock. */
  async function place(page, one) {
    one.seenAt = await page.evaluate(from => probe.sounds.find(([at]) => at > from)?.[0], one.at - 200)
  }

  let one
  /** Says something long and returns once the page really sounds, however late it begins. The rows tell how late. */
  async function sounds(page, name, track) {
    const before = await page.evaluate(() => probe.sounds.length)
    one = await say(name, track, 9000)
    await until(page, before => probe.sounds.length > before, before)
    await place(page, one)
  }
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
    one = await say('許可された後', 2)
    await one.finish()
    await place(quiet, one)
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
    assert.equal((await together(c, late))[1], 0)
    await late.close()

    // Switching while an utterance goes on.
    one = await say('発話中に切り替える', 0, 2500)
    await sleep(700)
    one.cutAt = await select(3)
    one.withinMs = stopMs
    const switched = await reaches('ready') - one.cutAt
    await alive(pages, one.name)
    await one.finish()
    await speak('切替の次', 1)
    note('発話中の切替', { waitedMs: switched })

    // Silencing everything while an utterance goes on.
    one = await say('発話中に担当なしへ', 1, 2500)
    await sleep(700)
    one.cutAt = await select(null)
    one.withinMs = stopMs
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
    one.withinMs = stopMs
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
    // Both have sounded, one after the other.
    assert((await together(a1, a2)).every(blocks => blocks > 0))
  } else if (part === 'frozen') {
    // The whole browser stands still while it sounds and goes on later. Short utterances follow each other without a
    // pause, so that one of them starts as early as the service allows after the browser went on. Every other time its
    // connection breaks as well, which by itself gives the voice to nobody.
    for (const page of pages) await page.mouse.click(5, 5)
    for (let i = 0; i < 6; i++) {
      await select(1)
      await reaches('ready')
      await sounds(a1, '止まる ' + i, 0)
      await sleep(300 + Math.random() * 200)
      one.cutAt = wall()
      A.signal('SIGSTOP')
      if (i % 2) {
        for (const stream of link.streams) stream.destroy()
        await until(desk, () => document.querySelector('#voice-output').options[1].text.includes('切断中'))
      }
      await select(3)
      await reaches('waiting')
      await sleep(one.cutAt + leaseMs + guardMs + 200 - wall())
      await speak('停止中 ' + i, null, 200)
      await alive([b, c])
      await held(1)
      let handed
      const train = (async () => {
        for (let k = 0; !handed || k < 3; k++) {
          // Heard once by the new output if it was allowed to in time, and by nobody otherwise.
          const next = await say(`再開の前後 ${i}-${k}`, 1, 200)
          next.optional = !handed
          await sleep(next.at + 200 - wall())
        }
      })()
      await sleep(100 + Math.random() * 300)
      one.wokeAt = wall()
      A.signal('SIGCONT')
      await reaches('ready')
      handed = true
      one.handedAt = wall()
      await train
      await speak('再開の次 ' + i, 1, 200)
    }
    note('停止と再開')
  } else if (part === 'restart' || part === 'ended') {
    // The service breaks off and starts again while the browser that sounds stands still, and that one goes on later.
    // ended: the service silences the outputs before it ends, and then the browser that stands still is killed.
    for (const page of pages) await page.mouse.click(5, 5)
    for (const old of part === 'restart' ? ['woken', 'woken'] : ['silenced', 'killed']) {
      const numbers = await Promise.all([b, c].map(numberOf))
      await select(1)
      await reaches('ready')
      await sounds(a1, '起動し直す前', 0)
      await sleep(400)
      one.cutAt = wall()
      if (old === 'silenced') {
        one.withinMs = stopMs
        assert.equal(await live.silence(), true)
      } else A.signal('SIGSTOP')
      await startAgain()
      if (old === 'silenced') {
        // Its record tells that nobody sounds, so nobody is waited for.
        await until(desk, () => document.querySelectorAll('#voice-output option').length === 5, null, 20000)
        await select(numbers[1])
        await reaches('ready')
        await speak('無音にして終えた次', 2)
        note('無音にして終了', { waitedMs: said.at(-1).at - one.cutAt })
        continue
      }
      // The last holder and the two pages that still run. A page read again then has the last number.
      await until(desk, () => document.querySelectorAll('#voice-output option').length === 4, null, 20000)
      assert.equal(await desk.locator('#voice-output option').nth(1).innerText(), '出力 1（前回の起動） 切断中')
      // The pages that still run kept their numbers.
      assert.deepEqual(await Promise.all([b, c].map(numberOf)), numbers)
      await b.reload()
      await ready(b)
      await b.mouse.click(5, 5)
      await select(Number(await desk.locator('#voice-output option').last().getAttribute('value')))
      await reaches('waiting')
      await sleep(one.cutAt + leaseMs + guardMs + 200 - wall())
      await speak('起動し直した後', null, 200)
      await alive([b, c])
      await reaches('waiting')
      const from = wall()
      if (old === 'woken') {
        one.wokeAt = from
        A.signal('SIGCONT')
        // It comes back as itself and tells that it is silent. Nobody confirms anything.
        while (await desk.locator('#voice-status').innerText().then(text => !text.includes(states.ready))) {
          assert(wall() - from < 20000)
          await speak('戻るのを待つ間', 1, 200).then(() => { said.at(-1).optional = true })
        }
      } else {
        // The service cannot tell that it has ended, so the voice stays silent and all else goes on.
        A.signal('SIGKILL')
        await speak('終了した画面を待つ間', null)
        await sleep(leaseMs + guardMs)
        await speak('待ち続ける間', null)
        await held(1)
        await alive([b, c])
        const number = await numberOf(c)
        await pretendRestart()
        await until(desk, () => document.querySelectorAll('#voice-output option').length === 3, null, 20000)
        await select(number)
        await reaches('ready')
        await speak('PC の再起動の模擬の次', 2)
        await alive([b, c])
        note('起動し直してから終了')
        break
      }
      await reaches('ready')
      note('起動し直してから再開', { waitedMs: wall() - from })
      await speak('引き継いだ次', 1)
      await alive([b, c])
    }
  } else if (part === 'leave') {
    // The page that sounds leaves the air: hidden, out of the program or read again. It may say that it is silent only
    // after the audio thread is, also when that is held up. Hiding and OBS are events here, the sound is real.
    for (const page of pages) await page.mouse.click(5, 5)
    const hidden = value => a1.evaluate(value => {
      if (value) Object.defineProperty(document, 'hidden', { value, configurable: true })
      else delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    }, value)
    const program = active => a1.evaluate(active => {
      dispatchEvent(new CustomEvent('obsSourceActiveChanged', { detail: { active } }))
    }, active)
    const ways = {
      '非表示': [() => hidden(true), () => hidden(false)], '番組から外す': [() => program(false), () => program(true)],
      '再読込': [() => a1.reload({ waitUntil: 'commit' }), () => ready(a1).then(() => a1.mouse.click(5, 5))]
    }
    let number = 1
    const kinds = [[0, false, ''], [400, false, ' 音声の遅れ'], [0, true, ' 遅延情報なし']]
    for (const [stallMs, blind, kind] of kinds) for (const [way, [leave, back]] of Object.entries(ways)) {
      await a1.evaluate(blind => { probe.blind = blind }, blind)
      await select(number)
      await reaches('ready')
      await sounds(a1, way + kind, 0)
      await sleep(300)
      const from = link.said.length, client = await a1.evaluate(() => probe.client)
      if (stallMs) {
        // What the audio thread had mixed before it was held up comes out when it goes on, as after a stopped process.
        one.wokeAt = wall() + stallMs
        await a1.evaluate(ms => { probe.stall(ms) }, stallMs)
        await sleep(20)
      }
      one.cutAt = wall()
      one.withinMs = stopMs
      await leave()
      await select(3)
      await reaches('ready')
      await speak(`${way}${kind}の次`, 1)
      one.toldAt = link.said.slice(from).find(said => said.client === client && said.sound === 'off')?.at
      assert(one.toldAt !== undefined, `${way}${kind}: 無音通知がない`)
      await back()
      if (way === '再読込') number = await numberOf(a1)
      note(way + kind, { toldAfterMs: one.toldAt - one.cutAt })
    }

    // It leaves and is back before the answer to what it had asked before. That permission is over.
    await select(number)
    await reaches('ready')
    const client = await a1.evaluate(() => probe.client), late = Promise.withResolvers()
    link.slow = { client, until: late.promise }
    const count = link.said.length
    while (!link.said.slice(count).some(said => said.client === client)) await sleep(5)
    await hidden(true)
    await select(3)
    await reaches('ready')
    one = await say('離れる前の許可が届く', 1, 2500)
    await hidden(false)
    link.slow = undefined
    const back = link.said.length
    late.resolve()
    await one.finish()
    const asks = link.said.slice(back).filter(said => said.client === client).map(({ sound }) => sound)
    assert(asks.length > 2)
    note('離れる前の許可', { asks })
    assert(!asks.includes('on'), asks.join())

    // It says that it is silent while that cannot be written down, and then it is gone. A folder takes the place of the file.
    await select(number)
    await reaches('ready')
    await mkdir(folder + '/voice-holder.new')
    await select(3)
    await reaches('unsaved')
    await a1.reload()
    await speak('記録できない間', null)
    await reaches('unsaved')
    await rm(folder + '/voice-holder.new', { recursive: true })
    note('記録の復旧', { waitedMs: -wall() + await reaches('ready') })
    await speak('記録の復旧の次', 1)

    // Hidden while /voice returns 503: sound=off fails, then same-session SSE reconnect right after a 503 poll resets the 500ms timer
    // must immediately re-send sound=off (< 250ms, proving it is not passing by 500ms periodic polling coincidence).
    await ready(a1)
    await a1.mouse.click(5, 5)
    number = await numberOf(a1)
    const hiddenClient = await a1.evaluate(() => probe.client)
    await select(number)
    await reaches('ready')
    link.failVoice = 503
    await hidden(true)
    await select(3)
    await reaches('waiting')
    const eventsHeld = Promise.withResolvers()
    const releaseEvents = Promise.withResolvers()
    link.holdEvents = releaseEvents.promise
    link.onEventsHeld = () => eventsHeld.resolve()
    for (const res of link.streams) res.destroy()
    await eventsHeld.promise
    // Wait for one 503 /voice poll from a1 so its 500ms askVoice() timer has just been reset.
    const nextFail = Promise.withResolvers()
    link.onVoiceFail = (at, client) => { if (client === hiddenClient) nextFail.resolve(at) }
    const lastFailAt = await nextFail.promise
    link.onVoiceFail = undefined
    link.failVoice = 0
    const reconnectFrom = link.said.length
    const hiddenReconnected = wall()
    link.holdEvents = undefined
    link.onEventsHeld = undefined
    releaseEvents.resolve()
    await reaches('ready')
    const immediateOff = link.said.slice(reconnectFrom).find(s => s.client === hiddenClient && s.sound === 'off')
    assert(immediateOff, '非表示同セッション再接続で sound=off が再送されない')
    const sinceFailMs = immediateOff.at - lastFailAt
    assert(sinceFailMs < 250, `定期問合せ(500ms)ではなく再接続契機で即再送されるべき: ${sinceFailMs.toFixed(1)}ms`)
    note('非表示同セッション再接続', { waitedMs: wall() - hiddenReconnected, sinceFailMs })
    await speak('非表示再接続の次', 1)
    await hidden(false)

    // Normal tab close while speaking: audio thread proves full drain and sends sound=off before the next output speaks.
    const closingOk = await A.open(viaProxy)
    await ready(closingOk)
    await closingOk.mouse.click(5, 5)
    const okNum = await numberOf(closingOk)
    await select(okNum)
    await reaches('ready')
    await sounds(closingOk, '通常終了', 0)
    await sleep(300)
    const okFrom = link.said.length, okClient = await closingOk.evaluate(() => probe.client)
    one.cutAt = wall()
    one.withinMs = stopMs
    await closingOk.close()
    await select(3)
    await reaches('ready')
    await speak('通常終了の次', 1)
    one.toldAt = link.said.slice(okFrom).find(said => said.client === okClient && said.sound === 'off')?.at
    assert(one.toldAt !== undefined, '通常終了の無音通知がない')
    note('通常終了', { toldAfterMs: one.toldAt - one.cutAt })

    // High-latency tab close while speaking: drain exceeds finishMs so silence cannot be proven.
    // Neither sound=closing nor disconnect + time may hand off the voice; same-output and switched views both stay held until restart.
    const closingSlow = await A.open(viaProxy)
    await ready(closingSlow)
    await closingSlow.mouse.click(5, 5)
    const slowNum = await numberOf(closingSlow)
    await select(slowNum)
    await reaches('ready')
    await sounds(closingSlow, '高遅延終了', 0)
    await sleep(300)
    const slowFrom = link.said.length, slowClient = await closingSlow.evaluate(() => probe.client)
    const closingRefused = await fetch(`${live.output}voice?client=${slowClient}&session=${live.sessionId}&count=999999&sound=closing&state=hidden&wait=100`)
    assert.equal(closingRefused.status, 404)
    await closingSlow.evaluate(() => { probe.latency = 1.5 })
    one.cutAt = wall()
    one.withinMs = stopMs
    await closingSlow.close()
    assert.equal(link.said.slice(slowFrom).some(said => said.client === slowClient && said.sound === 'off'), false)
    assert.equal(link.said.some(said => said.sound === 'closing'), false)
    await sleep(one.cutAt + leaseMs + guardMs + 200 - wall())
    await reaches('waiting')
    await held(slowNum)
    await select(3)
    await reaches('waiting')
    await held(slowNum)
    await speak('高遅延の終了後', null)
    const bNum = await numberOf(b)
    await pretendRestart()
    await until(desk, () => document.querySelectorAll('#voice-output option').length >= 3, null, 20000)
    await select(bNum)
    await reaches('ready')
    await speak('高遅延復帰の次', 1)
    note('高遅延終了と保留復帰', { slowNum, closingStatus: closingRefused.status })
  } else if (part === 'return') {
    // The page that sounds stands still and stays selected, with its connection open. What goes on without it meanwhile
    // stays unheard when it returns in the middle, and the next utterance is heard again.
    for (const page of pages) await page.mouse.click(5, 5)
    await select(1)
    await reaches('ready')
    for (let i = 0; i < 4; i++) {
      await sounds(a1, '固まる ' + i, 0)
      await sleep(300)
      one.cutAt = wall()
      A.signal('SIGSTOP')
      await reaches('waiting')
      const missed = await say('固まっている間に始まる ' + i, null, 4000)
      await sleep(1000 + 300 * i)
      one.wokeAt = wall()
      A.signal('SIGCONT')
      await reaches('ready')
      await missed.finish()
      await speak('戻った次 ' + i, 0)
    }
    note('同じ画面の復帰')
  } else {
    for (const page of pages) await page.mouse.click(5, 5)
    await select(1)
    await reaches('ready')
    // Nothing passes any more, and the page still runs. It stops by itself, but nobody can see that.
    one = await say('通信だけが途絶える', 0, 7000)
    await sleep(700)
    await place(a1, one)
    link.cut = true
    one.cutAt = wall()
    await select(3)
    await reaches('waiting')
    await alive([b, c], one.name)
    await sleep(one.cutAt + leaseMs + guardMs + 1000 - wall())
    await speak('途絶中', null)
    await alive([b, c])
    await reaches('waiting')
    await held(1)
    link.cut = false
    const restored = wall()
    await reaches('ready')
    note('通信の途絶', { waitedAfterRestoreMs: wall() - restored })
    await speak('途絶の次', 1)
    for (const res of link.open) res.destroy()
    await until(a1, () => fetch('/').then(() => true, () => false))
    await alive(pages)
    await speak('途絶から戻った後', 1)

    // Closing or reading the page again while it is silent needs no confirmation, but the new page has to be selected.
    let number
    const fresh = async () => {
      await b.reload()
      await ready(b)
      await b.mouse.click(5, 5)
      return number = Number(await desk.locator('#voice-output option').last().getAttribute('value'))
    }
    await select(await fresh())
    await reaches('ready')
    await speak('無音で読み直した次', 1)
    // While it sounds too: the page stops first and says so before it goes.
    one = await say('発話中に読み直す', 1, 2500)
    await sleep(700)
    one.cutAt = wall()
    one.withinMs = stopMs
    await select(await fresh())
    await reaches('ready')
    await one.finish()
    await speak('発話中に読み直した次', 1)
    note('読み直し')

    // Cancelling is not switching: the same output goes on with the next utterance.
    one = await say('取消', 1, 2500)
    await sleep(700)
    one.cutAt = wall()
    one.withinMs = stopMs
    cancel()
    await sleep(400)
    await speak('取消の次', 1)

    // The whole browser stands still, and then it is killed without ever going on.
    await select(1)
    await reaches('ready')
    one = await say('止まったまま終了する', 0, 2500)
    await sleep(700)
    one.cutAt = wall()
    one.withinMs = stopMs
    A.signal('SIGSTOP')
    await select(number)
    await reaches('waiting')
    await one.finish()
    await sleep(one.cutAt + leaseMs + guardMs + 500 - wall())
    await speak('停止中', null)
    await alive([b, c])
    A.signal('SIGKILL')
    await until(desk, () => document.querySelector('#voice-output').options[1].text.includes('切断中'))
    await sleep(leaseMs + guardMs)
    await speak('終了した後', null)
    await held(1)
    await alive([b, c])
    await pretendRestart()
    await until(desk, () => document.querySelectorAll('#voice-output option').length === 3, null, 20000)
    await select(number)
    await reaches('ready')
    await speak('PC の再起動の模擬の次', 1)
    await alive([b, c])
    note('停止と強制終了')

    // Killed at once, and still selected.
    one = await say('強制終了', 1, 2500)
    await sleep(700)
    one.cutAt = wall()
    one.withinMs = stopMs
    B.signal('SIGKILL')
    await one.finish()
    await reaches('waiting')
    await c.mouse.click(5, 5)
    await select(4)
    await reaches('waiting')
    await speak('担当が失われた間', null)
    await held(number)
    await alive([c])
    note('強制終了')
  }
  assert.deepEqual([...A.errors, ...B.errors, ...C.errors], [])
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
const frequencies = said.map(one => one.frequency)
const tracks = [0, 1, 2].map(channel => runs(wav, channel, 3, frequencies))
// Everything that reaches the speakers, so also the carrier. No two outputs may send any of it at once.
const sent = [0, 1, 2].map(channel => runs(wav, channel, 3, frequencies, traces))
const sentUntil = (channel, at) => sent[channel].find(run => run.from < at + 1 && run.to > at - 1).to
// The recording's own time against the wall clock, from the starts that a page saw as well.
const first = said.map((one, i) => ({ one, run: one.track === null ? undefined : tracks[one.track].find(run => run.tone === i) }))
const offsets = first.filter(({ one, run }) => run && one.seenAt).map(({ one, run }) => run.from - one.seenAt).sort((a, b) => a - b)
const offset = offsets[offsets.length >> 1]
// A stopped browser or audio thread lets out what it had mixed when it goes on. That is no second playback, because it
// is the rest of the same sound and nobody else may sound yet. It is told apart here to be reported, and it counts for the overlap.
// Whatever else is heard then, another sound or a longer rest, is a playback like every other and has no place there.
const rests = []
const heardRuns = tracks.map((track, channel) => track.filter(run => {
  const lengthMs = run.to - run.from
  const one = said.find(({ wokeAt, track }, i) => wokeAt && track === channel && Math.abs(run.from - offset - wokeAt) < 60 &&
    lengthMs < restMs && (run.tone === i || lengthMs < shortMs))
  if (one) rests.push({ name: one.name, afterWakingMs: run.from - offset - one.wokeAt, lengthMs, to: run.to })
  return !one
}))
const peak = Math.max(...tracks.flat().map(run => run.peak))
// Where nobody speaks. The carriers of two pages of one sink would add up.
const calm = Math.max(...tracks.map((track, channel) => loudestBetween(wav, channel, 3, track)))
const carrierPeak = carrier.amplitude * 32768 + 1
let overlapMs = 0
for (const [i, track] of sent.entries()) for (const other of sent.slice(i + 1)) {
  for (const x of track) for (const y of other) overlapMs += Math.max(0, Math.min(x.to, y.to) - Math.max(x.from, y.from))
}
const rows = said.map((one, i) => {
  const heard = heardRuns.flatMap((track, channel) => track.filter(run => run.tone === i).map(run => ({ channel, ...run })))
  return {
    name: one.name, frequency: one.frequency, expected: one.optional && !heard.length ? null : one.track, times: heard.length, channels: heard.map(run => run.channel),
    startMs: heard[0] && heard[0].from - offset - one.at, lengthMs: heard[0] && heard[0].to - heard[0].from, plannedMs: one.ms,
    // Without the cut it would sound for leftMs more, which has to be longer than what is allowed.
    ...one.toldAt && heard[0] && {
      toldAfterSilenceMs: one.toldAt + offset - Math.max(...[heard.at(-1), ...rests.filter(({ name }) => name === one.name)]
        .map(({ to }) => sentUntil(one.track, to)))
    },
    ...one.cutAt && heard[0] && {
      soundAfterCutMs: heard.at(-1).to - offset - one.cutAt, sentAfterCutMs: sentUntil(one.track, heard.at(-1).to) - offset - one.cutAt, withinMs: one.withinMs ?? leaseMs + guardMs, leftMs: one.at + one.ms - one.cutAt
    }
  }
})
// How long nothing at all was heard before each start.
const all = tracks.flat()
for (const [i, row] of rows.entries()) if (row.times) {
  const at = row.startMs + offset + said[i].at
  row.silentBeforeMs = at - Math.max(...all.filter(run => run.tone !== i && run.from < at).map(run => run.to))
}
const result = {
  passed: false, time: new Date().toISOString(), leaseMs, guardMs, overlapMs, sharedMs, peak, calm, rests,
  startSpreadMs: [offsets[0] - offset, offsets.at(-1) - offset], rows, checks
}
try {
  if (failure) throw failure
  assert.equal(overlapMs, 0)
  assert.equal(sharedMs, 0)
  assert(peak <= loudest + carrierPeak, `同じ出力先で重なった音がある: ${peak}`)
  assert(calm > 0 && calm <= carrierPeak, `声がない間の信号: ${calm}`)
  for (const { name, expected, channels, startMs, lengthMs, plannedMs, soundAfterCutMs, sentAfterCutMs, withinMs, leftMs, toldAfterSilenceMs } of rows) {
    assert.deepEqual(channels, expected === null ? [] : [expected], name)
    if (expected !== null) assert(Math.abs(startMs) < lateMs, `${name}: ${startMs}`)
    if (expected !== null && soundAfterCutMs === undefined) assert(Math.abs(lengthMs - plannedMs) < 15, `${name}: ${lengthMs}`)
    if (soundAfterCutMs !== undefined) {
      if (part === 'leave' && toldAfterSilenceMs !== undefined) assert(toldAfterSilenceMs > 0, `${name}: 無音より前に通知 ${toldAfterSilenceMs}`)
      assert(soundAfterCutMs > -earlyMs && sentAfterCutMs < withinMs && withinMs < leftMs, `${name}: ${soundAfterCutMs} ${sentAfterCutMs}`)
    }
  }
  assert.equal(heardRuns.flat().length, rows.filter(({ expected }) => expected !== null).length)
  result.passed = true
} finally {
  await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify({ passed: result.passed, overlapMs, sharedMs, peak, calm, rests, startSpreadMs: result.startSpreadMs }))
  for (const row of rows) console.log(JSON.stringify(row))
}
