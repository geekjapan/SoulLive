import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { start } from '../src/server.js'
import { maxBytes, receiveSpeech, syncSpeech, type OutputStatus, type Snapshot, type SpeechPacket } from '../src/contract.js'
import { eye, header, yaw } from './header.js'

const idOf = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const

async function open(t: TestContext) {
  const live = await start(0, 0)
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
  async function listen(url: string) {
    const abort = new AbortController()
    t.after(() => abort.abort())
    const reader = (await fetch(url, { signal: abort.signal })).body!.pipeThrough(new TextDecoderStream()).getReader()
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
      return { event: packet.match(/^event: (.*)$/m)?.[1] ?? 'message', data: JSON.parse(packet.replace(/^(event: .*\n)?data: /, '')) }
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

test('Host 不一致・大きすぎる入力・未接続の形式を拒否し、状態を変えない', async t => {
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
  // Without the Iki module its format must fail, not fall through to another reader.
  if (!existsSync('dist/src/model/iki.js')) {
    assert.equal(await post('/model/iki', header()), 501)
    assert.equal((await fetch(live.output + 'model/iki-player.js')).status, 404)
  }
  assert.equal((await (await listen(live.output + 'events')).state()).revision, 1)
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
  const bytes = header()
  const modelId = idOf(bytes)
  await load(bytes)
  const { sessionId } = live
  const at = (utteranceId: string, epoch: number) => ({ utteranceId, epoch, atMs: live.now() })
  assert(live.publishSpeech(sessionId, { kind: 'start', ...at('u1', 0), caption: 'こんにちは', audioId: 'a1' }))
  const first = await listen(live.output + 'events')
  let state = syncSpeech(undefined, await first.state())
  assert.equal(state.active, null)
  live.perform(modelId, {}, { utteranceId: 'u1', epoch: 0, value: 1 })
  assert.deepEqual((await first.state()).actor?.pose.mouth, { source: 'speech', value: 1 })

  assert(live.publishSpeech(sessionId, { kind: 'cancelAll', epoch: 1, atMs: live.now() }))
  state = receiveSpeech(state, await first.until<SpeechPacket>('speech'))
  const cancelled = await first.state()
  assert.equal(syncSpeech(state, cancelled), state)
  assert.deepEqual(cancelled.actor?.pose, {})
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
  assert.equal(logged.mock.callCount(), 4)
  stop()
  assert(say('u3'))
  assert.deepEqual(last, [1, 2, 3, 4, 5])
  assert.deepEqual(late, [4, 5])
  assert.equal(logged.mock.callCount(), 4)
})

test('出力の表示失敗は購読を切らずに操作側だけへ件数で伝わり、再読込の指示で試行番号が変わる', async t => {
  const { live, origin, post, load, listen } = await open(t)
  const bytes = header()
  await load(bytes)
  const control = await listen(origin + '/events')
  const status = () => control.until<OutputStatus>('outputs')
  assert.deepEqual(await status(), { connected: 0, failed: 0, restorable: false })
  const output = await listen(live.output + 'events')
  const { id } = await output.until<{ id: string }>('client')
  const before = await output.state()
  assert.equal(before.revision, 1)
  assert.deepEqual(await status(), { connected: 1, failed: 0, restorable: false })
  const report = async (path: string, headers = {}) => (await fetch(live.output + path, { headers })).status
  const failed = `report?client=${id}&failed=`
  assert.equal(await report(failed + idOf(bytes), { 'Sec-Fetch-Site': 'cross-site' }), 403)
  assert.equal(await report(failed + 'anything'), 404)
  assert.equal(await report(`report?client=${crypto.randomUUID()}&failed=${idOf(bytes)}`), 404)
  assert.equal((await fetch(`${origin}/${failed}${idOf(bytes)}`)).status, 404)
  assert.equal(await post(live.output + failed + idOf(bytes), {}), 405)
  assert.equal(await report(failed + idOf(bytes)), 204)
  assert.deepEqual(await status(), { connected: 1, failed: 1, restorable: false })
  // The same subscription goes on: no second Snapshot, and speech issued now arrives next.
  live.publishSpeech(live.sessionId, { kind: 'start', utteranceId: 'u1', epoch: 0, atMs: live.now() })
  assert.equal((await output.next()).event, 'speech')
  await output.state()
  assert.equal(await post('/output/reload', { modelId: idOf(header(3)) }), 409)
  assert.equal(await post('/output/reload', { modelId: idOf(bytes) }), 204)
  const next = await output.next()
  assert.equal(next.event, 'message')
  assert.equal(next.data.actor.loadRevision, before.actor!.loadRevision + 2)
  assert.equal(await report(failed), 204)
  assert.deepEqual(await status(), { connected: 1, failed: 0, restorable: false })
  output.close()
  assert.deepEqual(await status(), { connected: 0, failed: 0, restorable: false })
})

test('出力で表示できたモデルを1件だけ残し、操作側の1回の要求で戻す', async t => {
  const { live, origin, key, post, load, listen } = await open(t)
  const [good, bad, worse, other] = [header(2), header(3), header(4), header(5)]
  const restore = (bytes: Buffer, path = '/model/restore') => post(path, { modelId: idOf(bytes) })
  const current = () => live.snapshot().actor?.model.id
  assert.equal(await restore(good), 409)
  await load(good)
  assert.equal(await restore(good), 409)
  assert.equal(await post('/manual', { modelId: idOf(good), part: 'mouth', value: 1 }), 204)
  assert.equal(await post('/scene', { x: 0.5, y: 0, scale: 1 }), 204)

  const control = await listen(origin + '/events')
  const status = () => control.until<OutputStatus>('outputs')
  await status()
  const output = await listen(live.output + 'events')
  const { id } = await output.until<{ id: string }>('client')
  await status()
  const failing = async (bytes: Buffer) => {
    await load(bytes)
    await status()
    assert.equal((await fetch(`${live.output}report?client=${id}&failed=${idOf(bytes)}`)).status, 204)
    assert.deepEqual(await status(), { connected: 1, failed: 1, restorable: true })
  }
  // A model that the outputs could not show never takes the place of the one that they could.
  await failing(bad)
  await failing(worse)
  assert.equal(await restore(worse, live.output + 'model/restore'), 405)
  assert.equal(await post('/model/restore', { modelId: idOf(worse) }, { Origin: origin, 'X-Control-Key': key + '0' }), 403)
  assert.equal(await restore(bad), 409)
  assert.equal(current(), idOf(worse))
  assert.deepEqual((await Promise.all([restore(worse), restore(worse)])).sort(), [204, 409])
  assert.deepEqual(await status(), { connected: 1, failed: 0, restorable: false })
  const { actor, scene } = live.snapshot()
  assert.equal(actor?.model.id, idOf(good))
  assert.deepEqual([actor?.manual, actor?.pose, scene.x], [{}, {}, 0.5])
  assert.deepEqual(Buffer.from(await (await fetch(live.output + 'model/' + idOf(good))).arrayBuffer()), good)
  assert.equal((await fetch(live.output + 'model/' + idOf(worse))).status, 404)
  assert.equal(await restore(good), 409)
  assert.equal(await post('/manual', { modelId: idOf(good), part: 'mouth', value: 1 }), 204)

  // Closing the output that failed does not make its model good. A later output that shows it does.
  await failing(bad)
  output.close()
  assert.deepEqual(await status(), { connected: 0, failed: 0, restorable: true })
  await load(other)
  assert.equal(await restore(other), 204)
  assert.equal(current(), idOf(good))
  await load(other)
  const next = await listen(live.output + 'events')
  const { id: nextId } = await next.until<{ id: string }>('client')
  for (const failed of [idOf(other), '']) {
    assert.equal((await fetch(`${live.output}report?client=${nextId}&failed=${failed}`)).status, 204)
  }
  await load(bad)
  assert.equal(await restore(bad), 204)
  assert.equal(current(), idOf(other))
})
