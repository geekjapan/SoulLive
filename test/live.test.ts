import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Worker } from 'node:worker_threads'
import type { SpeechPacket } from '../src/contract.js'
import { connect } from '../src/live.js'
import { start } from '../src/server.js'
import { header, yaw } from './header.js'

/** A stand-in for chibi-runtime. The words it hears choose how its worker behaves. */
const llm = `
import { existsSync, writeFileSync } from 'node:fs'
const once = new URL('../crashed', import.meta.url)
export const load = async () => ({
  reply(card, messages) {
    const { content } = messages.at(-1)
    if (content === '一度だけ落ちる' && !existsSync(once)) {
      writeFileSync(once, '')
      process.exit(1)
    }
    if (content === '必ず落ちる') process.exit(1)
    while (content === '戻らない') {}
    const end = Date.now() + (content.startsWith('遅') ? 300 : 0)
    while (Date.now() < end) {}
    if (content === '遅れて落ちる') process.exit(1)
    return messages.length + '件目'
  }
})`
// 200 ms of a tone for every line. The worker cuts nothing, so the clip is as long.
const tts = `
export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak(text) {
    if (text === '声にならない') throw Error()
    while (text === '声が終わらない') {}
    return { audio: Float32Array.from({ length: 4800 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 }
  }
})`
const asr = `export const load = async () => ({ recognize: samples => JSON.stringify({ sel: '音声' + samples.length }) })`

async function open(t: TestContext, timeoutMs?: number) {
  const runtime = await mkdtemp(join(tmpdir(), 'soullive-live-'))
  await mkdir(join(runtime, 'js'))
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime, 'js/llm.mjs'), llm)
  await writeFile(join(runtime, 'js/asr.mjs'), asr)
  await writeFile(join(runtime, 'js/tts.mjs'), tts)
  const live = await start(0, 0)
  const joined = connect(live, { runtime, models: runtime, ...timeoutMs && { timeoutMs } })
  t.after(async () => {
    joined.close()
    live.close()
    await rm(runtime, { recursive: true })
  })
  const { origin, hash } = new URL(live.control)
  const headers = { Origin: origin, 'X-Control-Key': hash.slice(1) }
  const post = (path: string, body: object | Uint8Array, auth: Record<string, string> = headers) => fetch(new URL(path, origin),
    { method: 'POST', headers: auth, body: body instanceof Uint8Array ? body as BodyInit : JSON.stringify(body) })
  const talk = async (text: string) => (await post('/talk', { text })).json()
  const speech: SpeechPacket[] = []
  live.onSpeech(packet => { speech.push(packet) })
  /** Waits until count utterances have ended. */
  const ended = async (count: number) => {
    while (speech.filter(({ kind }) => kind === 'end').length < count) await new Promise(resolve => setTimeout(resolve, 5))
  }
  return { ...joined, live, origin, runtime, headers, post, talk, speech, ended }
}

test('操作側だけから会話し、返答を発話として1件ずつ発行する', async t => {
  const { live, origin, headers, post, talk, speech, ended } = await open(t)
  const first = await talk(' こんにちは ')
  assert.deepEqual([first.status, first.heard, first.reply.text, first.reply.source], ['replied', 'こんにちは', '1件目', 'ai'])
  const heard = await (await post('/hear', new Uint8Array(Int16Array.of(1, -2, 3).buffer))).json()
  assert.deepEqual([heard.heard, heard.reply.text], ['音声3', '3件目'])
  const said = await (await post('/say', { text: '手動です' })).json()
  assert.deepEqual([said.source, said.voice, first.voice], ['manual', 'ready', 'ready'])
  await ended(3)
  assert.deepEqual(speech.map(({ kind, seq }) => kind + seq), ['start1', 'end2', 'start3', 'end4', 'start5', 'end6'])
  assert.deepEqual(speech.filter(packet => packet.kind === 'start').map(packet => packet.caption), ['1件目', '3件目', '手動です'])

  for (const path of ['/talk', '/hear', '/say', '/stop']) {
    assert.equal((await post(path, { text: 'x' }, { ...headers, 'X-Control-Key': 'x' })).status, 403)
    assert.equal((await post(new URL(path, live.output).href, { text: 'x' })).status, 405)
    assert.equal((await fetch(origin + path)).status, 404)
  }
  assert.equal((await post('/talk', { text: 'あ'.repeat(2000) })).status, 413)
  assert.equal((await post('/hear', new Uint8Array(640002))).status, 413)
  for (const [path, body] of [['/talk', {}], ['/say', { text: ' ' }], ['/say', { text: 1 }], ['/hear', new Uint8Array(3)]] as const) {
    assert.equal((await post(path, body)).status, 400)
  }
  assert.equal(speech.length, 6)
  for (const path of ['talk.js', 'capture.js', 'conversation/audio.js']) {
    assert.equal((await fetch(`${origin}/${path}`)).status, 200)
    assert.equal((await fetch(live.output + path)).status, 404)
  }
})

test('worker が落ちても同じセッションと履歴のまま作り直し、次の発話へ続ける', async t => {
  const { live, conversation, talk, speech, ended } = await open(t)
  await talk('こんにちは')
  const { sessionId } = live.snapshot()
  // The request that ended the worker is asked again. The count shows that the history went with it.
  const again = await talk('一度だけ落ちる')
  assert.deepEqual([again.status, again.reply.text, again.reply.sessionId], ['replied', '3件目', sessionId])
  assert.equal((await talk('続き')).reply.text, '5件目')
  assert.equal(conversation.history().length, 6)
  assert.equal(live.snapshot().sessionId, sessionId)
  await ended(3)
  assert.equal(speech.filter(({ kind }) => kind === 'start').length, 3)
})

test('作り直せない間も手動の発話と操作が続き、直れば履歴ごと会話に戻る', async t => {
  const { live, runtime, conversation, post, talk, speech, ended } = await open(t)
  await talk('こんにちは')
  assert.deepEqual(await talk('必ず落ちる'), { status: 'disconnected', reason: 'failed' })
  await rename(join(runtime, 'package.json'), join(runtime, 'away'))
  for (let i = 0; i < 2; i++) assert.deepEqual(await talk('聞こえる？'), { status: 'disconnected', reason: 'failed' })

  assert.equal((await (await post('/say', { text: '手動で続けます' })).json()).text, '手動で続けます')
  const bytes = header()
  const { modelId } = await (await post('/model/inx', bytes)).json()
  assert.equal((await post('/model/commit', { modelId })).status, 204)
  assert.equal((await post('/manual', { modelId, part: 'mouth', value: 1 })).status, 204)
  assert.equal(live.snapshot().actor?.pose.mouth?.value, 1)
  await ended(2)
  assert.deepEqual(speech.map(({ kind }) => kind), ['start', 'end', 'start', 'end'])

  await rename(join(runtime, 'away'), join(runtime, 'package.json'))
  assert.equal((await talk('戻った？')).reply.text, '3件目')
  assert.deepEqual(conversation.history().map(({ content }) => content), ['こんにちは', '1件目', '戻った？', '3件目'])
})

test('時間切れでは止まらない推論を捨てて、次の発話に答える', async t => {
  const { talk } = await open(t, 500)
  await talk('こんにちは')
  assert.deepEqual(await talk('戻らない'), { status: 'disconnected', reason: 'timeout' })
  assert.equal((await talk('次')).reply.text, '3件目')
})

test('停止で返答待ちを捨て、次の世代だけを通す', async t => {
  const { live, post, talk, speech, ended } = await open(t)
  await talk('こんにちは')
  await ended(1)
  const pending = [talk('遅い'), talk('その次')]
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await post('/stop', {})).status, 204)
  assert.deepEqual(await Promise.all(pending), Array(2).fill({ status: 'dropped', reason: 'stale' }))
  assert.equal(live.snapshot().speech.epoch, 1)
  const next = await talk('続き')
  assert.deepEqual([next.reply.epoch, next.reply.text], [1, '3件目'])
  await ended(2)
  assert.deepEqual(speech.map(({ kind, epoch }) => kind + epoch), ['start0', 'end0', 'cancelAll1', 'start1', 'end1'])
})

test('停止した依頼の worker が後から落ちても、次の依頼を作り直した worker で続ける', async t => {
  const { live, conversation, post, talk, ended } = await open(t)
  const workers: Worker[] = []
  const count = (worker: Worker & { threadName?: string }) => { if (worker.threadName === 'talk') workers.push(worker) }
  process.on('worker', count)
  t.after(() => process.off('worker', count))
  await talk('こんにちは')
  await ended(1)
  const { sessionId } = live.snapshot()
  const stopped = talk('遅れて落ちる')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await post('/stop', {})).status, 204)
  assert.deepEqual(await stopped, { status: 'dropped', reason: 'stale' })
  const next = await talk('続き')
  assert.deepEqual([next.status, next.reply?.text, next.reply?.epoch], ['replied', '3件目', 1])
  assert.equal(live.snapshot().sessionId, sessionId)
  assert.deepEqual(conversation.history().map(({ content }) => content), ['こんにちは', '1件目', '続き', '3件目'])
  // The stopped request, which would end its worker again, is not repeated.
  assert.equal(workers.length, 2)
})

test('停止した依頼は、次の依頼が来る前に worker が落ちても推論し直さない', async t => {
  const { conversation, post, talk, ended } = await open(t)
  const workers: Worker[] = []
  const count = (worker: Worker & { threadName?: string }) => { if (worker.threadName === 'talk') workers.push(worker) }
  process.on('worker', count)
  t.after(() => process.off('worker', count))
  await talk('こんにちは')
  await ended(1)
  const stopped = talk('遅れて落ちる')
  await new Promise(resolve => setTimeout(resolve, 100))
  const gone = new Promise(resolve => workers[0]!.once('exit', resolve))
  await post('/stop', {})
  assert.deepEqual(await stopped, { status: 'dropped', reason: 'stale' })
  await gone
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(workers.length, 1)
  const next = await talk('続き')
  assert.deepEqual([next.status, next.reply?.text], ['replied', '3件目'])
  assert.deepEqual(conversation.history().map(({ content }) => content), ['こんにちは', '1件目', '続き', '3件目'])
  assert.equal(workers.length, 2)
})

/** What an output page is told, as it arrives. */
async function listen(t: TestContext, url: string) {
  const abort = new AbortController()
  t.after(() => abort.abort())
  const seen: { event: string, data: any }[] = []
  const reader = (await fetch(url, { signal: abort.signal })).body!.pipeThrough(new TextDecoderStream()).getReader()
  void (async () => {
    let text = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      const packets = (text + value).split('\n\n')
      text = packets.pop()!
      for (const packet of packets) {
        seen.push({ event: packet.match(/^event: (.*)$/m)?.[1] ?? 'message', data: JSON.parse(packet.match(/^data: (.*)$/m)![1]!) })
      }
    }
  })().catch(() => {})
  const until = async (event: string, count = 1) => {
    for (;;) {
      const found = seen.filter(packet => packet.event === event)
      if (found.length >= count) return found.map(({ data }) => data)
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  }
  return { seen, until }
}

test('開始前に声を作れなかった発話だけを記録から外し、前後の発話と世代は変えない', async t => {
  const { live, conversation, post, talk, speech, ended } = await open(t, 700)
  const say = async (text: string) => (await (await post('/say', { text })).json()).voice
  await talk('こんにちは')
  const voices = await Promise.all(['一', '声にならない', '声が終わらない', '四'].map(say))
  assert.deepEqual(voices, ['ready', 'failed', 'timeout', 'ready'])
  await ended(3)
  assert.deepEqual(speech.map(packet => packet.kind === 'start' ? packet.caption : packet.kind), ['1件目', 'end', '一', 'end', '四', 'end'])
  assert.equal(live.snapshot().speech.epoch, 0)
  assert.equal((await talk('続き')).reply.text, '3件目')
  assert.equal(conversation.history().length, 4)
})

test('声にできなかった返答は、次の返答の履歴に残らない', async t => {
  const { runtime, conversation, talk } = await open(t)
  await rename(join(runtime, 'js/tts.mjs'), join(runtime, 'js/away'))
  const lost = await talk('こんにちは')
  assert.deepEqual([lost.status, lost.voice], ['replied', 'failed'])
  assert.deepEqual(conversation.history(), [])
  await rename(join(runtime, 'js/away'), join(runtime, 'js/tts.mjs'))
  const next = await talk('もう一度')
  assert.deepEqual([next.reply.text, next.voice], ['1件目', 'ready'])
})

test('予約と音声は出力側だけへ渡し、終了・取消の後は読めない', async t => {
  const { live, origin, post, talk, ended } = await open(t)
  const output = await listen(t, live.output + 'events')
  const control = await listen(t, origin + '/events')
  await talk('こんにちは')
  const [reserved] = await output.until('reserve')
  assert.deepEqual(Object.keys(reserved).sort(), ['audioId', 'epoch', 'sessionId', 'utteranceId'])
  assert.deepEqual(output.seen.filter(({ event }) => event === 'speech'), [])
  const url = live.output + 'audio/' + reserved.audioId
  const response = await fetch(url)
  assert.deepEqual([response.status, response.headers.get('content-type')], [200, 'audio/wav'])
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.deepEqual([bytes.toString('latin1', 0, 4), bytes.length], ['RIFF', 44 + 9600])
  assert.equal((await fetch(`${origin}/audio/${reserved.audioId}`)).status, 404)
  assert.equal((await fetch(live.output + 'audio/')).status, 404)
  assert.equal((await fetch(url, { method: 'POST' })).status, 405)
  const [start] = await output.until('speech')
  assert.deepEqual([start.kind, start.caption, start.audioId, start.utteranceId],
    ['start', '1件目', reserved.audioId, reserved.utteranceId])
  await ended(1)
  assert.equal((await fetch(url)).status, 404)

  // Cancelled while it was only reserved: it never starts, and its audio is gone.
  await talk('次')
  const [, second] = await output.until('reserve', 2)
  assert.equal((await fetch(live.output + 'audio/' + second.audioId)).status, 200)
  await post('/stop', {})
  assert.equal((await fetch(live.output + 'audio/' + second.audioId)).status, 404)
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.deepEqual((await output.until('speech', 3)).map(({ kind }) => kind), ['start', 'end', 'cancelAll'])
  assert.equal(control.seen.filter(({ event }) => event === 'reserve').length, 0)
})

test('口は鳴っている発話の間だけ声に合わせて動き、終了と停止で戻る', async t => {
  const { live, post, talk, ended } = await open(t)
  const { modelId } = await (await post('/model/inx', header())).json()
  await post('/model/commit', { modelId })
  const mouths: (number | undefined)[] = []
  const watch = setInterval(() => mouths.push(live.snapshot().actor!.pose.mouth?.value), 5)
  t.after(() => clearInterval(watch))
  await talk('こんにちは')
  assert.equal(live.snapshot().actor!.pose.mouth, undefined)
  await ended(1)
  assert.equal(live.snapshot().actor!.pose.mouth, undefined)
  assert(Math.max(...mouths.map(value => value ?? 0)) > 0.5)
  await talk('次')
  while (!live.snapshot().actor!.pose.mouth) await new Promise(resolve => setTimeout(resolve, 5))
  await post('/stop', {})
  assert.equal(live.snapshot().actor!.pose.mouth, undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(live.snapshot().actor!.pose.mouth, undefined)
})

test('顔の値は部位別に反映し、手動固定と発話中の口を優先し、途切れたら元へ戻す', async t => {
  const { live, post, talk } = await open(t)
  const { modelId } = await (await post('/model/inx', header(2, 16, [yaw]))).json()
  await post('/model/commit', { modelId })
  let channels: object | undefined
  const camera = setInterval(() => { if (channels) void post('/track', { channels, ageMs: 5 }) }, 20)
  t.after(() => clearInterval(camera))
  const pose = () => live.snapshot().actor!.pose
  const until = async (test: () => boolean) => {
    const end = performance.now() + 5000
    while (!test()) {
      assert(performance.now() < end, JSON.stringify(pose()))
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  const tracked = (part: 'yaw' | 'mouth', value: number) =>
    until(() => pose()[part]?.source === 'tracking' && Math.abs(pose()[part]!.value - value) < 1e-9)

  channels = { yaw: 15, jawOpen: 0.7 }
  await tracked('yaw', 15)
  await tracked('mouth', 2)
  const hold = (part: string, value: number | null) => post('/manual', { modelId, part, value })
  await hold('mouth', 0)
  assert.deepEqual([pose().mouth, pose().yaw!.source], [{ source: 'manual', value: 0 }, 'tracking'])
  // The voice takes the mouth from both, and only the mouth.
  await talk('こんにちは')
  await until(() => pose().mouth?.source === 'speech')
  assert.equal(pose().yaw!.source, 'tracking')
  await until(() => pose().mouth?.source === 'manual')
  await hold('mouth', null)
  await tracked('mouth', 2)
  // The operator looks a little to the side of the camera.
  assert.equal((await post('/track/neutral', { channels: { yaw: 15 } })).status, 204)
  await tracked('yaw', 0)

  // The face leaves while the voice goes on, and nothing of it stays.
  channels = undefined
  await until(() => !pose().yaw && !pose().mouth)
  assert.equal(live.snapshot().actor!.model.id, modelId)
  channels = { yaw: -15 }
  await tracked('yaw', -30)
})

test('顔の値は操作側だけから、正しい形のときだけ受け付ける', async t => {
  const { live, origin, post } = await open(t)
  const { modelId } = await (await post('/model/inx', header(2, 16, [yaw]))).json()
  await post('/model/commit', { modelId })
  const { revision } = live.snapshot()
  for (const body of [{ channels: { yaw: 500 }, ageMs: 0 }, { channels: { other: 1 }, ageMs: 0 }, { channels: null, ageMs: 0 },
    { channels: { yaw: 5 } }, { channels: { yaw: 5 }, ageMs: -1 }]) assert.equal((await post('/track', body)).status, 400)
  assert.equal((await post('/track/neutral', { channels: { yaw: '1' } })).status, 400)
  const good = { channels: { yaw: 5 }, ageMs: 0 }
  assert.equal((await post('/track', good, { Origin: origin })).status, 403)
  assert.equal((await fetch(live.output + 'track', { method: 'POST', body: JSON.stringify(good) })).status, 405)
  // The outputs never load the detector.
  for (const path of ['camera.js', 'mediapipe/vision_bundle.mjs']) {
    assert.equal((await fetch(live.output + path)).status, 404)
    assert.deepEqual([(await fetch(origin + '/' + path)).status, (await fetch(origin + '/' + path)).headers.get('content-type')], [200, 'text/javascript'])
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(live.snapshot().revision, revision)
})
