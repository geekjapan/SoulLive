import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as connectLive } from '../src/live.js'
import { readSettings } from '../src/settings.js'
import { start } from '../src/server.js'
import { maxBytes, receiveSpeech, syncSpeech, type OutputStatus, type Snapshot, type SpeechPacket } from '../src/contract.js'
import { bootName, fileMemory, somebody, type Kept, type Memory, type Run } from '../src/obs/memory.js'
import { guardMs, leaseMs } from '../src/obs/turn.js'
import { eye, header, yaw } from './header.js'

const idOf = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const

const pick = ({ connected, failed, restorable }: OutputStatus) => ({ connected, failed, restorable })

async function open(t: TestContext, memory?: Memory) {
  const live = await start(0, 0, memory)
  t.after(live.close)
  const { origin, hash } = new URL(live.control)
  const key = hash.slice(1)
  const headers = { Origin: origin, 'X-Control-Key': key }
  const post = async (path: string, body: BodyInit | object, auth: Record<string, string> = headers) => {
    const raw = body instanceof Uint8Array || typeof body === 'string' ? body as BodyInit : JSON.stringify(body)
    return (await fetch(new URL(path, origin), { method: 'POST', headers: auth, body: raw })).status
  }
  const load = async (bytes: Buffer) => {
    assert.equal(await post('/model/inx', bytes), 202)
    assert.equal(await post('/model/commit', { modelId: idOf(bytes) }), 204)
  }
  async function listen(url: string, before?: string) {
    const abort = new AbortController()
    t.after(() => abort.abort())
    const reader = (await fetch(url, { signal: abort.signal, ...before && { headers: { 'Last-Event-ID': before } } })).body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    async function next() {
      while (!text.includes('\n\n')) {
        const { value, done } = await reader.read()
        assert(!done)
        text += value
      }
      const end = text.indexOf('\n\n')
      const packet = text.slice(0, end)
      text = text.slice(end + 2)
      assert(!packet.includes(key))
      return { event: packet.match(/^event: (.*)$/m)?.[1] ?? 'message', data: JSON.parse(packet.replace(/^(event: .*\n)?(id: .*\n)?data: /, '')) }
    }
    async function until<T>(event: string): Promise<T> {
      for (;;) {
        const packet = await next()
        if (packet.event === event) return packet.data
      }
    }
    return { next, state: () => until<Snapshot>('message'), until, close: () => abort.abort() }
  }
  return { live, origin, key, headers, post, load, listen }
}

test('配信用のポートには操作画面・変更経路・操作キーを渡さない', async t => {
  const { live, origin, key, headers, post, load, listen } = await open(t)
  const input = header()
  const html = await (await fetch(live.output)).text()
  assert.doesNotMatch(html, /control|button|input|fieldset|<a /)
  assert(!html.includes(key))
  const firstPaint = await fetch(live.output + 'obs/start.js')
  assert.equal(firstPaint.status, 200)
  assert.match(firstPaint.headers.get('content-type') ?? '', /javascript/)
  assert.match(await firstPaint.text(), /export function firstOutputPaint/)
  for (const path of ['control.js', 'control.css', 'contract.js', 'model/inspect.js', 'output-url', '.env', 'server.js', 'model']) {
    assert.equal((await fetch(live.output + path)).status, 404)
  }
  for (const path of ['model/inx', 'model/commit', 'manual', 'scene', 'physics', 'output/reload', 'events']) {
    assert.equal(await post(live.output + path, input), 405)
  }
  assert.equal(await post('/model/inx', input, { ...headers, Origin: new URL(live.output).origin }), 403)
  assert.equal(await post('/model/inx', input, { ...headers, 'X-Control-Key': '' }), 403)
  await load(input)
  const output = await listen(live.output + 'events')
  const initial = await output.state()
  const modelId = idOf(input)
  assert.equal(initial.actor?.model.id, modelId)
  assert.deepEqual(initial.actor?.pose, {})
  const change = (id: string, value: unknown) => post('/manual', { modelId: id, part: 'mouth', value })
  assert.equal(await change('stale', 1), 409)
  for (const value of ['1', undefined, -2, 3]) assert.equal(await change(modelId, value), 400)
  assert.equal(await post('/model/inx', 'broken'), 400)
  assert.equal(await change(modelId, -1), 204)
  const updated = await output.state()
  assert.deepEqual(updated.actor?.pose.mouth, { source: 'manual', value: -1 })
  assert.equal(updated.revision, initial.revision + 1)
  assert(updated.atMs >= initial.atMs)
  assert.deepEqual(Buffer.from(await (await fetch(live.output + 'model/' + modelId)).arrayBuffer()), input)
})

test('Host 不一致・大きすぎる入力・形式の取り違えを拒否し、状態を変えない', async t => {
  const { live, origin, headers, post, load, listen } = await open(t)
  await load(header())
  const send = (base: string, options: object, write?: Uint8Array) => new Promise<number>((resolve, reject) => {
    const req = request(base, options, res => resolve(res.resume().statusCode!))
    req.on('error', reject)
    if (write) req.write(write)
    else req.end()
  })
  for (const base of [origin, live.output]) {
    assert.equal(await send(base, { headers: { Host: 'localhost:' + new URL(base).port } }), 403)
    assert.equal(await send(base, { headers: { Host: 'example.com' } }), 403)
  }
  const upload = (length: number) => send(origin + '/model/inx',
    { method: 'POST', headers: { ...headers, 'Content-Length': length } }, Buffer.alloc(16))
  assert.equal(await upload(maxBytes + 1), 413)
  assert.equal(await post('/manual', 'x'.repeat(257)), 413)
  assert.equal(await send(origin + '/model/inx',
    { method: 'POST', headers: { ...headers, 'Transfer-Encoding': 'chunked' } }), 400)
  // The address names the reader. A Soul2D file must not fall through from one to another.
  assert.equal(await post('/model/iki', header()), 400)
  assert.equal((await (await listen(live.output + 'events')).state()).revision, 1)
})

test('大きな本文を拒否しても、送り終えてから読む相手に理由の番号が毎回届く', async t => {
  const { live, origin, headers, load } = await open(t)
  await load(header())
  const before = live.snapshot().revision
  const { host, port } = new URL(origin)
  // Browsers look at the answer only after the last byte went out. A connection closed before that hides the answer.
  const send = async (size: number, key: string) => {
    const socket = connect(Number(port), '127.0.0.1')
    const done = new Promise(resolve => socket.on('close', resolve))
    let answer = ''
    let error: Error | undefined
    socket.on('error', reason => { error = reason })
    socket.on('data', data => { answer += data })
    const write = (data: Buffer | string) => new Promise(resolve => socket.write(data, resolve))
    await write(`POST /model/inx HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nX-Control-Key: ${key}\r\nContent-Length: ${size}\r\n\r\n`)
    for (let left = size; left > 0; left -= 1 << 20) {
      await write(Buffer.alloc(Math.min(left, 1 << 20)))
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    // The same connection still answers, so the refused body was read to its end.
    await write(`GET /output-url HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
    await done
    assert.equal(error, undefined)
    return [...answer.matchAll(/^HTTP\/1\.1 (\d+)/gm)].map(match => Number(match[1]))
  }
  const key = headers['X-Control-Key']
  for (const [size, auth, code] of [[8 << 20, '0'.repeat(64), 403], [maxBytes + 1, key, 413]] as const) {
    for (const answers of await Promise.all(Array.from({ length: 6 }, () => send(size, auth)))) assert.deepEqual(answers, [code, 200])
  }
  assert.equal(live.snapshot().revision, before)
})

test('描画の確認前は現在のモデルを保ち、同時投入では最後の候補だけを確定できる', async t => {
  const { live, post, load, listen } = await open(t)
  const [first, second, third] = [header(2), header(3), header(4)]
  await load(first)
  assert.equal(await post('/model/inx', second), 202)
  assert.equal((await fetch(live.output + 'model/' + idOf(second))).status, 404)
  assert.deepEqual(await Promise.all([post('/model/inx', 'broken'), post('/model/inx', third)]), [400, 202])
  assert.equal(await post('/model/commit', { modelId: idOf(second) }), 409)
  const before = await (await listen(live.output + 'events')).state()
  assert.equal(before.actor?.model.id, idOf(first))
  assert.equal(before.revision, 1)
  const both = await Promise.all([0, 1].map(() => post('/model/commit', { modelId: idOf(third) })))
  assert.deepEqual(both.sort(), [204, 409])
  assert.equal((await (await listen(live.output + 'events')).state()).actor?.model.id, idOf(third))
})

test('手動固定を部位ごとに解除すると追跡・AI・待機の順に戻る', async t => {
  const { live, post, load, listen } = await open(t)
  const bytes = header(2, 16, [eye, yaw])
  const modelId = idOf(bytes)
  await load(bytes)
  const output = await listen(live.output + 'events')
  await output.state()
  const manual = (part: string, value: number | null) => post('/manual', { modelId, part, value })
  assert.equal(await manual('mouth', 0), 204)
  await output.state()
  assert(live.perform(modelId, { tracking: { mouth: 1, leftEye: 0.5, yaw: 90, roll: 5 }, ai: { yaw: 3 }, idle: { yaw: Number.NaN } }))
  assert.deepEqual((await output.state()).actor?.pose, {
    mouth: { source: 'manual', value: 0 }, leftEye: { source: 'tracking', value: 0.5 }, yaw: { source: 'tracking', value: 30 }
  })
  assert.equal(await manual('mouth', null), 204)
  const released = await output.state()
  assert.deepEqual(released.actor?.pose.mouth, { source: 'tracking', value: 1 })
  assert.deepEqual(released.actor?.manual, {})
  live.perform(modelId, { ai: { yaw: 3 } })
  assert.deepEqual((await output.state()).actor?.pose, { yaw: { source: 'ai', value: 3 } })
  for (const part of ['roll', '__proto__', 'nose']) assert.equal(await manual(part, 0), 400)
  assert.equal(live.perform(idOf(header()), {}), false)
  assert.equal(await post('/scene', { x: 0.25, y: -0.5, scale: 2 }), 204)
  assert.deepEqual((await output.state()).scene, { id: 'default', x: 0.25, y: -0.5, scale: 2 })
  for (const scene of [{ x: 2, y: 0, scale: 1 }, { x: 0, y: 0, scale: 0 }, { x: 0, y: null, scale: 1 }]) {
    assert.equal(await post('/scene', scene), 400)
  }
  assert.equal(await post('/physics', { enabled: true }), 204)
  assert.equal((await output.state()).physics, true)
  assert.equal(await post('/physics', { enabled: 1 }), 400)
})

test('再接続した出力は取消世代と現在時刻を受け取り、次の発話だけを受理する', async t => {
  const { live, load, listen } = await open(t)
  const bytes = header(2, 16, [yaw])
  const modelId = idOf(bytes)
  await load(bytes)
  const { sessionId } = live
  const at = (utteranceId: string, epoch: number) => ({ utteranceId, epoch, atMs: live.now() })
  assert(live.publishSpeech(sessionId, { kind: 'start', ...at('u1', 0), caption: 'こんにちは', audioId: 'a1' }))
  const first = await listen(live.output + 'events')
  let state = syncSpeech(undefined, await first.state())
  assert.equal(state.active, null)
  live.perform(modelId, {}, { utteranceId: 'u1', epoch: 0, value: 1 })
  const speaking = (await first.state()).actor!
  assert.deepEqual(speaking.pose.mouth, { source: 'speech', value: 1 })
  assert.deepEqual(speaking.speechMouth, { epoch: 0, utteranceId: 'u1', fallback: null })
  live.perform(modelId, { tracking: { mouth: 0 }, ai: { yaw: 10 }, idle: { yaw: 2 } },
    { utteranceId: 'u1', epoch: 0, value: 1 })
  const withActing = (await first.state()).actor!
  assert.deepEqual(withActing.speechMouth?.fallback, { source: 'tracking', value: 0 })
  assert.deepEqual(withActing.speechActing, { epoch: 0, utteranceId: 'u1', fallback: { yaw: { source: 'idle', value: 2 } } })

  assert(live.publishSpeech(sessionId, { kind: 'cancelAll', epoch: 1, atMs: live.now() }))
  state = receiveSpeech(state, await first.until<SpeechPacket>('speech'))
  const cancelled = await first.state()
  assert.equal(syncSpeech(state, cancelled), state)
  assert.deepEqual(cancelled.actor?.pose, { mouth: { source: 'tracking', value: 0 }, yaw: { source: 'idle', value: 2 } })
  assert.equal(cancelled.actor?.speechActing, undefined)
  assert.equal(cancelled.actor?.speechMouth, undefined)
  first.close()

  // Late work from before the cancellation, another session and a repeated cancellation stay out.
  assert.equal(live.publishSpeech(sessionId, { kind: 'start', ...at('u1', 0) }), null)
  assert.equal(live.publishSpeech(sessionId, { kind: 'end', ...at('u1', 0) }), null)
  assert.equal(live.publishSpeech('other', { kind: 'start', ...at('u2', 1) }), null)
  assert.equal(live.publishSpeech(sessionId, { kind: 'cancelAll', epoch: 1, atMs: live.now() }), null)
  live.perform(modelId, {}, { utteranceId: 'u1', epoch: 0, value: 1 })

  await new Promise(resolve => setTimeout(resolve, 30))
  const again = await listen(live.output + 'events')
  const joined = await again.state()
  assert.deepEqual(joined.speech, { epoch: 1, seq: 2 })
  assert.deepEqual(joined.actor?.pose, {})
  assert(joined.sentAtMs >= joined.atMs + 25 && joined.sentAtMs <= live.now())
  state = syncSpeech(undefined, joined)
  assert(live.publishSpeech(sessionId, { kind: 'start', ...at('u2', 1), caption: '次です' }))
  state = receiveSpeech(state, await again.until<SpeechPacket>('speech'))
  assert.equal(state.active?.caption, '次です')
  assert.equal(syncSpeech(state, await again.state()), state)
  assert(live.publishSpeech(sessionId, { kind: 'end', ...at('u2', 1) }))
  assert.equal(receiveSpeech(state, await again.until<SpeechPacket>('speech')).active, null)
  assert.equal(live.publishSpeech(sessionId, { kind: 'start', ...at('u2', 1) }), null)
})

test('正常終了後の演技は元の発話IDと破棄した出力用の復元値を保つ', async t => {
  const { live, load } = await open(t)
  const bytes = header(2, 16, [yaw])
  const modelId = idOf(bytes)
  await load(bytes)
  const event = { epoch: 0, utteranceId: 'a' }
  assert(live.publishSpeech(live.sessionId, { ...event, kind: 'start', atMs: live.now() }))
  live.perform(modelId, { ai: { yaw: 12 }, idle: { yaw: 2 } }, { ...event, value: 1 })
  assert(live.publishSpeech(live.sessionId, { ...event, kind: 'end', atMs: live.now() }))

  live.perform(modelId, { ai: { yaw: 6 }, idle: { yaw: 2 } })
  const actor = live.snapshot().actor!
  assert.deepEqual(actor.pose.yaw, { source: 'ai', value: 6 })
  assert.deepEqual(actor.speechActing, { ...event, fallback: { yaw: { source: 'idle', value: 2 } } })
  assert.equal(actor.speechMouth, undefined)

  live.perform(modelId, { idle: { yaw: 2 } })
  const settled = live.snapshot().actor!
  assert.deepEqual(settled.pose.yaw, { source: 'idle', value: 2 })
  assert.equal(settled.speechActing, undefined)
})

test('同じプロセスの会話側へ、発話ごとの終了か取消を必ず届ける', async t => {
  const { live } = await open(t)
  const seen: string[] = []
  const stop = live.onSpeech(p => seen.push(p.kind + ':' + (p.kind === 'cancelAll' ? p.epoch : p.utteranceId)))
  const say = (utteranceId: string, epoch: number) =>
    live.publishSpeech(live.sessionId, { kind: 'start', utteranceId, epoch, atMs: live.now() })
  say('u1', 0)
  // The speech side never closed u1. The next utterance of the same epoch still passes.
  assert.equal(say('u2', 0)?.seq, 3)
  live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch: live.snapshot().speech.epoch + 1, atMs: live.now() })
  assert.equal(say('u3', 0), null)
  assert.equal(say('u3', 1)?.epoch, 1)
  assert.deepEqual(seen, ['start:u1', 'end:u1', 'start:u2', 'cancelAll:1', 'start:u3'])
  stop()
  live.publishSpeech(live.sessionId, { kind: 'end', utteranceId: 'u3', epoch: 1, atMs: live.now() })
  assert.equal(seen.length, 5)
})

test('通知先が次の発話を登録しても順序を保ち、例外で他の通知先を止めない', async t => {
  const { live } = await open(t)
  const logged = t.mock.method(console, 'error', () => {})
  const say = (utteranceId: string) =>
    live.publishSpeech(live.sessionId, { kind: 'start', utteranceId, epoch: 0, atMs: live.now() })
  const first: number[] = [], last: number[] = [], late: number[] = []
  live.onSpeech(({ seq }) => {
    first.push(seq)
    if (seq === 1) {
      assert(say('u2'))
      live.onSpeech(packet => late.push(packet.seq))
    }
    if (seq === 2) throw Error('injected')
  })
  const stop = live.onSpeech(() => { throw Error('every time') })
  live.onSpeech(({ seq }) => last.push(seq))
  assert.equal(say('u1')?.seq, 1)
  assert.deepEqual(first, [1, 2, 3])
  assert.deepEqual(last, [1, 2, 3])
  // Someone who starts to listen gets only what is issued afterwards.
  assert.deepEqual(late, [])
  await new Promise(setImmediate)
  assert.equal(logged.mock.callCount(), 4)
  stop()
  assert(say('u3'))
  assert.deepEqual(last, [1, 2, 3, 4, 5])
  assert.deepEqual(late, [4, 5])
  assert.equal(logged.mock.callCount(), 4)
})

test('非同期の通知先が拒否・取消・解除しても、順序と他の通知先と発行元を保つ', async t => {
  const { live } = await open(t)
  const logged = t.mock.method(console, 'error', () => {})
  const unhandled: unknown[] = []
  const caught = (error: unknown) => unhandled.push(error)
  process.on('unhandledRejection', caught)
  t.after(() => process.off('unhandledRejection', caught))
  const say = (utteranceId: string, epoch: number) =>
    live.publishSpeech(live.sessionId, { kind: 'start', utteranceId, epoch, atMs: live.now() })
  const first: string[] = [], last: string[] = []
  const stopFirst = live.onSpeech(async ({ kind, seq }) => {
    first.push(kind + seq)
    // Cancels while the others still wait for this very start, and stops listening right after.
    if (seq === 1) {
      live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch: 1, atMs: live.now() })
      stopFirst()
    }
    await null
    throw Error('injected')
  })
  live.onSpeech(() => Promise.reject(Error('every time')))
  live.onSpeech(({ kind, seq }) => { last.push(kind + seq) })
  assert.equal(say('u1', 0)?.seq, 1)
  assert.equal(say('u2', 0), null)
  assert.equal(say('u2', 1)?.seq, 3)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(first, ['start1'])
  assert.deepEqual(last, ['start1', 'cancelAll2', 'start3'])
  assert.deepEqual(unhandled, [])
  assert.equal(logged.mock.callCount(), 4)
})

type Desk = Awaited<ReturnType<typeof open>>
/** An output as the service sees it: one subscription and what it reports about the loads it was given. */
async function screen({ live, listen }: Desk) {
  const page = await listen(live.output + 'events')
  const { id } = await page.until<{ id: string }>('client')
  const load = () => {
    const { sessionId, actor } = live.snapshot()
    return { client: id, session: sessionId, model: actor!.model.id as string, attempt: String(actor!.loadRevision) }
  }
  const send = async (fields: object, headers = {}) =>
    (await fetch(live.output + 'report?' + new URLSearchParams({ ...fields }).toString().replace('%3A', ':'), { headers })).status
  return { ...page, id, load, send, says: (result: 'shown' | 'failed', fields: object = load()) => send({ ...fields, result }) }
}

test('出力の報告は購読を切らずに操作側だけへ件数で伝わり、現在の接続・セッション・試行だけを受理する', async t => {
  const desk = await open(t)
  const { live, origin, post, load, listen } = desk
  const bytes = header()
  await load(bytes)
  const control = await listen(origin + '/events')
  const status = async () => pick(await control.until<OutputStatus>('outputs'))
  assert.deepEqual(await status(), { connected: 0, failed: 0, restorable: false })
  const output = await screen(desk)
  const before = await output.state()
  assert.equal(before.revision, 1)
  assert.deepEqual(await status(), { connected: 1, failed: 0, restorable: false })
  const fields = { ...output.load(), result: 'failed' }
  assert.equal(await output.send(fields, { 'Sec-Fetch-Site': 'cross-site' }), 403)
  for (const [change, code] of [
    [{ client: crypto.randomUUID() }, 404], [{ client: 'anything' }, 404], [{ result: 'fine' }, 404], [{ attempt: '-1' }, 404],
    [{ session: crypto.randomUUID() }, 409], [{ model: idOf(header(3)) }, 409], [{ attempt: '2' }, 409], [{ attempt: '0' }, 409]
  ] as const) assert.equal(await output.send({ ...fields, ...change }), code, JSON.stringify(change))
  const path = 'report?' + new URLSearchParams(fields).toString().replace('%3A', ':')
  assert.equal((await fetch(origin + '/' + path)).status, 404)
  assert.equal(await post(live.output + path, {}), 405)
  assert.equal(await output.send(fields), 204)
  // None of the refused ones was counted, so this is the first news.
  assert.deepEqual(await status(), { connected: 1, failed: 1, restorable: false })
  assert.equal(live.snapshot().revision, 1)
  // The same subscription goes on: no second Snapshot, and speech issued now arrives next.
  live.publishSpeech(live.sessionId, { kind: 'start', utteranceId: 'u1', epoch: 0, atMs: live.now() })
  assert.equal((await output.next()).event, 'speech')
  await output.state()
  assert.equal(await post('/output/reload', { modelId: idOf(header(3)) }), 409)
  assert.equal(await post('/output/reload', { modelId: idOf(bytes) }), 204)
  const next = await output.next()
  assert.equal(next.event, 'message')
  assert.equal(next.data.actor.loadRevision, before.actor!.loadRevision + 2)
  assert.equal(await output.send({ ...fields, result: 'shown' }), 409)
  assert.equal(await output.says('shown'), 204)
  assert.deepEqual(await status(), { connected: 1, failed: 0, restorable: false })
  output.close()
  assert.deepEqual(await status(), { connected: 0, failed: 0, restorable: false })
})

test('出力で確認できたモデルを1件だけ残し、操作側の1回の要求で戻す', async t => {
  const desk = await open(t)
  const { live, origin, key, post, load, listen } = desk
  const [good, bad, worse] = [header(2), header(3), header(4)]
  const restore = (bytes: Buffer, path = '/model/restore') => post(path, { modelId: idOf(bytes) })
  const current = () => live.snapshot().actor?.model.id
  assert.equal(await restore(good), 409)
  await load(good)
  assert.equal(await restore(good), 409)
  assert.equal(await post('/manual', { modelId: idOf(good), part: 'mouth', value: 1 }), 204)
  assert.equal(await post('/scene', { x: 0.5, y: 0, scale: 1 }), 204)
  const output = await screen(desk)
  assert.equal(await output.says('shown'), 204)
  const control = await listen(origin + '/events')
  const status = async () => pick(await control.until<OutputStatus>('outputs'))
  await status()
  await load(bad)
  assert.deepEqual(await status(), { connected: 1, failed: 0, restorable: true })
  // Neither another try nor the same file again nor the next failure takes the place of the good one.
  for (const again of [() => {}, () => post('/output/reload', { modelId: idOf(bad) }), () => load(bad), () => load(worse)]) {
    await again()
    assert.equal(await output.says('failed'), 204)
  }
  assert.equal(await restore(worse, live.output + 'model/restore'), 405)
  assert.equal(await post('/model/restore', { modelId: idOf(worse) }, { Origin: origin, 'X-Control-Key': key + '0' }), 403)
  assert.equal(await restore(bad), 409)
  assert.equal(current(), idOf(worse))
  assert.deepEqual((await Promise.all([restore(worse), restore(worse)])).sort(), [204, 409])
  const { actor, scene } = live.snapshot()
  assert.equal(actor?.model.id, idOf(good))
  assert.deepEqual([actor?.manual, actor?.pose, scene.x], [{}, {}, 0.5])
  assert.deepEqual(Buffer.from(await (await fetch(live.output + 'model/' + idOf(good))).arrayBuffer()), good)
  assert.equal((await fetch(live.output + 'model/' + idOf(worse))).status, 404)
  assert.equal(await restore(good), 409)
  assert.equal(await post('/manual', { modelId: idOf(good), part: 'mouth', value: 1 }), 204)
  // It stays the one to return to, although nothing has shown it since.
  await load(bad)
  assert.equal(await restore(bad), 204)
  assert.equal(current(), idOf(good))
})

// Every case starts with A on both screens and ends on D, which nobody shows. a and b are the screens.
type Screens = Record<'a' | 'b', Awaited<ReturnType<typeof screen>>>
const [A, B, C, D] = [header(2), header(3), header(4), header(5)]
/** Closes a subscription and waits until the service has noticed. A wrong session is refused without any effect. */
async function closed(page: Screens['a']) {
  page.close()
  const probe = { ...page.load(), session: crypto.randomUUID(), result: 'shown' }
  while (await page.send(probe) !== 404) await new Promise(resolve => setTimeout(resolve, 5))
}
const histories: Record<string, [Buffer, (desk: Desk, screens: Screens) => Promise<unknown>]> = {
  '報告がないまま確定を重ねる': [A, async ({ load }) => { await load(B); await load(C) }],
  '出力を閉じて確定を重ねる': [A, async (desk, { a, b }) => {
    await Promise.all([closed(a), closed(b)])
    await desk.load(B)
    await desk.load(C)
  }],
  '全出力の成功': [B, async ({ load }, { a, b }) => { await load(B); await a.says('shown'); await b.says('shown') }],
  '成功の後に失敗': [A, async ({ load }, { a, b }) => { await load(B); await a.says('shown'); await b.says('failed') }],
  '失敗の後に成功': [A, async ({ load }, { a, b }) => { await load(B); await b.says('failed'); await a.says('shown') }],
  '片方が未着': [A, async ({ load }, { a }) => { await load(B); await a.says('shown') }],
  '未着の出力が切断': [A, async (desk, { a, b }) => { await desk.load(B); await a.says('shown'); await closed(b) }],
  '失敗した出力が切断': [A, async (desk, { a, b }) => {
    await desk.load(B)
    await b.says('failed')
    await a.says('shown')
    await closed(b)
  }],
  '失敗した出力が再接続して再び失敗': [A, async (desk, { a, b }) => {
    await desk.load(B)
    await b.says('failed')
    await closed(b)
    const again = await screen(desk)
    await a.says('shown')
    await again.says('failed')
  }],
  '失敗した出力が再接続して成功': [B, async (desk, { a, b }) => {
    await desk.load(B)
    await b.says('failed')
    await a.says('shown')
    await closed(b)
    await (await screen(desk)).says('shown')
  }],
  '切断した出力からの成功': [A, async (desk, { a, b }) => {
    await desk.load(B)
    await b.says('shown')
    await closed(a)
    await closed(b)
    assert.equal(await a.says('shown'), 404)
  }],
  '前の試行への遅れた成功と失敗': [A, async ({ load, post }, { a, b }) => {
    await load(B)
    const old = a.load()
    await load(C)
    for (const result of ['shown', 'failed'] as const) assert.equal(await a.says(result, old), 409)
    await load(B)
    // The same model again is another try.
    assert.equal(await a.says('shown', old), 409)
    await b.says('shown')
    await post('/output/reload', { modelId: idOf(B) })
    await a.says('shown')
  }],
  '読み直しで全出力が成功': [B, async ({ load, post }, { a, b }) => {
    await load(B)
    await a.says('failed')
    await b.says('shown')
    await post('/output/reload', { modelId: idOf(B) })
    await b.says('shown')
    await a.says('shown')
  }],
  '確認済みの後の読み直し・遅い参加・失敗': [B, async (desk, { a, b }) => {
    await desk.load(B)
    await b.says('shown')
    await a.says('shown')
    await desk.post('/output/reload', { modelId: idOf(B) })
    await (await screen(desk)).says('failed')
  }]
}
for (const [name, [expected, run]] of Object.entries(histories)) {
  test('復元先: ' + name, async t => {
    const desk = await open(t)
    const { live, post, load } = desk
    const screens = { a: await screen(desk), b: await screen(desk) }
    await load(A)
    for (const page of Object.values(screens)) assert.equal(await page.says('shown'), 204)
    await run(desk, screens)
    await load(D)
    assert.equal(await post('/model/restore', { modelId: idOf(D) }), 204)
    assert.equal(live.snapshot().actor?.model.id, idOf(expected))
  })
}

test('出力で一度も確認できていないモデルには戻さない', async t => {
  const desk = await open(t)
  const { live, post, load } = desk
  const output = await screen(desk)
  for (const bytes of [A, B, C]) {
    await load(bytes)
    await output.says('failed')
    assert.equal(await post('/model/restore', { modelId: idOf(bytes) }), 409)
    assert.equal(live.snapshot().actor?.model.id, idOf(bytes))
  }
})

test('音声の担当は操作側だけが選び、再接続した画面は同じ出力のまま、開き直した画面は別の出力になる', async t => {
  const { live, origin, post, listen } = await open(t)
  const control = await listen(origin + '/events')
  const status = () => control.until<OutputStatus>('outputs')
  assert.deepEqual((await status()).voice, { output: null, state: 'none', holder: null, record: null, missed: null })
  const first = await listen(live.output + 'events')
  const { id } = await first.until<{ id: string }>('client')
  assert.deepEqual((await status()).pages, [{ number: 1, name: 'ブラウザー', connected: true }])

  const ask = (client: string, count: number, headers = {}, session = live.sessionId) =>
    fetch(`${live.output}voice?client=${client}&session=${session}&count=${count}&sound=off&state=ready`, { headers })
  assert.deepEqual(await (await ask(id, 1)).json(), { granted: false })
  assert.equal((await ask(id, 2, { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await ask(randomUUID(), 1)).status, 404)
  assert.equal((await ask(id, 2, {}, randomUUID())).status, 409)

  // The outputs have no way to choose, and the operator only chooses what is there.
  assert.equal((await fetch(live.output + 'voice', { method: 'POST', body: '{"output":1}' })).status, 405)
  assert.equal(await post('/voice', { output: 1 }, { Origin: origin }), 403)
  for (const output of [2, '1', undefined]) assert.equal(await post('/voice', { output }), 409)
  const { revision } = live.snapshot()
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.equal(live.snapshot().revision, revision)
  assert.deepEqual((await status()).voice, { output: 1, state: 'waiting', holder: null, record: null, missed: null })
  await first.until('voice')

  // Another page that opens later changes nothing. The selected one is still listed while it is away.
  const second = await listen(live.output + 'events')
  assert.notEqual((await second.until<{ id: string }>('client')).id, id)
  assert.equal((await status()).voice.output, 1)
  first.close()
  assert.deepEqual((await status()).pages.map(page => page.connected), [false, true])
  const again = await listen(live.output + 'events', id + '.1')
  assert.equal((await again.until<{ id: string }>('client')).id, id)
  const back = await status()
  assert.deepEqual(back.pages.map(page => page.connected), [true, true])
  assert.equal(back.voice.output, 1)
  const stranger = await listen(live.output + 'events', randomUUID())
  await stranger.until('client')
  assert.equal((await status()).pages.length, 3)

  assert.equal(await post('/voice', { output: null }), 204)
  assert.deepEqual((await status()).voice, { output: null, state: 'none', holder: null, record: null, missed: null })
})

test('応答しない担当は、接続が切れても期限が過ぎても待ち続け、戻って無音と伝えたら次の画面へ渡す', async t => {
  const { live, origin, post, listen } = await open(t)
  const control = await listen(origin + '/events')
  const voice = async (wanted: (voice: OutputStatus['voice']) => boolean) => {
    for (;;) {
      const { voice } = await control.until<OutputStatus>('outputs')
      if (wanted(voice)) return voice
    }
  }
  const page = async () => {
    const events = await listen(live.output + 'events')
    const { id, number } = await events.until<{ id: string, number: number }>('client')
    let count = 0
    const ask = async (sound: 'on' | 'off') => (await fetch(
      `${live.output}voice?client=${id}&session=${live.sessionId}&count=${++count}&sound=${sound}&state=ready`)).json()
    return { events, ask, id: `${id}.${number}` }
  }
  const [first, second] = [await page(), await page()]
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await first.ask('off'), { granted: true })
  assert.equal(await post('/voice', { output: 2 }), 204)
  assert.deepEqual(await second.ask('off'), { granted: false })
  assert.deepEqual(await voice(({ holder }) => holder === 1), { output: 2, state: 'waiting', holder: 1, record: null, missed: null })
  // It is silent for long, but its connection is still there.
  await new Promise(resolve => setTimeout(resolve, leaseMs + guardMs + 50))
  assert.deepEqual(await second.ask('off'), { granted: false })
  // Nor does the end of its connection prove anything, and there is no way to say so for it.
  first.events.close()
  await new Promise(resolve => setTimeout(resolve, leaseMs + guardMs + 50))
  assert.deepEqual(await second.ask('off'), { granted: false })
  assert.equal(await post('/voice/ended', { output: 1 }), 404)
  assert.equal(await post('/voice', { output: null }), 204)
  assert.equal(await post('/voice', { output: 2 }), 204)
  assert.deepEqual(await second.ask('off'), { granted: false })
  assert.equal((await voice(({ output }) => output === 2)).holder, 1)
  // It comes back, still sounding, and then it is silent.
  await listen(live.output + 'events', first.id)
  await first.ask('on')
  assert.deepEqual(await second.ask('off'), { granted: false })
  await first.ask('off')
  await second.events.until('voice')
  assert.deepEqual(await second.ask('off'), { granted: true })
  await voice(({ state }) => state === 'ready')
})

test('サービスが起動し直しても、前の担当が戻って無音と伝えるか、記録が消えるまで次の画面へ渡さない', async t => {
  let saved: Kept | undefined
  const memory = { load: () => saved, save: (kept: Kept) => { saved = kept } }
  async function run() {
    const live = await start(0, 0, memory)
    t.after(live.close)
    const { origin, hash } = new URL(live.control)
    const post = async (path: string, output: number | null) => (await fetch(origin + path,
      { method: 'POST', headers: { Origin: origin, 'X-Control-Key': hash.slice(1) }, body: JSON.stringify({ output }) })).status
    /** Subscribes like a browser that remembers its last id, and returns that id. */
    const join = async (before?: string) => {
      const abort = new AbortController()
      t.after(() => abort.abort())
      const { body } = await fetch(live.output + 'events', { signal: abort.signal, ...before && { headers: { 'Last-Event-ID': before } } })
      const { value } = await body!.getReader().read()
      return new TextDecoder().decode(value).match(/^id: (.*)$/m)![1]!
    }
    let count = 0
    const ask = async (id: string) => (await (await fetch(
      `${live.output}voice?client=${id.split('.')[0]}&session=${live.sessionId}&count=${++count}&sound=off&state=ready`)).json()).granted
    return { live, post, join, ask }
  }
  const holder = () => saved?.holder && `${saved.holder.id}.${saved.holder.number}`
  const before = await run()
  const old = await before.join()
  assert.equal(await before.post('/voice', 1), 204)
  assert.equal(holder(), undefined)
  assert.equal(await before.ask(old), true)
  assert.equal(holder(), old)
  before.live.close()

  const after = await run()
  const next = await after.join()
  assert.equal(await after.post('/voice', 2), 204)
  assert.equal(await after.ask(next), false)
  // The old page still runs. It comes back as itself and says that it is silent.
  assert.equal(await after.join(old), old)
  assert.equal(await after.ask(old), false)
  assert.equal(holder(), undefined)
  assert.equal(await after.ask(next), true)
  assert.equal(holder(), next)
  after.live.close()

  // This time it does not come back. It may have ended or stand still, so nothing goes on.
  const last = await run()
  const page = await last.join()
  assert.equal(page.split('.')[1], '3')
  assert.equal(await last.post('/voice', 3), 204)
  await new Promise(resolve => setTimeout(resolve, leaseMs + guardMs + 50))
  assert.equal(await last.ask(page), false)
  assert.equal(holder(), next)
  last.live.close()
  // What a restart of the computer leaves of the record.
  saved = { last: saved!.last }
  const fresh = await run()
  const another = await fresh.join()
  assert.equal(another.split('.')[1], '4')
  assert.equal(await fresh.post('/voice', 4), 204)
  assert.equal(await fresh.ask(another), true)
})

test('サービスを終える前に無音を確かめると、次の起動は前の画面を待たない', async t => {
  let saved: Kept | undefined
  const { live, post } = await open(t, { load: () => undefined, save(kept) { saved = kept } })
  const page = await rawPage(t, live)
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await page.ask(), { granted: true })
  assert.equal(saved?.holder?.number, 1)
  // A page that does not answer stays written down.
  assert.equal(await live.silence(50), false)
  assert.equal(saved?.holder?.number, 1)
  let stopped = 0
  live.handle('/stop', 256, async read => {
    await read()
    stopped++
  })
  const silent = live.silence()
  // During shutdown silence wait, control mutations (such as /voice) must be refused so holder cannot be re-selected.
  assert.equal(await post('/voice', { output: 1 }), 503)
  // Stop only silences, so it still works, over HTTP and over the control connection.
  assert.equal(await post('/stop', {}), 204)
  const control = new URL(live.control)
  const { createConnection } = await import('node:net')
  const socket = createConnection(Number(control.port), '127.0.0.1')
  t.after(() => socket.destroy())
  let heard = ''
  socket.on('data', chunk => { heard += chunk.toString() })
  socket.write(`GET /events HTTP/1.1\r\nHost: ${control.host}\r\nOrigin: ${control.origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  const text = Buffer.from(JSON.stringify({ stop: 1, key: control.hash.slice(1) }))
  const mask = Buffer.from([1, 2, 3, 4])
  socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | text.length]), mask, text.map((byte, i) => byte ^ mask[i % 4]!)]))
  for (const until = Date.now() + 1000; !heard.includes('event: stopped') && Date.now() < until;) await new Promise(r => setTimeout(r, 10))
  assert.match(heard, /event: stopped\ndata: \{"id":1,"outcome":"ok"\}/)
  assert.equal(stopped, 2)
  await page.ask('on')
  await page.ask('off')
  assert.equal(await silent, true)
  assert.deepEqual(saved, { last: 1 })
})

/** An output page, down to its connection, that can stop reading. */
async function rawPage(t: TestContext, live: { output: string, sessionId: string }) {
  const { port, host } = new URL(live.output)
  const socket = connect(Number(port), '127.0.0.1')
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  const closed = new Promise<void>(resolve => socket.on('close', () => resolve()))
  let text = ''
  socket.write(`GET /events HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
  const id = await new Promise<string>(resolve => socket.on('data', data => {
    text = (text + data).slice(-65536)
    const id = text.match(/^id: ([0-9a-f-]{36})\.\d+$/m)
    if (id) resolve(id[1]!)
  }))
  let count = 0
  const ask = async (sound = 'off'): Promise<object> => (await fetch(
    `${live.output}voice?client=${id}&session=${live.sessionId}&count=${++count}&sound=${sound}&state=ready`)).json()
  return { id, socket, closed, ask, got: () => text }
}
async function voiceOf(listen: Awaited<ReturnType<typeof open>>['listen'], origin: string) {
  const control = await listen(origin + '/events')
  return async (wanted: (voice: OutputStatus['voice']) => boolean) => {
    for (;;) {
      const { voice } = await control.until<OutputStatus>('outputs')
      if (wanted(voice)) return voice
    }
  }
}

test('担当を記録できない間は、担当も許可も変えずに理由を伝え、サービスは続ける', async t => {
  t.mock.method(console, 'error', () => {})
  let works = false, saved: Kept | undefined
  const { live, origin, post, listen } = await open(t, {
    load: () => undefined,
    save(kept) {
      if (!works) throw Error('ENOSPC')
      saved = kept
    }
  })
  const voice = await voiceOf(listen, origin)
  const [first, second] = [await rawPage(t, live), await rawPage(t, live)]
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await first.ask(), { granted: false })
  assert.deepEqual(await voice(({ record }) => record === 'unsaved'), { output: 1, state: 'waiting', holder: null, record: 'unsaved', missed: null })
  works = true
  assert.deepEqual(await first.ask(), { granted: true })
  assert.equal(saved?.holder?.number, 1)
  await voice(({ state, record }) => state === 'ready' && !record)

  // The same when the old one says that it is silent.
  assert.equal(await post('/voice', { output: 2 }), 204)
  works = false
  await first.ask()
  assert.deepEqual(await voice(({ record }) => record === 'unsaved'), { output: 2, state: 'waiting', holder: 1, record: 'unsaved', missed: null })
  assert.deepEqual(await second.ask(), { granted: false })
  works = true
  await first.ask()
  assert.deepEqual(await second.ask(), { granted: true })
  assert.equal(saved?.holder?.number, 2)
})

test('読まなくなった担当は切断されず、読み始めれば今の状態を受け取り、無音と伝えて次の画面へ渡せる', async t => {
  const { live, origin, post, listen } = await open(t)
  const [first, second] = [await rawPage(t, live), await rawPage(t, live)]
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await first.ask(), { granted: true })
  assert.equal(await post('/voice', { output: 2 }), 204)
  first.socket.pause()
  // More than the connection can hold.
  const epochs = 30000
  for (let epoch = 1; epoch <= epochs; epoch++) live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch, atMs: live.now() })
  await new Promise(resolve => setTimeout(resolve, 200))
  first.socket.resume()
  // It learns the present state, although it missed what led there.
  while (!first.got().includes(`"speech":{"epoch":${epochs},`)) {
    await Promise.race([new Promise(resolve => setTimeout(resolve, 20)), first.closed.then(() => assert.fail('closed'))])
  }
  assert.deepEqual(await second.ask(), { granted: false })
  await first.ask()
  assert.deepEqual(await second.ask(), { granted: true })
})

/** The status of an answer whose body, which may never end, is not wanted. */
async function statusOf(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController()
  const answer = await fetch(url, { headers, signal: abort.signal })
  abort.abort()
  return answer.status
}

test('購読はほかの経路と同じく、ほかのサイトのページからの要求を断る', async t => {
  const { live, origin } = await open(t)
  for (const url of [live.output + 'events', origin + '/events']) {
    for (const site of ['cross-site', 'same-site']) assert.equal(await statusOf(url, { 'Sec-Fetch-Site': site }), 403, url + ' ' + site)
    assert.equal(await statusOf(url, { 'Sec-Fetch-Site': 'same-origin' }), 200)
  }
})

test('接続中の出力の数に上限があり、戻った画面は自分の場所を取り、空けば次が入れる', async t => {
  const { live, origin, listen } = await open(t)
  const control = await listen(origin + '/events')
  const connected = async (wanted: number) => { while ((await control.until<OutputStatus>('outputs')).connected !== wanted) {} }
  await connected(0)
  const pages = []
  for (let i = 0; i < 32; i++) pages.push(await listen(live.output + 'events'))
  const ids = await Promise.all(pages.map(page => page.until<{ id: string, number: number }>('client')))
  assert.equal(await statusOf(live.output + 'events'), 503)
  await connected(32)
  // A page that comes back takes its own place, and one that left makes room.
  const again = await listen(live.output + 'events', `${ids[31]!.id}.${ids[31]!.number}`)
  assert.deepEqual(await again.until('client'), ids[31])
  pages[0]!.close()
  await connected(31)
  const next = await (await listen(live.output + 'events')).until<{ id: string, number: number }>('client')
  assert(next.number > ids[31]!.number)
})

test('画面の番号は、サービスを起動し直しても同じ画面だけが使う', async t => {
  let saved: Kept | undefined
  const memory = { load: () => saved, save: (kept: Kept) => { saved = kept } }
  const before = await open(t, memory)
  const page = async ({ live, listen }: typeof before, id?: string) =>
    (await listen(live.output + 'events', id)).until<{ id: string, number: number }>('client')
  const pages = [await page(before), await page(before), await page(before)]
  assert.deepEqual(pages.map(({ number }) => number), [1, 2, 3])
  before.live.close()

  const after = await open(t, memory)
  // A new page comes first, and the old ones find their numbers unused.
  assert.equal((await page(after)).number, 4)
  assert.deepEqual(await page(after, `${pages[2]!.id}.3`), pages[2])
  assert.deepEqual(await page(after, `${pages[1]!.id}.2`), pages[1])
  // Nobody takes the number of another page.
  assert.equal((await page(after, `${randomUUID()}.2`)).number, 5)
  assert.equal((await page(after, `${pages[1]!.id}.1`)).number, 6)
  const control = await after.listen(after.origin + '/events')
  assert.equal(await after.post('/output/number', {}), 204)
  assert.deepEqual((await control.until<OutputStatus>('outputs')).pages.map(({ number }) => number).sort(), [2, 3, 4, 5, 6])
})

test('無音と伝えた後に閉じた担当は、記録できるようになれば、誰も来なくても外れる', async t => {
  t.mock.method(console, 'error', () => {})
  let works = true
  const saved: Kept[] = []
  const { live, origin, post, listen } = await open(t, {
    load: () => undefined,
    save(kept) {
      if (!works) throw Error('ENOSPC')
      saved.push(kept)
    }
  })
  const voice = await voiceOf(listen, origin)
  const [first, second] = [await rawPage(t, live), await rawPage(t, live)]
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await first.ask(), { granted: true })
  assert.equal(await post('/voice', { output: 2 }), 204)
  works = false
  assert.deepEqual(await first.ask(), { granted: false })
  first.socket.destroy()
  await first.closed
  // Nothing is given away before it is written down.
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.deepEqual(await second.ask(), { granted: false })
  assert.deepEqual(await voice(({ holder, record }) => holder === 1 && !!record), { output: 2, state: 'waiting', holder: 1, record: 'unsaved', missed: null })
  assert.equal(saved.at(-1)!.holder?.number, 1)
  works = true
  // The next output is called. Nobody had to do anything.
  await voice(({ holder, record }) => holder === null && record === null)
  assert.equal(saved.at(-1)!.holder, undefined)
  assert.deepEqual(await second.ask(), { granted: true })
  assert.equal(saved.at(-1)!.holder?.number, 2)
})

test('記録が壊れているか読めない時は、音声だけを保留して理由を伝え、読めるようになれば続ける', async t => {
  t.mock.method(console, 'error', () => {})
  const folder = await mkdtemp(join(tmpdir(), 'soullive-'))
  t.after(() => rm(folder, { recursive: true }))
  const path = join(folder, 'voice')
  let boot = 'x'
  const memory = fileMemory(path, () => ({ boot, upS: 1 }))
  const serve = async () => {
    const service = await open(t, memory)
    const page = await rawPage(t, service.live)
    await service.load(header())
    const voice = await voiceOf(service.listen, service.origin)
    const number = Number(page.got().match(/^id: .*\.(\d+)$/m)![1])
    return { ...service, page, voice, number, async held(record: string) {
      assert.equal(await service.post('/voice', { output: number }), 204)
      assert.deepEqual(await page.ask(), { granted: false })
      assert.deepEqual(await voice(({ output }) => output === number), { output: number, state: 'waiting', holder: null, record, missed: null })
      // What is seen goes on.
      assert(service.live.publishSpeech(service.live.sessionId, { kind: 'start', utteranceId: 'a', epoch: 0, atMs: service.live.now(), caption: '字幕' }))
      assert.equal(service.live.snapshot().actor?.model.format, 'inx')
      while (!page.got().includes('字幕')) await new Promise(resolve => setTimeout(resolve, 5))
    } }
  }
  for (const text of ['', '{', '{"last":3}x', '{"last":-1}', '{"last":3,"holder":{"id":"a"}}', '{"last":3,"run":5}', 'null', 'x']) {
    await writeFile(path, text)
    const broken = await serve()
    await broken.held('broken')
    broken.live.close()
  }
  // Another start of the service does not change that. A restart of the computer does.
  const again = await serve()
  await again.held('broken')
  again.live.close()
  boot = 'y'
  const after = await serve()
  assert.equal(await after.post('/voice', { output: after.number }), 204)
  assert.deepEqual(await after.page.ask(), { granted: true })
  after.live.close()

  // A folder cannot be read as a file. What it hides must not be replaced.
  await rm(path)
  await mkdir(path)
  assert.throws(() => memory.load())
  const unreadable = await serve()
  await unreadable.held('unreadable')
  await rm(path, { recursive: true })
  await writeFile(path, JSON.stringify({ last: 7, holder: { id: randomUUID(), number: 4 }, run: { boot, upS: 1 } }))
  // Now it tells whom to wait for.
  await unreadable.voice(({ holder, record }) => holder === 4 && record === null)
  assert.deepEqual(await unreadable.page.ask(), { granted: false })
  unreadable.live.close()

  await rm(path)
  await mkdir(path)
  const free = await serve()
  await free.held('unreadable')
  await rm(path, { recursive: true })
  await writeFile(path, JSON.stringify({ last: 7 }))
  await free.voice(({ record }) => record === null)
  assert.deepEqual(await free.page.ask(), { granted: true })
})

test('音声の予約は担当の画面だけに届き、配信用の応答だけが音声スレッドとの共有を許す', async t => {
  const { live, origin, post } = await open(t)
  const [first, second] = [await rawPage(t, live), await rawPage(t, live)]
  const reserve = (id: string) => live.reserve({ sessionId: live.sessionId, epoch: 0, utteranceId: id, audioId: id })
  reserve('nobody')
  assert.equal(await post('/voice', { output: 2 }), 204)
  reserve('second')
  assert.equal(await post('/voice', { output: 1 }), 204)
  reserve('first')
  while (!first.got().includes('"first"')) await new Promise(resolve => setTimeout(resolve, 5))
  const reserved = ({ got }: typeof first) => [...got().matchAll(/^event: reserve\ndata: .*"audioId":"(\w+)"/gm)].map(([, id]) => id)
  assert.deepEqual([reserved(first), reserved(second)], [['first'], ['second']])

  for (const [url, isolated] of [[live.output, true], [live.output + 'obs/gate.js', true], [origin + '/', false]] as const) {
    const { headers } = await fetch(url)
    assert.deepEqual([headers.get('cross-origin-opener-policy'), headers.get('cross-origin-embedder-policy')],
      isolated ? ['same-origin', 'require-corp'] : [null, null])
  }
})

test('担当の記録は、書けなかったときに前の内容を残し、ない場合と壊れた場合を区別する', async t => {
  t.mock.method(console, 'error', () => {})
  const folder = await mkdtemp(join(tmpdir(), 'soullive-'))
  t.after(() => rm(folder, { recursive: true }))
  const path = join(folder, 'voice'), memory = fileMemory(path)
  assert.equal(memory.load(), undefined)
  const kept = { last: 3, holder: { id: 'a', number: 2 } }
  memory.save(kept)
  assert.deepEqual(memory.load(), kept)
  // Nothing can be written where a folder is.
  await mkdir(path + '.new')
  assert.throws(() => memory.save({ last: 4 }))
  assert.deepEqual(memory.load(), kept)
  await rm(path + '.new', { recursive: true })
  memory.save({ last: 4 })
  assert.deepEqual(memory.load(), { last: 4 })
  // The first version wrote only an id.
  const id = randomUUID()
  await writeFile(path, id)
  assert.deepEqual(memory.load(), { last: 1, holder: { id, number: 1 } })
  for (const text of ['', id.slice(1), '[]', '{"last":"3"}']) {
    await writeFile(path, text)
    assert.deepEqual(memory.load(), { last: 0, holder: somebody })
  }
})

test('PC を起動し直した後だけ、前の担当を忘れる', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'soullive-'))
  t.after(() => rm(folder, { recursive: true }))
  const kept = { last: 3, holder: { id: 'a', number: 2 } }
  const after = (first: Run, then: Run) => {
    let run = first
    const memory = fileMemory(join(folder, 'voice'), () => run)
    memory.save(kept)
    run = then
    return memory.load()
  }
  assert.deepEqual(after({ boot: 'x', upS: 100 }, { boot: 'x', upS: 200 }), kept)
  assert.deepEqual(after({ boot: 'x', upS: 100 }, { boot: 'y', upS: 200 }), { last: 3 })
  // Where the system names no run, only a shorter one is proof.
  assert.deepEqual(after({ upS: 100 }, { upS: 200 }), kept)
  assert.deepEqual(after({ upS: 100 }, { upS: 50 }), { last: 3 })
})

test('OS が付ける起動の名前を、決めた場所の決めた命令だけで調べ、分からなければ稼働時間に任せる', () => {
  // Only the answers are made up. None of these systems is here.
  const asked: string[][] = []
  const name = (platform: NodeJS.Platform, answer: string | Error) => bootName(platform, path => {
    asked.push([path])
    if (answer instanceof Error) throw answer
    return answer
  }, (file, args) => {
    asked.push([file, ...args])
    if (answer instanceof Error) throw answer
    return answer
  })
  const id = randomUUID()
  assert.equal(name('linux', id + '\n'), id)
  assert.equal(name('darwin', id.toUpperCase() + '\n'), id.toUpperCase())
  assert.equal(name('win32', '134115264000000000\r\n'), '134115264000000000')
  assert.deepEqual(asked.map(([file]) => file), ['/proc/sys/kernel/random/boot_id', '/usr/sbin/sysctl', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'])
  assert.deepEqual(asked[1]!.slice(1), ['-n', 'kern.bootsessionuuid'])
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const answer of ['', 'x', '0', id + id, Error()]) assert.equal(name(platform, answer), undefined)
  }
  assert.equal(name('freebsd', id), undefined)
  if (process.platform === 'linux') assert.equal(bootName(), bootName())
})

test('発話準備の応答は時刻範囲・別画面・重複・取消・担当交代・同画面再接続を正しく扱う', async t => {
  const { live, origin, post, listen } = await open(t)
  const voice = await voiceOf(listen, origin)
  const [first, second] = [await rawPage(t, live), await rawPage(t, live)]
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await first.ask(), { granted: true })
  await voice(({ output, state }) => output === 1 && state === 'ready')

  const reserve = (id: string, epoch = 0) => ({ sessionId: live.sessionId, epoch, utteranceId: id, audioId: id })
  const began = (clientId: string, utteranceId: string, tail: string, headers?: Record<string, string>, session = live.sessionId) =>
    fetch(`${live.output}began?client=${clientId}&session=${session}&utterance=${utteranceId}&${tail}`, headers ? { headers } : undefined)

  // 1. Wrong client, wrong session, cross-site do NOT settle pending begin; out-of-range atMs from the same holder returns 400 and settles immediately as late.
  const futureNotBefore = live.now() + 2000
  const p1 = live.begin(reserve('u1'), futureNotBefore)
  assert.equal((await began(second.id, 'u1', `at=${futureNotBefore + 100}`)).status, 409)
  assert.equal((await began(first.id, 'u1', `at=${futureNotBefore + 100}`, undefined, randomUUID())).status, 409)
  assert.equal((await began(first.id, 'u1', `at=${futureNotBefore + 100}`, { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  const badHighAt = live.now()
  assert.equal((await began(first.id, 'u1', `at=${futureNotBefore + 100000}`)).status, 400)
  assert.equal(await p1, undefined)
  assert(live.now() - badHighAt < 500, 'out-of-range /began 400 from holder must settle immediately as late')
  assert.equal((await voice(({ missed }) => missed === 'late')).missed, 'late')
  assert.equal((await began(first.id, 'u1', `at=${Math.round(futureNotBefore + 200)}`)).status, 409)

  // Out-of-range too-small atMs from the same holder also settles immediately as late.
  const p1Low = live.begin(reserve('u1b'), futureNotBefore)
  const badLowAt = live.now()
  assert.equal((await began(first.id, 'u1b', 'at=0')).status, 400)
  assert.equal(await p1Low, undefined)
  assert(live.now() - badLowAt < 500, 'too-small /began 400 from holder must settle immediately as late')

  // Re-selecting the same output does not abort a valid pending begin, and duplicate after settlement is refused.
  const p1Ok = live.begin(reserve('u1c'), futureNotBefore)
  assert.equal(await post('/voice', { output: 1 }), 204)
  const goodAt = Math.round(futureNotBefore + 200)
  assert.equal((await began(first.id, 'u1c', `at=${goodAt}`)).status, 204)
  assert.equal(await p1Ok, goodAt)
  assert.equal((await began(first.id, 'u1c', `at=${goodAt}`)).status, 409)

  // 2. Switching output while begin is pending settles immediately and reports switched reason, cleared on next success.
  const p2 = live.begin(reserve('u2'))
  const switchedAt = live.now()
  assert.equal(await post('/voice', { output: 2 }), 204)
  assert.equal(await p2, undefined)
  assert(live.now() - switchedAt < 500)
  assert.equal((await voice(({ output, missed }) => output === 2 && missed === 'switched')).missed, 'switched')
  assert.equal((await began(first.id, 'u2', `at=${Math.round(live.now()) + 100}`)).status, 409)
  // Complete handover to output 2 and confirm next successful /began clears missed.
  assert.deepEqual(await first.ask('off'), { granted: false })
  assert.deepEqual(await second.ask('off'), { granted: true })
  await voice(({ output, state }) => output === 2 && state === 'ready')
  const p3 = live.begin(reserve('u3'))
  const at3 = Math.round(live.now()) + 100
  assert.equal((await began(second.id, 'u3', `at=${at3}`)).status, 204)
  assert.equal(await p3, at3)
  assert.equal((await voice(({ output, missed }) => output === 2 && missed === null)).missed, null)

  // 3. Cancellation while begin is pending resolves immediately and refuses late /began.
  const p4 = live.begin(reserve('u4'))
  const cancelAt = live.now()
  assert(live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch: 1, atMs: live.now() }))
  assert.equal(await p4, undefined)
  assert(live.now() - cancelAt < 500)
  assert.equal((await began(second.id, 'u4', `at=${Math.round(live.now()) + 100}`)).status, 409)

  // 4. Same-output reconnect releases the stale pending begin immediately instead of waiting for timeout.
  const p5 = live.begin(reserve('u5', 1))
  const reconAt = live.now()
  const reconnected = await listen(live.output + 'events', `${second.id}.2`)
  assert.equal((await reconnected.until<{ id: string }>('client')).id, second.id)
  assert.equal(await p5, undefined)
  assert(live.now() - reconAt < 500)
  assert.equal((await voice(({ missed }) => missed === 'late')).missed, 'late')
  assert.equal((await began(second.id, 'u5', `at=${Math.round(live.now()) + 100}`)).status, 409)
  // Keep lease alive so timeout test below runs with ready state.
  assert.deepEqual(await second.ask('off'), { granted: true })

  // 5. Explicit missed=failed, and expiry (timeout) refuses late /began with 409.
  const p6 = live.begin(reserve('u6', 1))
  assert.equal((await began(second.id, 'u6', 'missed=failed')).status, 204)
  assert.equal(await p6, undefined)
  assert.equal((await voice(({ missed }) => missed === 'failed')).missed, 'failed')
  const p7 = live.begin(reserve('u7', 1))
  assert.equal(await p7, undefined)
  assert.equal((await voice(({ missed }) => missed === 'late')).missed, 'late')
  assert.equal((await began(second.id, 'u7', `at=${Math.round(live.now()) + 100}`)).status, 409)
})

test('sound=closing や切断・時間経過だけでは担当を外さず保留を維持する', async t => {
  const { live, origin, post, listen } = await open(t)
  const voice = await voiceOf(listen, origin)
  const [first, second] = [await rawPage(t, live), await rawPage(t, live)]
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await first.ask(), { granted: true })
  assert.equal(await post('/voice', { output: 2 }), 204)
  for (const wait of ['80', '3500', '10000']) {
    const res = await fetch(`${live.output}voice?client=${first.id}&session=${live.sessionId}&count=2&sound=closing&state=hidden&wait=${wait}`)
    assert.equal(res.status, 404)
  }
  first.socket.destroy()
  await first.closed
  await new Promise(resolve => setTimeout(resolve, 200))
  await voice(({ holder, state }) => holder === 1 && state === 'waiting')
  assert.deepEqual(await second.ask(), { granted: false })
})

test('操作側 WebSocket が送信詰まり中でも停止は即実行し、drain 後に stopped 確認を欠落・重複なく返す（完了逆順を含む）', async t => {
  const { createConnection } = await import('node:net')
  const { live, origin, key } = await open(t)
  let runs = 0
  let releaseFirst!: () => void
  const waitFirst = new Promise<void>(r => { releaseFirst = r })
  live.handle('/stop', 256, async read => {
    const n = ++runs
    await read()
    if (n === 1) await waitFirst
    if (n === 2) releaseFirst()
    if (n === 3) throw Error('stop handler failure')
  })
  const ctrl = new URL(origin)
  const sock = createConnection(Number(ctrl.port), '127.0.0.1')
  t.after(() => sock.destroy())
  await new Promise(r => sock.once('connect', r))
  sock.write(`GET /events HTTP/1.1\r\nHost: ${ctrl.host}\r\nOrigin: ${ctrl.origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  let buf = Buffer.alloc(0)
  await new Promise<void>(resolve => {
    const onHead = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      if (!buf.includes('\r\n\r\n')) return
      sock.off('data', onHead)
      sock.pause()
      resolve()
    }
    sock.on('data', onHead)
  })
  // Fill the TCP buffer so the server marks this control client as stalled.
  for (let i = 0; i < 60000; i++) live.publishSpeech(live.sessionId, { kind: 'cancelAll', epoch: i + 1, atMs: i })
  const maskFrame = (opcode: number, payload: Buffer) => {
    const mask = Buffer.from([1, 2, 3, 4])
    const hdr = Buffer.from([0x80 | opcode, 0x80 | payload.length])
    const masked = Buffer.from(payload)
    for (let i = 0; i < masked.length; i++) masked[i]! ^= mask[i % 4]!
    return Buffer.concat([hdr, mask, masked])
  }
  // Send all 4 stop frames in a single TCP chunk; stop 1 finishes after stop 3 (reverse completion order).
  sock.write(Buffer.concat([
    maskFrame(1, Buffer.from(JSON.stringify({ stop: 1, key }))),
    maskFrame(1, Buffer.from(JSON.stringify({ stop: 2, key: 'wrong' }))),
    maskFrame(1, Buffer.from(JSON.stringify({ stop: 3, key }))),
    maskFrame(1, Buffer.from(JSON.stringify({ stop: 4, key })))
  ]))
  // Stop must run immediately even while outbound writes are stalled.
  for (const end = Date.now() + 2000; runs < 3 && Date.now() < end;) await new Promise(r => setTimeout(r, 10))
  assert.equal(runs, 3)
  // Resume reading and verify all 4 stopped acks arrive with no drops or duplicates, even when stop 1 completes after stop 3.
  let all = ''
  sock.on('data', chunk => { all += chunk.toString('latin1') })
  sock.resume()
  for (const end = Date.now() + 3000; Date.now() < end;) {
    const matches = all.match(/event: stopped\ndata: \{[^\n]+\}/g) ?? []
    if (matches.length >= 4) break
    await new Promise(r => setTimeout(r, 20))
  }
  await new Promise(r => setTimeout(r, 100))
  const acks = (all.match(/event: stopped\ndata: (\{[^\n]+\})/g) ?? []).map(m =>
    JSON.parse(m.slice('event: stopped\ndata: '.length)) as { id: number, outcome: string })
  assert.equal(acks.length, 4, `expected 4 acks with no drops/duplicates, got ${JSON.stringify(acks)}`)
  const byId = new Map<number, string>()
  for (const { id, outcome } of acks) {
    assert.equal(byId.has(id), false, `duplicate stopped ack for id=${id}`)
    byId.set(id, outcome)
  }
  assert.deepEqual(Object.fromEntries(byId), { 1: 'ok', 2: 'forbidden', 3: 'ok', 4: 'failed' })
  assert(acks.findIndex(a => a.id === 3) < acks.findIndex(a => a.id === 1), 'expected reverse completion order (id=3 before id=1)')
})

test('WebSocket は 125 バイト超の制御フレーム、1 バイト Close、Close 後の後続フレームを拒否する', async () => {
  const { EventEmitter } = await import('node:events')
  const { openSocket } = await import('../src/socket.js')
  const clientFrame = (opcode: number, payload: Buffer) => {
    const mask = Buffer.from([1, 2, 3, 4])
    const len = payload.length
    const hdr = len < 126 ? Buffer.from([0x80 | opcode, 0x80 | len]) : Buffer.from([0x80 | opcode, 0x80 | 126, len >> 8, len & 0xff])
    const masked = Buffer.from(payload)
    for (let i = 0; i < len; i++) masked[i]! ^= mask[i % 4]!
    return Buffer.concat([hdr, mask, masked])
  }
  class MockSocket extends EventEmitter {
    writes: Buffer[] = []
    destroyed = false
    ended = false
    write(b: Buffer) { this.writes.push(b); return true }
    end(b?: Buffer) { if (b) this.writes.push(b); this.ended = true }
    destroy() { this.destroyed = true }
  }
  const req = { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } } as unknown as import('node:http').IncomingMessage
  // Ping > 125 bytes must be destroyed without Pong.
  const s1 = new MockSocket()
  openSocket(req, s1 as unknown as import('node:stream').Duplex, Buffer.alloc(0), () => {})
  s1.emit('data', clientFrame(9, Buffer.alloc(130, 0x41)))
  assert.equal(s1.destroyed, true)
  assert.equal(s1.writes.length, 1) // Only 101 handshake.
  // 1-byte Close frame must be destroyed.
  const s2 = new MockSocket()
  openSocket(req, s2 as unknown as import('node:stream').Duplex, Buffer.alloc(0), () => {})
  s2.emit('data', clientFrame(8, Buffer.from([0x03])))
  assert.equal(s2.destroyed, true)
  // Valid Close ignores all subsequent frames and stops outbound writes.
  const s3 = new MockSocket()
  const got: string[] = []
  const c3 = openSocket(req, s3 as unknown as import('node:stream').Duplex, Buffer.alloc(0), text => got.push(text))!
  s3.emit('data', clientFrame(8, Buffer.from([0x03, 0xe8])))
  assert.equal(s3.ended, true)
  s3.emit('data', clientFrame(1, Buffer.from('{"stop":99}')))
  assert.deepEqual(got, [])
  assert.equal(c3.write('event: stopped\ndata: {}\n\n'), false)
})

test('WebSocket 拒否経路(400/403)でソケット error が起きても未処理例外で落ちない', async t => {
  const { EventEmitter } = await import('node:events')
  const { Socket, createConnection } = await import('node:net')
  const { openSocket } = await import('../src/socket.js')

  // 1. openSocket 400 path: socket emits error during end().
  class ResetOnEndSocket extends EventEmitter {
    destroyed = false
    end() {
      this.emit('error', Object.assign(Error('ECONNRESET'), { code: 'ECONNRESET' }))
    }
    destroy() { this.destroyed = true }
  }
  const badReq = { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '8' } } as unknown as import('node:http').IncomingMessage
  const s400 = new ResetOnEndSocket()
  assert.equal(openSocket(badReq, s400 as unknown as import('node:stream').Duplex, Buffer.alloc(0), () => {}), undefined)
  assert.equal(s400.destroyed, true)

  // 2. server.ts 403 upgrade rejection path: socket must have an error handler before socket.end(403).
  const { live, origin } = await open(t)
  const ctrl = new URL(origin)
  const origEnd = Socket.prototype.end
  let saw403 = false
  let listenersAt403 = -1
  let handledSocketError = false
  Socket.prototype.end = function (this: import('node:net').Socket, chunk?: unknown, ...rest: unknown[]) {
    if (typeof chunk === 'string' && chunk.startsWith('HTTP/1.1 403')) {
      saw403 = true
      listenersAt403 = this.listenerCount('error')
      if (listenersAt403 > 0) {
        this.emit('error', Object.assign(Error('ECONNRESET'), { code: 'ECONNRESET' }))
        handledSocketError = true
      }
    }
    return (origEnd as (...args: unknown[]) => unknown).call(this, chunk, ...rest) as import('node:net').Socket
  } as typeof Socket.prototype.end
  t.after(() => { Socket.prototype.end = origEnd })

  const sock = createConnection(Number(ctrl.port), '127.0.0.1')
  t.after(() => sock.destroy())
  await new Promise(r => sock.once('connect', r))
  sock.write(`GET /events HTTP/1.1\r\nHost: ${ctrl.host}\r\nOrigin: http://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  await new Promise(r => sock.once('close', r))
  assert.equal(saw403, true)
  assert(listenersAt403 > 0, `server 403 upgrade rejection must register socket error handler before end(), got ${listenersAt403}`)
  assert.equal(handledSocketError, true)
})

test('出力画面の長期再接続でも server の pages 管理は上限内に収まり担当出力を失わない', async t => {
  const { live, origin, post, listen } = await open(t)
  const holder = await rawPage(t, live)
  assert.equal(await post('/voice', { output: 1 }), 204)
  assert.deepEqual(await holder.ask(), { granted: true })

  // Create and immediately disconnect an early non-holder output (#2), then 1030 more outputs.
  const evicted = await rawPage(t, live)
  evicted.socket.destroy()
  await evicted.closed

  const outUrl = new URL(live.output)
  const { request: httpRequest } = await import('node:http')
  const openAndClose = () => new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: Number(outUrl.port), path: '/events', agent: false }, res => {
      let buf = ''
      res.on('data', chunk => {
        buf += chunk.toString()
        const m = buf.match(/event: client\nid: ([0-9a-f-]{36})\.\d+/)
        if (m) {
          req.destroy()
          resolve(m[1]!)
        }
      })
    })
    req.on('error', err => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err)
    })
    req.end()
  })
  let newestId = ''
  for (let i = 0; i < 1030; i += 20) {
    const batch = await Promise.all(Array.from({ length: Math.min(20, 1030 - i) }, openAndClose))
    newestId = batch.at(-1)!
  }
  await new Promise(resolve => setTimeout(resolve, 30))

  // Early disconnected non-holder (#2) must have been evicted from pages.
  const evictedRes = await fetch(`${live.output}voice?client=${evicted.id}&session=${live.sessionId}&count=1&sound=off&state=hidden`)
  assert.equal(evictedRes.status, 404, 'old disconnected non-holder output must be evicted to bound pages Map')
  // Holder (#1) and newest output must still be known, and reconnecting #1 preserves opening order.
  assert.deepEqual(await holder.ask(), { granted: true })
  const newestRes = await fetch(`${live.output}voice?client=${newestId}&session=${live.sessionId}&count=1&sound=off&state=hidden`)
  assert.equal(newestRes.status, 200)
  const reconnected = await listen(live.output + 'events', `${holder.id}.1`)
  assert.equal((await reconnected.until<{ number: number }>('client')).number, 1)
  const ctrl = await listen(origin + '/events')
  const status = await ctrl.until<{ pages: { number: number }[] }>('outputs')
  assert.equal(status.pages[0]?.number, 1, 'reconnected output #1 must stay first in opening order')
})

test('実軸の固定0は追跡・AIより優先し、解除とモデル再導入で残らない', async t => {
  const { live, post, load } = await open(t)
  const bytes = header(2, 16, [yaw, eye])
  await load(bytes)
  const { model, loadRevision } = live.snapshot().actor!
  const cmd = { modelId: model.id, loadRevision, part: 'yaw', value: 0 }
  assert.equal(await post('/manual', cmd), 204)
  assert.equal(await post('/manual', { ...cmd, part: 'leftEye' }), 204)
  assert.equal(await post('/manual', { ...cmd, part: 'rightEye' }), 400)
  assert.equal(await post('/manual', { ...cmd, value: 31 }), 400)
  live.perform(model.id, { tracking: { yaw: 9 }, ai: { leftEye: 0.8 } })
  assert.deepEqual(live.snapshot().actor?.pose.yaw, { value: 0, source: 'manual' })
  assert.deepEqual(live.snapshot().actor?.pose.leftEye, { value: 0, source: 'manual' })
  for (const part of ['yaw', 'leftEye']) assert.equal(await post('/manual', { ...cmd, part, value: null }), 204)
  assert.deepEqual(live.snapshot().actor?.pose.yaw, { value: 9, source: 'tracking' })
  assert.deepEqual(live.snapshot().actor?.pose.leftEye, { value: 0.8, source: 'ai' })
  assert.equal(await post('/manual', cmd), 204)
  await load(header(2, 16, [eye]))
  await load(bytes)
  assert.deepEqual(live.snapshot().actor?.manual, {})
  assert.equal(await post('/manual', cmd), 409)
})

test('人物設定は操作用POSTだけで保存・復元し、配信には渡さない', async t => {
  const { live, headers, origin, post, listen } = await open(t)
  let stored = readSettings({ version: 1, mode: 'manual' })
  let writable = true
  const joined = connectLive(live, {
    runtime: '.', models: '.',
    settings: { load: () => stored, save: next => { if (!writable) return false; stored = readSettings(next); return true } }
  })
  t.after(joined.close)
  const requestCard = (body: object) => fetch(origin + '/persona', { method: 'POST', headers, body: JSON.stringify(body) })
  const original = joined.conversation.card
  const custom = '人物設定の非公開テスト文字列'
  assert.equal(await post('/persona', { card: custom }, {}), 403)
  assert.equal(await post('/persona', { card: '' }), 400)
  assert.equal(await post('/persona', { card: 'あ'.repeat(501) }), 400)
  assert.equal(await post(live.output + 'persona', { card: custom }), 405)
  assert.equal((await fetch(live.output + 'persona')).status, 404)
  writable = false
  assert.equal((await requestCard({ card: custom })).status, 500)
  assert.equal(joined.conversation.card, original)
  writable = true
  const result = await (await requestCard({ card: custom })).json()
  assert.equal(result.card, custom)
  assert.equal(result.customized, true)
  assert.equal(stored?.mode, 'manual')
  assert.equal(stored?.card, custom)
  assert.equal(joined.conversation.card, custom)
  const output = await listen(live.output + 'events')
  assert(!JSON.stringify(await output.state()).includes(custom))
  assert.equal((await requestCard({ card: null })).status, 200)
  assert.equal(joined.conversation.card, original)
  assert.equal(stored?.card, undefined)
  assert.equal((await (await requestCard({})).json()).customized, false)
})
