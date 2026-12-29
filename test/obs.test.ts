import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { Reserved } from '../src/contract.js'
import { Receiver, type Notice, type Packet, type Played, type Refusal } from '../src/obs/receiver.js'
import { guardMs, leaseMs, Turn } from '../src/obs/turn.js'

type Event<T = Packet> = T extends unknown ? Omit<T, 'sessionId' | 'seq'> : never

/** A receiver with a hand-driven clock. The page's clock runs 1000 ms ahead of the session's. */
function setup(t: TestContext, played: Played | Refusal = { lagMs: 0, skippedMs: 0 }) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let nowMs = 1000, seq = 0
  const seen: {
    caption: string, sounding: null | { sound: string, atMs: number }, heard: string[], notices: Notice[]
    loads: Map<string, { signal: AbortSignal, done(): void, fail(): void }>
  } = { caption: '', sounding: null, heard: [], notices: [], loads: new Map() }
  const receiver = new Receiver<string>({
    now: () => nowMs,
    caption: text => { seen.caption = text },
    notify: notice => seen.notices.push(notice),
    load: (audioId, signal) => new Promise((resolve, reject) => {
      seen.loads.set(audioId, {
        signal, fail: () => reject(Error()),
        done: () => resolve(new TextEncoder().encode(audioId).buffer as ArrayBuffer)
      })
    }),
    voice: {
      decode: async data => new TextDecoder().decode(data),
      play(sound, atMs) {
        if (typeof played === 'string') return played
        seen.sounding = { sound, atMs }
        seen.heard.push(sound)
        return played
      },
      stop() { seen.sounding = null }
    }
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  return {
    receiver, seen, flush,
    get seq() { return seq },
    pass(ms: number) {
      nowMs += ms
      t.mock.timers.tick(ms)
    },
    sync: (epoch = 0, sessionId = 's', delayMs = 0) =>
      receiver.sync({ sessionId, sentAtMs: nowMs - 1000 - delayMs, speech: { epoch, seq } }),
    send: (event: Event, sessionId = 's') => receiver.receive({ ...event, sessionId, seq: ++seq } as Packet),
    async speak(id: string, { epoch = 0, atMs = nowMs - 1000 } = {}) {
      const said = { caption: '字幕 ' + id, audioId: id, sessionId: 's', seq: ++seq }
      receiver.receive({ kind: 'start', utteranceId: id, epoch, atMs, ...said })
      seen.loads.get(id)?.done()
      await flush()
    }
  }
}

test('発話をセッションの時計で鳴らし、字幕と一緒に終える', async t => {
  const { receiver, seen, sync, send, speak, pass } = setup(t)
  sync(0, 's', 40)
  sync(0, 's', 3)
  sync(0, 's', 25)
  pass(100)
  await speak('a')
  // The quickest delivery took 3 ms, so the page's clock is taken to be 1003 ms ahead.
  assert.deepEqual(seen.sounding, { sound: 'a', atMs: 1103 })
  pass(3)
  assert.equal(seen.caption, '字幕 a')
  assert.deepEqual(seen.notices, [{ kind: 'playing', utteranceId: 'a', epoch: 0, lagMs: 0, skippedMs: 0 }])
  // A Snapshot for another scene or pose changes nothing.
  sync()
  assert.equal(seen.heard.length, 1)
  send({ kind: 'end', utteranceId: 'other', epoch: 0, atMs: 103 })
  assert(seen.sounding)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 103 })
  pass(3)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  receiver.disconnect()
})

test('取消は再生・字幕・読込中・予約をすべて止め、次の世代だけを通す', async t => {
  const { receiver, seen, sync, send, speak, pass, flush } = setup(t)
  sync()
  await speak('playing')
  receiver.reserve({ sessionId: 's', epoch: 0, utteranceId: 'later', audioId: 'later' })
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 })
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  assert(seen.loads.get('later')!.signal.aborted)
  await speak('later')
  receiver.reserve({ sessionId: 's', epoch: 0, utteranceId: 'stale', audioId: 'stale' })
  assert(!seen.loads.has('stale'))
  assert.deepEqual(seen.heard, ['playing'])

  // Cancelled while its audio was still loading.
  send({ kind: 'start', utteranceId: 'loading', epoch: 1, atMs: 0, caption: 'x', audioId: 'loading' })
  send({ kind: 'cancelAll', epoch: 2, atMs: 0 })
  assert(seen.loads.get('loading')!.signal.aborted)
  seen.loads.get('loading')!.done()
  await flush()
  pass(50)
  assert.deepEqual(seen.heard, ['playing'])
  assert.equal(seen.caption, '')

  await speak('next', { epoch: 2 })
  assert.deepEqual(seen.sounding, { sound: 'next', atMs: 1050 })
  // The start of a newer generation and a Snapshot both prove a cancellation that was not seen.
  await speak('newer', { epoch: 3 })
  assert.deepEqual(seen.heard, ['playing', 'next', 'newer'])
  sync(4)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
})

test('再接続・別セッション・取りこぼし・重複では過去の発話を戻さない', async t => {
  const page = setup(t)
  const { receiver, seen, sync, send, speak, pass } = page
  await speak('unsynced')
  sync()
  pass(100)
  await speak('a')
  receiver.disconnect()
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  await speak('offline')
  pass(100)
  sync()
  await speak('a')
  await speak('before', { atMs: 150 })
  assert.deepEqual(seen.heard, ['a'])
  await speak('b')
  receiver.receive({ kind: 'cancelAll', epoch: 1, atMs: 0, sessionId: 's', seq: page.seq })
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 }, 'old')
  assert.deepEqual(seen.sounding, { sound: 'b', atMs: 1200 })

  // The Snapshot counts an event that did not arrive. It may have been the end.
  receiver.sync({ sessionId: 's', sentAtMs: 200, speech: { epoch: 0, seq: page.seq + 1 } })
  assert.equal(seen.sounding, null)
  sync(0, 'restarted')
  await speak('c')
  assert.deepEqual(seen.heard, ['a', 'b'])
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 300, caption: '新しいセッション' }, 'restarted')
  pass(100)
  assert.equal(seen.caption, '新しいセッション')
})

test('画面から外れている間の発話は、戻った後も出さない', async t => {
  const { receiver, seen, sync, speak, pass } = setup(t)
  sync()
  await speak('a')
  receiver.show(false)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  pass(100)
  await speak('hidden')
  pass(100)
  receiver.show(true)
  await speak('hidden')
  await speak('during', { atMs: 150 })
  assert.deepEqual(seen.heard, ['a'])
  assert.equal(seen.caption, '')
  await speak('b')
  assert.deepEqual(seen.heard, ['a', 'b'])
})

test('先読みは一度だけ読み込み、始まるまで音も字幕も出さない', async t => {
  const { receiver, seen, sync, speak, flush } = setup(t)
  sync()
  const reserved: Reserved = { sessionId: 's', epoch: 0, utteranceId: 'a', audioId: 'a' }
  receiver.reserve(reserved)
  const first = seen.loads.get('a')!
  first.done()
  receiver.reserve(reserved)
  await flush()
  assert.deepEqual(seen.heard, [])
  assert.equal(seen.caption, '')
  await speak('a')
  receiver.reserve(reserved)
  assert.equal(seen.loads.get('a'), first)
  assert.deepEqual(seen.heard, ['a'])
})

test('音が出せない時も字幕は出し、理由だけを知らせる', async t => {
  for (const reason of ['blocked', 'elsewhere', 'late', 'failed'] as const) {
    await t.test(reason, async t => {
      const { seen, sync, send, flush } = setup(t, reason === 'failed' ? undefined : reason)
      sync()
      send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 0, caption: '読める', audioId: 'a' })
      if (reason === 'failed') seen.loads.get('a')!.fail()
      else seen.loads.get('a')!.done()
      await flush()
      assert.deepEqual(seen.notices, [{ kind: 'silent', utteranceId: 'a', epoch: 0, reason }])
      assert.equal(seen.caption, '読める')
    })
  }
})

test('文ごとの字幕を切り替え、遅れて鳴り始めた声は最後まで鳴らす', async t => {
  const { seen, sync, send, pass, flush } = setup(t, { lagMs: 30, skippedMs: 0 })
  sync()
  const captions = [{ atMs: 0, text: '一つ目。' }, { atMs: 500, text: '二つ目。' }]
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 0, caption: '全文', captions, audioId: 'a' })
  seen.loads.get('a')!.done()
  await flush()
  assert.equal(seen.caption, '一つ目。')
  pass(500)
  assert.equal(seen.caption, '二つ目。')
  pass(500)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 1000 })
  pass(29)
  assert(seen.sounding)
  pass(1)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')

  send({ kind: 'start', utteranceId: 'b', epoch: 0, atMs: 1030, captions })
  assert.equal(seen.caption, '一つ目。')
  send({ kind: 'cancelAll', epoch: 1, atMs: 1030 })
  pass(1000)
  assert.equal(seen.caption, '')
})

test('時計の見積もりが途中で良くなっても、鳴っている発話の終わりを早めない', async t => {
  const { seen, sync, send, speak, pass } = setup(t)
  sync(0, 's', 40)
  await speak('a')
  sync(0, 's', 0)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 0 })
  pass(39)
  assert.deepEqual(seen.sounding, { sound: 'a', atMs: 1040 })
  pass(1)
  assert.equal(seen.sounding, null)
})

// The rest needs a browser and a display, so it runs only on request:
// SOULLIVE_OBS_EVIDENCE=<new directory> SOULLIVE_OBS_MODEL=<INP or INX> node --test dist/test/obs.test.js

/** Turn with a hand-driven clock. */
function turnAt(keep?: (id: string | undefined) => boolean) {
  let nowMs = 1000
  const turn = new Turn(() => nowMs, keep)
  const counts = new Map<string, number>()
  return {
    turn,
    pass: (ms: number) => { nowMs += ms },
    now: () => nowMs,
    ask(id: string, sounding = false, ability: 'ready' | 'blocked' | 'hidden' = 'ready') {
      const count = (counts.get(id) ?? 0) + 1
      counts.set(id, count)
      return turn.ask(id, count, sounding, ability)
    }
  }
}

test('音声の担当は選ばれた出力だけで、開いただけでは鳴らさない', () => {
  const { turn, ask, now, pass } = turnAt()
  assert.equal(ask('a'), undefined)
  assert.equal(turn.state, 'none')
  turn.select('a')
  assert.equal(turn.state, 'waiting')
  assert.equal(ask('b'), undefined)
  const sinceMs = now()
  assert.deepEqual(ask('a'), { sinceMs })
  assert.equal(turn.state, 'ready')
  // The permission goes on from the same beginning while the page renews it.
  pass(500)
  assert.deepEqual(ask('a', true), { sinceMs })
  // A page that had stopped begins anew, so what started before is not its own.
  pass(500)
  assert.deepEqual(ask('a', false), { sinceMs: sinceMs + 1000 })
  turn.select(undefined)
  assert.equal(ask('a', true), undefined)
  assert.equal(turn.state, 'none')
})

test('前の出力が停止を伝えるまで、時間がいくら過ぎても次の出力を鳴らさない', () => {
  const { turn, ask, pass } = turnAt()
  turn.select('a')
  assert(ask('a'))
  turn.select('b')
  assert.equal(ask('b'), undefined)
  assert.equal(turn.state, 'waiting')
  // It fades out first and then says that it is silent.
  assert.equal(ask('a', true), undefined)
  assert.equal(ask('b'), undefined)
  assert.equal(ask('a', false), undefined)
  assert.equal(turn.holder, undefined)
  assert(ask('b'))
  assert.equal(turn.state, 'ready')

  // Nothing is heard from b any more. A browser that stands still would let its last sound out when it goes on.
  turn.select('a')
  pass(3600_000)
  assert.equal(ask('a'), undefined)
  assert.equal(turn.state, 'waiting')
  // It goes on after all, still sounding, and then it is silent.
  assert.equal(ask('b', true), undefined)
  assert.equal(ask('a'), undefined)
  assert.equal(ask('b', false), undefined)
  assert(ask('a'))

  // Returning to a page whose permission is still running needs no wait.
  turn.select('b')
  turn.select('a')
  assert(ask('a', true))
})

test('担当の変更は、記録できた時だけ起きる', () => {
  let works = false
  const kept: (string | undefined)[] = []
  const { turn, ask } = turnAt(id => {
    if (works) kept.push(id)
    return works
  })
  turn.select('a')
  assert.equal(ask('a'), undefined)
  assert.deepEqual([turn.holder, turn.state, turn.unkept], [undefined, 'waiting', true])
  works = true
  assert(ask('a'))
  assert.deepEqual([turn.holder, turn.state, turn.unkept], ['a', 'ready', false])
  // Renewing changes nothing, so it needs no write.
  works = false
  assert(ask('a', true))
  assert(ask('a', false))
  assert.equal(turn.unkept, false)

  // The same when it is given back.
  turn.select('b')
  assert.equal(ask('a', false), undefined)
  assert.deepEqual([turn.holder, turn.unkept], ['a', true])
  assert.equal(ask('b'), undefined)
  works = true
  assert.equal(ask('a', false), undefined)
  assert(ask('b'))
  assert.deepEqual(kept, ['a', undefined, 'b'])
})

test('遅れて届いた古い要求は、新しい許可を終わらせない', () => {
  const { turn } = turnAt()
  turn.select('a')
  assert(turn.ask('a', 2, false, 'ready'))
  turn.select('b')
  assert.equal(turn.ask('a', 1, false, 'ready'), undefined)
  assert.equal(turn.ask('b', 1, false, 'ready'), undefined)
  assert.equal(turn.state, 'waiting')
})

test('前の起動の担当も、戻って無音と伝えるまで待つ', () => {
  let nowMs = 0
  const turn = new Turn(() => nowMs, undefined, 'old')
  turn.select('a')
  assert.equal(turn.ask('a', 1, false, 'ready'), undefined)
  assert.equal(turn.state, 'waiting')
  nowMs = 3600_000
  assert.equal(turn.ask('a', 2, false, 'ready'), undefined)
  // Its browser runs again and connects under the same id.
  assert.equal(turn.ask('old', 9, true, 'ready'), undefined)
  assert.equal(turn.ask('a', 3, false, 'ready'), undefined)
  assert.equal(turn.ask('old', 10, false, 'ready'), undefined)
  assert(turn.ask('a', 4, false, 'ready'))
})

test('鳴らせない理由と、応答がない出力を操作側へ伝える', () => {
  const { turn, ask, pass } = turnAt()
  turn.select('a')
  assert.equal(ask('a', false, 'blocked'), undefined)
  assert.equal(turn.state, 'blocked')
  assert.equal(ask('a', false, 'hidden'), undefined)
  assert.equal(turn.state, 'hidden')
  assert(ask('a'))
  assert.equal(turn.state, 'ready')
  pass(leaseMs + guardMs + 1)
  assert.equal(turn.state, 'lost')
})
