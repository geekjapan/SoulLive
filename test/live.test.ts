import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Worker } from 'node:worker_threads'
import type { SpeechPacket } from '../src/contract.js'
import { connect } from '../src/live.js'
import { start, type Live } from '../src/server.js'
import { fileSettings, type SettingsStore } from '../src/settings.js'
import { header } from './header.js'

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

async function open(t: TestContext, timeoutMs?: number, settings?: SettingsStore) {
  const runtime = await mkdtemp(join(tmpdir(), 'soullive-live-'))
  await mkdir(join(runtime, 'js'))
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime, 'js/llm.mjs'), llm)
  await writeFile(join(runtime, 'js/asr.mjs'), asr)
  await writeFile(join(runtime, 'js/tts.mjs'), tts)
  const live = await start(0, 0)
  const joined = connect(live, { runtime, models: runtime, ...timeoutMs && { timeoutMs }, ...settings && { settings } })
  let stopped = false
  /** Ends this service as a restart does. */
  const stop = () => {
    if (stopped) return
    stopped = true
    joined.close()
    live.close()
  }
  t.after(async () => {
    stop()
    await rm(runtime, { recursive: true })
  })
  const { origin, hash } = new URL(live.control)
  const headers = { Origin: origin, 'X-Control-Key': hash.slice(1) }
  /** What the service calls a control page that opens now. */
  const issue = async () => (await (await fetch(origin + '/page', { method: 'POST', headers, body: '{}' })).json()).page as string
  /** Asks as the control page does: a stop counts from the moment it is pressed. */
  const page = await issue()
  let stops = 0
  const post = (path: string, body: object | Uint8Array, auth: Record<string, string> = headers) => fetch(new URL(path, origin), {
    method: 'POST', headers: { 'X-Control-Page': `${page}.${path === '/stop' ? ++stops : stops}.${live.snapshot().speech.epoch}`, ...auth },
    body: body instanceof Uint8Array ? body as BodyInit : JSON.stringify(body)
  })
  const talk = async (text: string) => (await post('/talk', { text })).json()
  const speech: SpeechPacket[] = []
  live.onSpeech(packet => { speech.push(packet) })
  /** Waits until count utterances have ended. */
  const ended = async (count: number) => {
    while (speech.filter(({ kind }) => kind === 'end').length < count) await new Promise(resolve => setTimeout(resolve, 5))
  }
  return { ...joined, stop, live, origin, runtime, headers, issue, post, talk, speech, ended }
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

  for (const path of ['/talk', '/hear', '/say', '/stop', '/page']) {
    assert.equal((await post(path, { text: 'x' }, { ...headers, 'X-Control-Key': 'x' })).status, 403)
    assert.equal((await post(new URL(path, live.output).href, { text: 'x' })).status, 405)
    assert.equal((await fetch(origin + path)).status, 404)
  }
  assert.equal((await post('/talk', { text: 'あ'.repeat(2000) })).status, 413)
  assert.equal((await post('/hear', new Uint8Array(640002))).status, 413)
  for (const [path, body] of [['/talk', {}], ['/say', { text: ' ' }], ['/say', { text: 1 }], ['/hear', new Uint8Array(3)]] as const) {
    assert.equal((await post(path, body)).status, 400)
  }
  // The refused stop did nothing by itself. The next request that is let in tells of it.
  assert.deepEqual(speech.slice(6).map(({ kind }) => kind), ['cancelAll'])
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
  await ended(2)
  assert.equal(live.snapshot().actor?.pose.mouth?.value, 1)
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

/**
 * Sends the headers of a request on a connection of its own and returns once the service has taken them. Its 100 Continue
 * tells that: it goes out right before the request is handled. finish sends the body and reads the answer. from is the page
 * and its stops. It knows of every stop so far, unless epoch says otherwise.
 */
async function begin(live: Pick<Live, 'control' | 'snapshot'>, path: string, from: string | undefined, body: Buffer,
  { epoch = live.snapshot().speech.epoch, ...more }: { epoch?: number, agent?: Agent } = {}) {
  const { port, origin, hash } = new URL(live.control)
  const req = request({
    host: '127.0.0.1', port, path, method: 'POST', agent: false, ...more, headers: {
      Origin: origin, 'X-Control-Key': hash.slice(1), ...from && { 'X-Control-Page': `${from}.${epoch}` },
      'Content-Length': body.length, Expect: '100-continue'
    }
  })
  const answer = new Promise<{ status: number, json: any }>((resolve, reject) => {
    req.on('error', reject)
    req.on('response', async res => {
      let text = ''
      for await (const chunk of res) text += chunk
      resolve({ status: res.statusCode!, json: text && JSON.parse(text) })
    })
  })
  answer.catch(() => {})
  req.flushHeaders()
  await Promise.race([once(req, 'continue'), answer])
  return {
    half: () => new Promise(resolve => req.write(body.subarray(0, body.length / 2), resolve)),
    cut: () => { req.destroy() },
    finish(sent = 0) {
      req.end(body.subarray(sent))
      return answer
    }
  }
}
const line = (text: string) => Buffer.from(JSON.stringify({ text }))
/** The three ways to ask for speech, and what each says about one that was stopped. */
const ways = [
  { path: '/talk', body: line('文章'), stale: { status: 'dropped', reason: 'stale' } },
  { path: '/hear', body: Buffer.alloc(6400, 1), stale: { status: 'dropped', reason: 'stale' } },
  { path: '/say', body: line('手動'), stale: { voice: 'stale' } }
]
const nothing = Buffer.from('{}')

for (const { path, body, stale } of ways) {
  test(`${path}: 停止より前の依頼は、停止より先に届いても後に届いても捨て、発話にしない`, async t => {
    const { live, issue, conversation, speech, ended } = await open(t)
    const page = await issue()
    const early = await begin(live, path, page + '.0', body)
    await early.half()
    assert.equal((await (await begin(live, '/stop', page + '.1', nothing)).finish()).status, 204)
    const late = await begin(live, path, page + '.0', body)
    assert.deepEqual((await early.finish(body.length / 2)).json, stale)
    assert.deepEqual((await late.finish()).json, stale)
    const next = (await (await begin(live, path, page + '.1', body)).finish()).json
    assert.equal(next.voice, 'ready')
    await ended(1)
    assert.deepEqual(speech.map(({ kind, epoch }) => kind + epoch), ['cancelAll1', 'start1', 'end1'])
    assert.equal(conversation.history().length, path === '/say' ? 0 : 2)
  })

  test(`${path}: 停止より後の依頼は、停止より先に届いてもその時に停止を効かせて答え、遅れた停止では消えない`, async t => {
    const { live, issue, speech, ended } = await open(t)
    const page = await issue()
    const before = await begin(live, path, page + '.0', body)
    const next = await begin(live, path, page + '.1', body)
    assert.equal(live.snapshot().speech.epoch, 1)
    const stop = await begin(live, '/stop', page + '.1', nothing)
    assert.equal(live.snapshot().speech.epoch, 1)
    assert.equal((await stop.finish()).status, 204)
    assert.deepEqual((await before.finish()).json, stale)
    assert.equal((await next.finish()).json.voice, 'ready')
    await ended(1)
    assert.deepEqual(speech.map(({ kind, epoch }) => kind + epoch), ['cancelAll1', 'start1', 'end1'])
  })
}

test('続けて押した停止が逆の順に届いても、最後の停止より後の依頼だけに答える', async t => {
  const { live, issue, speech, ended } = await open(t)
  const page = await issue()
  assert.equal((await (await begin(live, '/stop', page + '.3', nothing)).finish()).status, 204)
  const kept = await begin(live, '/say', page + '.3', line('最後の停止の後'))
  for (const count of [1, 2]) {
    assert.equal((await (await begin(live, '/stop', `${page}.${count}`, nothing)).finish()).status, 204)
    const between = await begin(live, '/say', `${page}.${count}`, line('停止の間'))
    assert.deepEqual((await between.finish()).json, { voice: 'stale' })
  }
  assert.equal((await kept.finish()).json.voice, 'ready')
  await ended(1)
  assert.deepEqual(speech.map(packet => packet.kind === 'start' ? packet.caption : packet.kind + packet.epoch), ['cancelAll1', '最後の停止の後', 'end1'])
})

test('本文の途中で切れた依頼は捨て、停止の前後どちらで切れても次の依頼に答える', async t => {
  const { live, issue, speech, ended } = await open(t)
  const page = await issue()
  const [first, second] = [await begin(live, '/hear', page + '.0', ways[1]!.body), await begin(live, '/talk', page + '.0', ways[0]!.body)]
  await Promise.all([first.half(), second.half()])
  first.cut()
  assert.equal((await (await begin(live, '/stop', page + '.1', nothing)).finish()).status, 204)
  second.cut()
  const next = (await (await begin(live, '/talk', page + '.1', line('次'))).finish()).json
  assert.deepEqual([next.status, next.reply.text, next.voice], ['replied', '1件目', 'ready'])
  await ended(1)
  assert.deepEqual(speech.map(({ kind }) => kind), ['cancelAll', 'start', 'end'])
})

test('複数の操作画面の間では、サービスに届いた順に停止を効かせる', async t => {
  const { live, issue, speech, ended } = await open(t)
  const [one, other] = [await issue(), await issue()]
  const before = await begin(live, '/say', one + '.0', line('停止の前に届いた'))
  assert.equal((await (await begin(live, '/stop', other + '.1', nothing)).finish()).status, 204)
  const after = await begin(live, '/say', one + '.0', line('停止の後に届いた'))
  assert.deepEqual((await before.finish()).json, { voice: 'stale' })
  assert.equal((await after.finish()).json.voice, 'ready')
  await ended(1)
  assert.deepEqual(speech.filter(({ kind }) => kind === 'start').map(packet => packet.kind === 'start' && packet.caption), ['停止の後に届いた'])
})

test('別の画面の停止より前に押した依頼は、ブラウザーの中で待たされて後から届いても捨て、自分の停止とは区別する', async t => {
  const { live, issue, speech } = await open(t)
  const [one, other, third] = [await issue(), await issue(), await issue()]
  for (const { path, body, stale } of ways) {
    const { epoch } = live.snapshot().speech
    await asks(live, '/stop', `${other}.${epoch + 1}`)
    // It was pressed before this page knew of the stop. Once it does, the operator may go on.
    assert.deepEqual((await (await begin(live, path, one + '.0', body, { epoch })).finish()).json, stale)
    assert.equal((await (await begin(live, path, one + '.0', body)).finish()).json.voice, 'ready')
  }
  // The page that stopped goes on at once, although it has not heard of its own epoch yet.
  const { epoch } = live.snapshot().speech
  await asks(live, '/stop', third + '.1')
  assert.equal((await asks(live, '/say', third + '.1', { epoch })).json.voice, 'ready')
  await asks(live, '/stop', third + '.2')
  assert.equal((await asks(live, '/say', third + '.2', { epoch })).json.voice, 'ready')
  // Its own stops do not hide the one of another page before them.
  assert.deepEqual((await asks(live, '/say', third + '.2', { epoch: epoch - 1 })).json, { voice: 'stale' })
  await asks(live, '/stop', one + '.1')
  assert.deepEqual((await asks(live, '/say', third + '.2', { epoch: epoch + 2 })).json, { voice: 'stale' })
  assert.equal((await asks(live, '/say', third + '.2')).json.voice, 'ready')
  assert.equal(speech.filter(({ kind }) => kind === 'cancelAll').length, 6)
})

test('操作画面は1本の接続でイベントを受け取り、キーと送信元が正しい時だけそこから停止する', async t => {
  const { live, issue, headers } = await open(t)
  const page = await issue()
  const { origin, port } = new URL(live.control)
  const key = headers['X-Control-Key']
  const epoch = () => live.snapshot().speech.epoch
  const connect = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers: { Origin: origin } } as unknown as string)
    t.after(() => socket.close())
    const seen: { event: string, data: any }[] = []
    let wake = () => {}
    socket.onmessage = ({ data }) => {
      const [, event = 'message', json] = data.match(/^(?:event: (.*)\n)?data: (.*)\n\n$/)
      seen.push({ event, data: JSON.parse(json) })
      wake()
    }
    const closed = new Promise<void>(resolve => { socket.onclose = () => resolve() })
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(Error()) })
    const until = async (event: string, count = 1) => {
      while (seen.filter(one => one.event === event).length < count) await new Promise<void>(resolve => { wake = resolve })
      return seen.filter(one => one.event === event)[count - 1]!.data
    }
    return { socket, seen, until, closed }
  }
  const { socket, until } = await connect()
  assert.equal((await until('message')).sessionId, live.sessionId)
  await until('outputs')
  const stop = (id: number, more: object = {}) => socket.send(JSON.stringify({ stop: id, key, page: page + '.1.0', ...more }))
  const early = await begin(live, '/say', page + '.0', line('停止の前'))
  stop(1)
  assert.deepEqual(await until('stopped'), { id: 1, outcome: 'ok' })
  assert.equal(epoch(), 1)
  assert.equal((await until('speech')).kind, 'cancelAll')
  assert.deepEqual((await early.finish()).json, { voice: 'stale' })
  // The same stop over the other way finds nothing left to do.
  assert.equal((await asks(live, '/stop', page + '.1')).status, 204)
  assert.equal(epoch(), 1)
  assert.equal((await asks(live, '/say', page + '.1')).json.voice, 'ready')
  stop(2, { key: 'x' })
  assert.deepEqual(await until('stopped', 2), { id: 2, outcome: 'forbidden' })
  assert.equal(epoch(), 1)
  // A page that is not known can stop here too.
  stop(3, { page: undefined })
  assert.deepEqual(await until('stopped', 3), { id: 3, outcome: 'ok' })
  assert.equal(epoch(), 2)
  // A state is longer than a short frame.
  live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch: 3, atMs: live.now() })
  for (const wrong of ['x', '{}', '{"stop":"1"}', ' '.repeat(1100), ' '.repeat(70000), Buffer.from('x')]) {
    const bad = await connect()
    bad.socket.send(wrong)
    await bad.closed
  }

  const upgrade = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==' }
  const answer = (url: string, more: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const req = request(new URL(url), { headers: { Origin: origin, ...upgrade, ...more } })
    req.on('error', reject)
    req.on('response', res => { res.destroy(); resolve(res.statusCode!) })
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode!) })
    req.end()
  })
  assert.equal(await answer(origin + '/events', {}), 101)
  for (const [more, status] of [[{ Origin: 'http://example.com' }, 403], [{ Origin: 'null' }, 403], [{ Host: 'localhost:' + port }, 403],
    [{ 'Sec-WebSocket-Version': '8' }, 400]] as const) assert.equal(await answer(origin + '/events', more), status)
  assert.equal(await answer(origin + '/stop', {}), 403)
  // The outputs have no such way.
  assert.notEqual(await answer(live.output + 'events', { Origin: live.output.slice(0, -1), Accept: 'x' }), 101)
  live.close()
})

test('停止は本文を待たずに効き、本文の長さと上限は他の経路と同じに調べて接続を続けて使える', async t => {
  const { live, issue } = await open(t)
  const page = await issue()
  const epoch = () => live.snapshot().speech.epoch
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())
  const stop = await begin(live, '/stop', page + '.1', nothing, { agent })
  assert.equal(epoch(), 1)
  assert.equal((await stop.finish()).status, 204)
  const large = await begin(live, '/stop', page + '.2', Buffer.alloc(257, ' '), { agent })
  assert.equal(epoch(), 2)
  assert.equal((await large.finish()).status, 413)
  const empty = await begin(live, '/stop', page + '.3', Buffer.alloc(0), { agent })
  assert.equal(epoch(), 3)
  assert.equal((await empty.finish()).status, 400)
  const cut = await begin(live, '/stop', page + '.4', nothing)
  await cut.half()
  cut.cut()
  assert.equal(epoch(), 4)
  assert.equal((await (await begin(live, '/say', page + '.4', line('次'), { agent })).finish()).json.voice, 'ready')
})

/** Asks for path as the page from does, and returns the answer. */
const asks = async (live: Pick<Live, 'control' | 'snapshot'>, path: string, from: string | undefined, more?: { epoch?: number, agent?: Agent }) =>
  (await begin(live, path, from, path === '/hear' ? ways[1]!.body : line('文章'), more)).finish()

test('番号の形式が違う依頼は断り、停止はどの操作画面からでも、番号がなくてもすぐに効く', async t => {
  const { live, issue, headers, post } = await open(t)
  const page = await issue()
  const [session, number] = page.split('.') as [string, string]
  const epoch = () => live.snapshot().speech.epoch
  const wrong = [undefined, 'x', session, page, page + '.', page + '.-1', page + '.1.5', page + '.1e3', page + '.1234567890',
    page.slice(1) + '.1', `${page}.1, ${page}.2`, `${session}.${number}e0.0`]
  for (const from of wrong) for (const path of ['/talk', '/hear', '/say']) assert.equal((await asks(live, path, from)).status, 400, path + ' ' + from)
  assert.equal(epoch(), 0)
  // One that was never given out, one of another start of the service, and one that a request only claims.
  const unknown = [`${session}.${Number(number) + 1}`, `${session}.0`, `${randomUUID()}.${number}`]
  for (const from of unknown) for (const path of ['/talk', '/hear', '/say']) {
    for (const count of [0, 1]) assert.equal((await asks(live, path, `${from}.${count}`)).status, 410, path + ' ' + from)
  }
  assert.equal(epoch(), 0)
  let stopped = 0
  for (const from of [...wrong, ...unknown.map(from => from + '.1')]) {
    const stop = await begin(live, '/stop', from, nothing)
    assert.equal(epoch(), ++stopped)
    assert.equal((await stop.finish()).status, 204)
  }
  assert.equal((await post('/stop', {}, { ...headers, 'X-Control-Key': 'x' })).status, 403)
  assert.equal(epoch(), stopped)
  // None of that made a number valid or used one up.
  assert.equal(await issue(), unknown[0])
  assert.equal((await asks(live, '/say', unknown[0] + '.0')).json.voice, 'ready')
  assert.equal(epoch(), stopped)
})

test('上限の後に開いた操作画面も使え、使用中の画面は番号が古くても残り、外れた画面の依頼は発話しない', async t => {
  const { live, issue, speech } = await open(t)
  const [used, old] = [await issue(), await issue()]
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())
  await asks(live, '/stop', old + '.2')
  const pages: string[] = []
  // The one in use has the lowest number of all, and those after it go one by one.
  for (let count = 0; count < 1100; count++) {
    pages.push((await asks(live, '/page', undefined, { agent })).json.page)
    if (count % 500 === 0) assert.equal((await asks(live, '/stop', `${used}.${1 + count / 500}`, { agent })).status, 204)
  }
  const { epoch } = live.snapshot().speech
  const count = speech.length
  for (const path of ['/talk', '/hear', '/say']) for (const from of [old + '.0', old + '.1', old + '.2', old + '.3', pages[0] + '.0']) {
    assert.equal((await asks(live, path, from)).status, 410, path + ' ' + from)
  }
  assert.equal(live.snapshot().speech.epoch, epoch)
  assert.equal(speech.length, count)
  // Known are the newest ones and the one in use, with a gap of forgotten numbers between them.
  for (const from of [pages.at(-1) + '.0', pages.at(-1000) + '.0', used + '.3']) {
    for (const path of ['/talk', '/hear', '/say']) assert.equal((await asks(live, path, from)).json.voice, 'ready', path + ' ' + from)
  }
  assert.deepEqual((await asks(live, '/say', used + '.2')).json, { voice: 'stale' })
  // A forgotten page can still stop, and what it asks for stays unheard.
  assert.equal((await asks(live, '/stop', old + '.3')).status, 204)
  assert.equal(live.snapshot().speech.epoch, epoch + 1)
  assert.equal((await asks(live, '/say', old + '.3')).status, 410)
})

test('前に起動したサービスの操作画面を、番号が同じでも今の画面と区別する', async t => {
  const [before, now] = [await open(t), await open(t)]
  const [old, page] = [await before.issue(), await now.issue()]
  assert.equal(old.split('.')[1], page.split('.')[1])
  assert.equal((await asks(now.live, '/stop', page + '.1')).status, 204)
  for (const path of ['/talk', '/hear', '/say']) for (const count of [0, 1, 2]) {
    assert.equal((await asks(now.live, path, `${old}.${count}`)).status, 410)
  }
  assert.equal(now.live.snapshot().speech.epoch, 1)
  assert.equal((await asks(now.live, '/say', page + '.1')).json.voice, 'ready')
  assert.equal((await asks(now.live, '/stop', old + '.1')).status, 204)
  assert.equal(now.live.snapshot().speech.epoch, 2)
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
  // This output has the voice, so everything waits for its answer.
  const [{ id }] = await output.until('client')
  await post('/voice', { output: 1 })
  await fetch(`${live.output}voice?client=${id}&session=${live.sessionId}&count=1&sound=off&state=ready`)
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
  const [begin] = await output.until('begin')
  assert.equal(begin.utteranceId, reserved.utteranceId)
  assert.deepEqual(output.seen.filter(({ event }) => event === 'speech'), [])
  const atMs = Math.ceil(live.now()) + 100
  assert.equal((await fetch(`${live.output}began?client=${id}&session=${live.sessionId}&utterance=${reserved.utteranceId}&at=${atMs}`)).status, 204)
  const [start] = await output.until('speech')
  assert.deepEqual([start.kind, start.caption, start.audioId, start.utteranceId, start.atMs],
    ['start', '1件目', reserved.audioId, reserved.utteranceId, atMs])
  await ended(1)
  assert.equal((await fetch(url)).status, 404)

  // Cancelled while it was only reserved: it never starts, and its audio is gone.
  await talk('次')
  const [, second] = await output.until('reserve', 2)
  assert.equal((await fetch(live.output + 'audio/' + second.audioId)).status, 200)
  await post('/stop', {})
  assert.equal((await fetch(live.output + 'audio/' + second.audioId)).status, 404)
  await new Promise(resolve => setTimeout(resolve, 50))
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

test('main.ts の終了シグナル処理は live.silence() の前に joined.close() を呼び live.close() で閉じる', async t => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const dir = await mkdtemp(join(tmpdir(), 'soullive-main-shutdown-'))
  t.after(() => rm(dir, { recursive: true }))
  const loaderPath = join(dir, 'loader.mjs')
  const mainUrl = new URL('../src/main.js', import.meta.url).href
  await writeFile(loaderPath, `
import { register } from 'node:module'
const hook = \`
export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('/dist/src/main.js')) {
    if (specifier === './server.js') return { shortCircuit: true, url: 'main-test://server' }
    if (specifier === './live.js') return { shortCircuit: true, url: 'main-test://live' }
    if (specifier === './obs/memory.js') return { shortCircuit: true, url: 'main-test://memory' }
  }
  return nextResolve(specifier, context)
}
export async function load(url, context, nextLoad) {
  if (url === 'main-test://server') {
    return {
      shortCircuit: true, format: 'module',
      source: \\\`export async function start() {
        return {
          control: 'http://127.0.0.1:1/#k', output: 'http://127.0.0.1:2/',
          async silence() { globalThis.__shutdownOrder.push('live.silence') },
          close() { globalThis.__shutdownOrder.push('live.close') }
        }
      }\\\`
    }
  }
  if (url === 'main-test://live') {
    return {
      shortCircuit: true, format: 'module',
      source: \\\`export function connect() {
        return { close() { globalThis.__shutdownOrder.push('joined.close') } }
      }\\\`
    }
  }
  if (url === 'main-test://memory') {
    return { shortCircuit: true, format: 'module', source: 'export const fileMemory = () => ({})' }
  }
  return nextLoad(url, context)
}
\`
register('data:text/javascript,' + encodeURIComponent(hook))
`)
  const runnerPath = join(dir, 'run.mjs')
  await writeFile(runnerPath, `
globalThis.__shutdownOrder = []
process.exit = (code = 0) => {
  globalThis.__shutdownOrder.push('process.exit')
  process.stdout.write('ORDER:' + JSON.stringify(globalThis.__shutdownOrder) + '\\n')
  process.reallyExit(0)
}
await import(${JSON.stringify(mainUrl)})
process.emit('SIGTERM')
`)
  const { stdout } = await run(process.execPath, ['--import', loaderPath, runnerPath])
  const match = stdout.match(/ORDER:(\[[^\n]+\])/)
  assert(match, `expected ORDER output, got: ${stdout}`)
  const order = JSON.parse(match[1]!) as string[]
  assert.deepEqual(order, ['joined.close', 'live.silence', 'live.close', 'process.exit'])
})

test('会話返答の許可済み表情・視線・動作が発話中の姿勢へ同期反映され、終了・停止・次発話で残留しない', async t => {
  const runtime2 = await mkdtemp(join(tmpdir(), 'soullive-act-'))
  await mkdir(join(runtime2, 'js'))
  await writeFile(join(runtime2, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime2, 'js/asr.mjs'), asr)
  await writeFile(join(runtime2, 'js/llm.mjs'), 'export const load = async () => ({ reply: (_c, m) => m.at(-1).content })')
  await writeFile(join(runtime2, 'js/tts.mjs'), `
export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak() { return { audio: Float32Array.from({ length: 14400 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 } }
})`)
  const live2 = await start(0, 0)
  const joined2 = connect(live2, { runtime: runtime2, models: runtime2 })
  t.after(async () => { joined2.close(); live2.close(); await rm(runtime2, { recursive: true }) })
  const { origin, hash } = new URL(live2.control)
  const h = { Origin: origin, 'X-Control-Key': hash.slice(1) }
  const page = (await (await fetch(origin + '/page', { method: 'POST', headers: h, body: '{}' })).json()).page as string
  let stops = 0
  const ask2 = (path: string, body: object | Uint8Array) => fetch(new URL(path, origin), {
    method: 'POST',
    headers: { 'X-Control-Page': `${page}.${path === '/stop' ? ++stops : stops}.${live2.snapshot().speech.epoch}`, ...h },
    body: body instanceof Uint8Array ? body as BodyInit : JSON.stringify(body)
  })
  const inx2 = header(1, 16, [
    { name: 'ParamEyeLOpen', uuid: 2, min: [0, 0], max: [1, 1], defaults: [1, 0], bindings: [{}] },
    { name: 'ParamEyeROpen', uuid: 3, min: [0, 0], max: [1, 1], defaults: [1, 0], bindings: [{}] },
    { name: 'ParamAngleX', uuid: 4, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] },
    { name: 'ParamAngleY', uuid: 5, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] },
    { name: 'ParamAngleZ', uuid: 6, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] }
  ])
  const { modelId: mid2 } = await (await ask2('/model/inx', inx2)).json()
  assert.equal((await ask2('/model/commit', { modelId: mid2 })).status, 204)

  const packets: SpeechPacket[] = []
  live2.onSpeech(p => { packets.push(p) })
  const waitFor = async (pred: () => boolean, ms = 2500) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (pred()) return
      await new Promise(r => setTimeout(r, 10))
    }
    assert.fail('timed out waiting for pose: ' + JSON.stringify(live2.snapshot().actor?.pose))
  }

  const noSpeechOrAi = () => {
    const p = live2.snapshot().actor!.pose
    return p.mouth === undefined && Object.values(p).every(v => v?.source === 'idle')
  }
  // 1. Allowlisted expression + gaze + gesture sync with speech mouth and clear AI after end (leaving only idle).
  const r1 = await (await ask2('/talk', { text: '[smile][left][tilt]うれしい' })).json()
  assert.equal(r1.status, 'replied')
  assert.deepEqual(r1.reply.performance, { expression: 'smile', gaze: 'left', gesture: 'tilt' })
  await waitFor(() => {
    const p = live2.snapshot().actor!.pose
    return p.mouth?.source === 'speech' && p.yaw?.source === 'ai' && p.yaw.value < -5 && p.leftEye?.source === 'ai' && p.roll?.source === 'ai'
  })
  // After utterance ends, AI and speech sources clear cleanly with zero residue.
  await waitFor(() => packets.some(p => p.kind === 'end') && noSpeechOrAi())

  // 2. Interrupt via /stop immediately clears AI performance and mouth with zero residue.
  await ask2('/talk', { text: '[sad][right]ごめんね' })
  await waitFor(() => {
    const p = live2.snapshot().actor!.pose
    return p.mouth?.source === 'speech' && p.yaw?.source === 'ai' && p.yaw.value > 5
  })
  assert.equal((await ask2('/stop', {})).status, 204)
  assert.equal(noSpeechOrAi(), true, 'stop must clear AI performance and mouth immediately with zero residue')
  await new Promise(r => setTimeout(r, 80))
  assert.equal(noSpeechOrAi(), true)

  // 3. Consecutive utterance replaces previous expression/gaze with no old residue.
  const pA = ask2('/talk', { text: '[left]左を見るよ' })
  const pB = ask2('/talk', { text: '[right]次は右だよ' })
  await Promise.all([pA, pB])
  await waitFor(() => (live2.snapshot().actor!.pose.yaw?.value ?? 0) < -5)
  await waitFor(() => (live2.snapshot().actor!.pose.yaw?.value ?? 0) > 5)
  await waitFor(() => packets.filter(p => p.kind === 'end').length >= 3 && noSpeechOrAi())
})

test('手動・追跡・AI モード切替、校正・感度・反転、喪失復帰、待機呼吸瞬き、部位別優先順が機能する', async t => {
  const { live, post, talk, ended } = await open(t)
  const inx = header(1, 16, [
    { name: 'ParamEyeLOpen', uuid: 2, min: [0, 0], max: [1, 1], defaults: [1, 0], bindings: [{}] },
    { name: 'ParamEyeROpen', uuid: 3, min: [0, 0], max: [1, 1], defaults: [1, 0], bindings: [{}] },
    { name: 'ParamAngleX', uuid: 4, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] },
    { name: 'ParamAngleY', uuid: 5, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] },
    { name: 'ParamAngleZ', uuid: 6, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] }
  ])
  const { modelId } = await (await post('/model/inx', inx)).json()
  assert.equal((await post('/model/commit', { modelId })).status, 204)

  const snap = () => live.snapshot() as ReturnType<typeof live.snapshot> & { mode?: string }
  assert.equal(snap().mode, 'ai')

  // 1. Idle breathing & blinking runs in AI mode without touching mouth.
  const waitPose = async (pred: () => boolean, ms = 2500) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (pred()) return
      await new Promise(r => setTimeout(r, 15))
    }
    assert.fail('timed out waiting for pose: ' + JSON.stringify(snap().actor?.pose))
  }
  await waitPose(() => snap().actor!.pose.pitch?.source === 'idle' && snap().actor!.pose.mouth === undefined)

  // 2. Manual mode disables automatic sources (tracking/ai/idle), leaving only manual holds and speech mouth.
  assert.equal((await post('/mode', { mode: 'manual' })).status, 204)
  assert.equal(snap().mode, 'manual')
  await waitPose(() => Object.keys(snap().actor!.pose).length === 0)
  assert.equal((await post('/mode', { mode: 'bogus' })).status, 400)

  // 3. Tracking mode applies calibration, sensitivity, inversion, and per-part priority (manual > tracking > idle; speech mouth wins during speech).
  assert.equal((await post('/mode', { mode: 'tracking' })).status, 204)
  assert.equal((await post('/track/neutral', { channels: { yaw: 10, pitch: 0, roll: 0, jawOpen: 0, eyeBlinkLeft: 0, eyeBlinkRight: 0 } })).status, 204)
  assert.equal((await post('/track/tuning', { sensitivity: 1.5, inverted: { yaw: true } })).status, 200)
  assert.equal((await post('/manual', { modelId, part: 'leftEye', value: 0.25 })).status, 204)
  assert.equal((await post('/track', { channels: { yaw: 20, pitch: 0, roll: 0, jawOpen: 0.5, eyeBlinkLeft: 0, eyeBlinkRight: 0 }, ageMs: 0 })).status, 204)
  await waitPose(() => {
    const p = snap().actor!.pose
    return p.leftEye?.source === 'manual' && p.leftEye.value === 0.25 &&
      p.yaw?.source === 'tracking' && p.yaw.value < -5 &&
      p.mouth?.source === 'tracking' && p.mouth.value > 0
  })

  // Speech overrides mouth while tracking keeps yaw and manual keeps leftEye.
  await talk('こんにちは')
  await waitPose(() => {
    const p = snap().actor!.pose
    return p.mouth?.source === 'speech' && p.leftEye?.source === 'manual'
  })
  await ended(1)

  // 4. Face loss naturally returns tracking parts back to idle (no tracking source remains after timeout+return).
  await waitPose(() => {
    const p = snap().actor!.pose
    return p.yaw?.source !== 'tracking' && p.mouth?.source !== 'tracking' && p.leftEye?.source === 'manual'
  }, 2000)
})

test('調整設定の取得・部分更新・逆順POST保護・WS同期、変更時の非初期化、モード切替時の即時姿勢消去', async t => {
  const runtime2 = await mkdtemp(join(tmpdir(), 'soullive-tuning-'))
  await mkdir(join(runtime2, 'js'))
  await writeFile(join(runtime2, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime2, 'js/asr.mjs'), asr)
  await writeFile(join(runtime2, 'js/llm.mjs'), 'export const load = async () => ({ reply: (_c, m) => m.at(-1).content })')
  await writeFile(join(runtime2, 'js/tts.mjs'), `
export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak() { return { audio: Float32Array.from({ length: 24000 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 } }
})`)
  const live = await start(0, 0)
  const joined = connect(live, { runtime: runtime2, models: runtime2 })
  t.after(async () => { joined.close(); live.close(); await rm(runtime2, { recursive: true }) })
  const { origin, hash } = new URL(live.control)
  const h = { Origin: origin, 'X-Control-Key': hash.slice(1) }
  const page = (await (await fetch(origin + '/page', { method: 'POST', headers: h, body: '{}' })).json()).page as string
  let stops2 = 0
  const post2 = (path: string, body: object | Uint8Array) => fetch(new URL(path, origin), {
    method: 'POST',
    headers: { 'X-Control-Page': `${page}.${path === '/stop' ? ++stops2 : stops2}.${live.snapshot().speech.epoch}`, ...h },
    body: body instanceof Uint8Array ? body as BodyInit : JSON.stringify(body)
  })
  const inx = header(1, 16, [
    { name: 'ParamEyeLOpen', uuid: 2, min: [0, 0], max: [1, 1], defaults: [1, 0], bindings: [{}] },
    { name: 'ParamEyeROpen', uuid: 3, min: [0, 0], max: [1, 1], defaults: [1, 0], bindings: [{}] },
    { name: 'ParamAngleX', uuid: 4, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] },
    { name: 'ParamAngleY', uuid: 5, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] },
    { name: 'ParamAngleZ', uuid: 6, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] }
  ])
  const { modelId } = await (await post2('/model/inx', inx)).json()
  assert.equal((await post2('/model/commit', { modelId })).status, 204)

  // Read current tuning, partial merge across tabs, and out-of-order seq protection.
  const initRes = await post2('/track/tuning', {})
  assert.equal(initRes.status, 200, 'POST /track/tuning {} must return current tuning JSON')
  assert.deepEqual(await initRes.json(), { sessionId: live.sessionId, sensitivity: 1, inverted: {}, version: 0 })

  const rA = await post2('/track/tuning', { client: 'tabA', seq: 1, sensitivity: 1.8 })
  assert.equal(rA.status, 200)
  assert.deepEqual(await rA.json(), { sessionId: live.sessionId, sensitivity: 1.8, inverted: {}, version: 1 })

  // Tab B sets inverted.mouth without touching sensitivity.
  const rB = await post2('/track/tuning', { client: 'tabB', seq: 1, inverted: { mouth: true } })
  assert.equal(rB.status, 200)
  assert.deepEqual(await rB.json(), { sessionId: live.sessionId, sensitivity: 1.8, inverted: { mouth: true }, version: 2 })

  // Out-of-order POST from tabA: seq 3 arrives BEFORE seq 2 -> seq 2 must be ignored!
  const r3 = await post2('/track/tuning', { client: 'tabA', seq: 3, sensitivity: 2.2 })
  assert.deepEqual(await r3.json(), { sessionId: live.sessionId, sensitivity: 2.2, inverted: { mouth: true }, version: 3 })
  const r2 = await post2('/track/tuning', { client: 'tabA', seq: 2, sensitivity: 0.4 })
  assert.deepEqual(await r2.json(), { sessionId: live.sessionId, sensitivity: 2.2, inverted: { mouth: true }, version: 3 }, 'stale lower seq must not overwrite newer intent')

  // Control serves cache-busted vision_bundle.mjs retry query; output and invalid query return 404.
  assert.equal((await fetch(origin + '/mediapipe/vision_bundle.mjs?try=2')).status, 200)
  assert.equal((await fetch(origin + '/mediapipe/vision_bundle.mjs?try=0')).status, 404)
  assert.equal((await fetch(live.output + 'mediapipe/vision_bundle.mjs?try=2')).status, 404)

  // WebSocket control client receives current 'tuning' on connect and on update.
  const ws = new WebSocket(origin.replace('http', 'ws') + '/events', { headers: { Origin: origin } } as never)
  t.after(() => ws.close())
  const wsEvents: { name: string, data: unknown }[] = []
  ws.addEventListener('message', ({ data }) => {
    const m = String(data).match(/^(?:event: (.*)\n)?(?:id: .*\n)?data: (.*)\n\n$/)
    if (m) wsEvents.push({ name: m[1] ?? 'message', data: JSON.parse(m[2]!) })
  })
  const wait = async (pred: () => boolean, ms = 2000, msg = 'timeout') => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (pred()) return
      await new Promise(r => setTimeout(r, 10))
    }
    assert.fail(msg + ': ' + JSON.stringify(live.snapshot().actor?.pose))
  }
  await wait(() => wsEvents.some(e => e.name === 'tuning'), 1500, 'WS must send tuning on connect')
  assert.deepEqual(wsEvents.find(e => e.name === 'tuning')!.data, { sessionId: live.sessionId, sensitivity: 2.2, inverted: { mouth: true }, version: 3 })
  await post2('/track/tuning', { client: 'tabB', seq: 2, inverted: { yaw: true } })
  await wait(() => wsEvents.filter(e => e.name === 'tuning').length >= 2, 1500, 'WS must broadcast tuning updates')
  assert.deepEqual(wsEvents.filter(e => e.name === 'tuning').at(-1)!.data, { sessionId: live.sessionId, sensitivity: 2.2, inverted: { mouth: true, yaw: true }, version: 4 })

  // Tuning/neutral update during AI utterance must not reset active AI performance.
  await post2('/track/tuning', { sensitivity: 1, inverted: { mouth: false, yaw: false } })
  await post2('/talk', { text: '[smile][left]ずっと左を見るよ' })
  await wait(() => { const y = live.snapshot().actor!.pose.yaw; return y?.source === 'ai' && y.value < -5 }, 2500, 'AI yaw active')
  await post2('/track/tuning', { sensitivity: 1.5 })
  await post2('/track/neutral', { channels: { yaw: 0, pitch: 0, roll: 0, jawOpen: 0, eyeBlinkLeft: 0, eyeBlinkRight: 0 } })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(live.snapshot().actor!.pose.yaw?.source, 'ai', 'tuning/neutral update must not reset active AI performance')
  assert(live.snapshot().actor!.pose.yaw!.value < -5, 'AI yaw must not be reset to 0 on tuning/neutral change')

  // Switching AI -> manual clears AI pose within <= 100 ms.
  assert.equal((await post2('/mode', { mode: 'manual' })).status, 204)
  await wait(() => live.snapshot().actor!.pose.yaw === undefined, 100, 'switching ai -> manual must clear AI pose within 100ms')
  assert.equal((await post2('/stop', {})).status, 204)

  // Tracking tuning rebind and immediate mode-switch clear.
  assert.equal((await post2('/mode', { mode: 'tracking' })).status, 204)
  assert.equal((await post2('/track', { channels: { yaw: 20, pitch: 0, roll: 0, jawOpen: 0.5, eyeBlinkLeft: 0, eyeBlinkRight: 0 }, ageMs: 0 })).status, 204)
  await wait(() => { const y = live.snapshot().actor!.pose.yaw; return y?.source === 'tracking' && y.value > 5 }, 1000, 'tracking active')

  // Tuning change while tracking must NOT drop tracking state before next frame.
  await post2('/track/tuning', { inverted: { yaw: true } })
  await new Promise(r => setTimeout(r, 35))
  assert.equal(live.snapshot().actor!.pose.yaw?.source, 'tracking', 'tuning update must not wipe active tracking state')
  assert(live.snapshot().actor!.pose.yaw!.value < -5, 'tuning update should re-evaluate kept tracking state immediately')

  // Switching tracking -> manual clears tracking pose within <= 100 ms.
  assert.equal((await post2('/mode', { mode: 'manual' })).status, 204)
  await wait(() => live.snapshot().actor!.pose.yaw === undefined && live.snapshot().actor!.pose.mouth === undefined, 100,
    'switching tracking -> manual must clear tracking pose within 100ms')

  // Switching tracking -> ai clears tracking pose within <= 100 ms.
  assert.equal((await post2('/mode', { mode: 'tracking' })).status, 204)
  assert.equal((await post2('/track', { channels: { yaw: 20, pitch: 0, roll: 0, jawOpen: 0.5, eyeBlinkLeft: 0, eyeBlinkRight: 0 }, ageMs: 0 })).status, 204)
  await wait(() => live.snapshot().actor!.pose.yaw?.source === 'tracking', 1000, 'tracking active again')
  assert.equal((await post2('/mode', { mode: 'ai' })).status, 204)
  await wait(() => live.snapshot().actor!.pose.yaw?.source !== 'tracking' && live.snapshot().actor!.pose.mouth?.source !== 'tracking', 100,
    'switching tracking -> ai must clear tracking pose within 100ms')
})

test('出演モード・感度・反転・正面校正はサービスを起動し直しても残り、そのまま追跡に効く', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'soullive-settings-'))
  t.after(() => rm(dir, { recursive: true }))
  const file = join(dir, 'settings.json')
  const first = await open(t, undefined, fileSettings(file))
  assert.equal(first.live.snapshot().mode, 'ai')
  assert.equal((await first.post('/mode', { mode: 'tracking' })).status, 204)
  assert.equal((await first.post('/track/neutral', { channels: { yaw: 10 } })).status, 204)
  assert.equal((await first.post('/track/tuning', { sensitivity: 1.5, inverted: { yaw: true } })).status, 200)
  first.stop()

  const next = await open(t, undefined, fileSettings(file))
  assert.equal(next.live.snapshot().mode, 'tracking')
  const tuning = await (await next.post('/track/tuning', {})).json()
  assert.deepEqual(tuning, { sessionId: next.live.sessionId, sensitivity: 1.5, inverted: { yaw: true }, version: 0 })
  const inx = header(1, 16, [{ name: 'ParamAngleX', uuid: 4, min: [-30, 0], max: [30, 1], defaults: [0, 0], bindings: [{}] }])
  const { modelId } = await (await next.post('/model/inx', inx)).json()
  assert.equal((await next.post('/model/commit', { modelId })).status, 204)
  assert.equal((await next.post('/track', { channels: { yaw: 20 }, ageMs: 0 })).status, 204)
  // Calibrated at 10 and inverted, a turn to 20 looks the other way. Without the saved settings it would give +20.
  let yaw
  for (const end = Date.now() + 2000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 15))) {
    yaw = next.live.snapshot().actor!.pose.yaw
    if (yaw?.source === 'tracking' && Math.abs(yaw.value + 15) < 0.5) break
  }
  assert.equal(yaw?.source, 'tracking')
  assert(Math.abs(yaw.value + 15) < 0.5, `yaw ${yaw.value}`)
})

test('壊れた設定は使わずに既定値で起動し、次の変更で正しい内容に置き換える', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'soullive-settings-'))
  t.after(() => rm(dir, { recursive: true }))
  const file = join(dir, 'settings.json')
  await writeFile(file, '{"version":1,"mode":')
  const said = t.mock.method(console, 'error', () => {})
  const service = await open(t, undefined, fileSettings(file))
  assert.equal(said.mock.callCount(), 1)
  assert.equal(service.live.snapshot().mode, 'ai')
  assert.equal((await service.post('/mode', { mode: 'manual' })).status, 204)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')),
    { version: 1, mode: 'manual', tuning: { sensitivity: 1, inverted: {} }, neutral: {} })
})
