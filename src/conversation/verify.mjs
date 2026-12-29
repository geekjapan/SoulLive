// npm run verify:talk -- MODEL.inx
// Talks to the real local models through the control page. The microphone is a stream that this page plays a
// synthesized voice into, so no device is opened. It needs an audio output for the browser's clock to run.
import assert from 'node:assert/strict'
import { mkdtemp, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { load } from 'chibi-runtime/tts'
import { connect } from '../../dist/src/live.js'
import { choose, open, until } from '../../tools/browser.mjs'

const [model] = process.argv.slice(2)
if (!model) throw Error('npm run verify:talk -- MODEL.inx')
const models = resolve(process.env.SOULLIVE_MODELS ?? '.runtime/chibi')
const speaker = await load('chibi-tts:int4', { base: pathToFileURL(models + '/') })
const workers = []
process.on('worker', worker => {
  workers.push(worker)
  names.set(worker, worker.threadName)
})
// The voice has a worker of its own. A worker that has ended has no name left, so the names are kept.
const names = new Map()
const talkers = () => workers.filter(worker => names.get(worker) === 'talk')

const place = await mkdtemp(join(tmpdir(), 'soullive-talk-'))
const link = join(place, 'models')
await symlink(models, link)
const session = await open()
const { live } = session
const joined = connect(live, { runtime: fileURLToPath(new URL('..', import.meta.resolve('chibi-runtime'))), models: link })
const spoken = []
live.onSpeech(packet => { spoken.push(packet) })

/** Runs in the page before anything else. */
function microphone() {
  navigator.mediaDevices.getUserMedia = async () => {
    const context = new AudioContext()
    const target = context.createMediaStreamDestination()
    // A device sends samples all the time, also while nobody speaks.
    const quiet = new ConstantSourceNode(context, { offset: 0 })
    quiet.connect(target)
    quiet.start()
    window.speak = (samples, rate) => new Promise(resolve => {
      const buffer = context.createBuffer(1, samples.length, rate)
      buffer.copyToChannel(Float32Array.from(samples), 0)
      const source = new AudioBufferSourceNode(context, { buffer })
      source.connect(target)
      source.onended = resolve
      source.start()
    })
    window.unplug = () => target.stream.getAudioTracks()[0].dispatchEvent(new Event('ended'))
    return target.stream
  }
}
const letters = text => [...text.replace(/[\p{P}\p{Z}]/gu, '')]
function distance(a, b) {
  let row = b.map((_, i) => i + 1)
  for (const [i, x] of a.entries()) {
    let left = i + 1, diagonal = i
    row = row.map((up, j) => {
      const cell = Math.min(up + 1, left + 1, diagonal + (x === b[j] ? 0 : 1))
      diagonal = up
      return left = cell
    })
  }
  return row.at(-1) ?? a.length
}

try {
  const output = await session.output()
  const seen = []
  output.on('request', request => seen.push(request.method() + request.url()))
  const desk = await session.desk({ init: microphone })
  assert.equal(await choose(desk, model), '')
  const items = () => desk.locator('#talk-log li').allInnerTexts()
  const status = () => desk.locator('#talk-status').innerText()
  /** Waits until everything that was started has been spoken to its end. */
  const spokenOut = async count => {
    while (spoken.filter(({ kind }) => kind === 'end').length < count) await new Promise(resolve => setTimeout(resolve, 20))
  }
  const turn = async act => {
    const before = (await items()).length
    const began = performance.now()
    await act()
    await until(desk, n => document.querySelectorAll('#talk-log li').length >= n && !document.querySelector('#talk-status').textContent, before + 2, 30000)
    const [heard, reply] = (await items()).slice(before)
    assert.match(reply, /^AI：.*[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u)
    return { heard: heard.replace('相手：', ''), reply: reply.replace('AI：', ''), ms: Math.round(performance.now() - began) }
  }
  const type = text => async () => {
    await desk.locator('#line').fill(text)
    await desk.locator('#line').press('Enter')
  }
  const results = {}
  await output.bringToFront()
  await output.evaluate(() => {
    window.mouths = []
    requestAnimationFrame(function frame() {
      const value = Number(document.querySelector('canvas').dataset.mouth)
      if (value !== window.mouths.at(-1)) window.mouths.push(value)
      requestAnimationFrame(frame)
    })
  })
  results.text = await turn(type('こんにちは。今日は歌の話をしよう。'))
  await spokenOut(1)
  await until(output, () => Number(document.querySelector('canvas').dataset.mouth) === 0)
  const mouths = await output.evaluate(() => window.mouths)
  results.mouth = { values: mouths.length, max: Math.max(...mouths) }
  assert(mouths.length > 20 && results.mouth.max > 0.5, JSON.stringify(results.mouth))
  await desk.bringToFront()

  await desk.getByText('マイクを開始').click()
  await desk.locator('#microphone').filter({ hasText: '入力中' }).waitFor()
  const line = '私は歌が好きです。あなたは何が好きですか？'
  const { audio, sampleRate } = speaker.speak(line, { voice: 'mio' })
  await desk.getByText('マイクで話す').click()
  await desk.evaluate(([samples, rate]) => window.speak(samples, rate), [[...audio], sampleRate])
  results.voice = await turn(() => desk.getByText('話し終えて送る').click())
  assert(distance(letters(results.voice.heard), letters(line)) <= letters(line).length * 0.2, results.voice.heard)

  results.history = await turn(type('さっき好きだと言ったものをもう一度教えて。'))
  assert.equal(joined.conversation.history().length, 6)
  const { sessionId } = live.snapshot()
  await spokenOut(3)

  // The worker ends while nothing is asked, and then in the middle of an answer.
  assert.equal(talkers().length, 1)
  await talkers().at(-1).terminate()
  results.afterCrash = await turn(type('まだ聞こえる？'))
  results.duringCrash = await turn(async () => {
    await type('好きな食べ物を教えて。')()
    await new Promise(resolve => setTimeout(resolve, 100))
    await talkers().at(-1).terminate()
  })
  assert.equal(talkers().length, 3)
  assert.equal(joined.conversation.history().length, 8)
  assert.equal(live.snapshot().sessionId, sessionId)

  // It cannot be opened again: manual work goes on, and the conversation comes back with its history.
  await spokenOut(5)
  await rename(link, link + '-away')
  await talkers().at(-1).terminate()
  await type('返事できる？')()
  await desk.locator('#talk-status').filter({ hasText: 'AI を使えません。' }).waitFor()
  await desk.locator('#line').fill('ここからは手動で話します。')
  await desk.locator('#say').click()
  await until(desk, () => document.querySelector('#talk-log').lastElementChild.textContent === '手動：ここからは手動で話します。')
  await desk.getByText('開く', { exact: true }).click()
  await until(output, () => Number(document.querySelector('canvas').dataset.mouth) === 1)
  await rename(link + '-away', link)
  const kept = joined.conversation.history()
  results.back = await turn(type('おかえり。'))
  assert.deepEqual(joined.conversation.history().slice(0, 6), kept.slice(2))

  await spokenOut(7)

  await type('この返事は途中で止めます。長めに話してください。')()
  await new Promise(resolve => setTimeout(resolve, 50))
  await desk.getByText('発話を停止').click()
  await desk.locator('#talk-status').filter({ hasText: '停止したため' }).waitFor()
  assert.equal(live.snapshot().speech.epoch, 1)
  results.afterStop = await turn(type('止めてごめんね。次は短く話そう。'))
  assert.equal(await status(), '')
  await spokenOut(8)

  await desk.evaluate(() => window.unplug())
  await desk.locator('#microphone').filter({ hasText: '接続が切れました' }).waitFor()
  assert.equal(await desk.getByText('マイクで話す').isDisabled(), true)
  assert.deepEqual(session.errors, [])
  assert(seen.every(entry => entry.startsWith('GET') && !entry.includes(new URL(live.control).hash.slice(1))))
  const starts = spoken.filter(({ kind }) => kind === 'start')
  assert.equal(starts.length, 8)
  assert(starts.every(({ caption }) => !Object.values(results).some(({ heard }) => heard === caption)))
  console.log(JSON.stringify({ passed: true, results, starts: starts.length }))
} finally {
  await session.close()
  joined.close()
  await rm(place, { recursive: true })
}
