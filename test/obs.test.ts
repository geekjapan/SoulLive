import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { Reserved, OutputSpeech } from '../src/contract.js'
import { Receiver, type Began, type Packet } from '../src/obs/receiver.js'
import { guardMs, leaseMs, settleMs, Turn } from '../src/obs/turn.js'
import { aheadMs, PageVoice } from '../src/obs/voice.js'

type Event<T = Packet> = T extends unknown ? Omit<T, 'sessionId' | 'seq'> : never

/** A receiver with a hand-driven clock. The page's clock runs 1000 ms ahead of the session's. Its device needs 50 ms. */
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let nowMs = 1000, seq = 0
  const seen = {
    mouth: undefined as OutputSpeech | undefined,
    caption: '', sounding: [] as { sound: string, atMs: number }[], heard: [] as string[], answers: [] as Began[],
    /** Whether the page may sound, and whether the service still waits for it. */
    permitted: true, awaited: true,
    loads: new Map<string, { signal: AbortSignal, done(): void, fail(): void }>()
  }
  const receiver = new Receiver<string>({
    now: () => nowMs,
    caption: text => { seen.caption = text },
    speechPose: identity => { seen.mouth = identity },
    async began(answer) {
      seen.answers.push(answer)
      return seen.awaited
    },
    load: (audioId, signal) => new Promise((resolve, reject) => {
      seen.loads.set(audioId, {
        signal, fail: () => reject(Error()),
        done: () => resolve(new TextEncoder().encode(audioId).buffer as ArrayBuffer)
      })
    }),
    voice: {
      decode: async data => new TextDecoder().decode(data),
      play(sound, earliestMs) {
        if (!seen.permitted) return
        const one = { sound, atMs: Math.max(nowMs + 50, earliestMs) }
        seen.sounding.push(one)
        seen.heard.push(sound)
        return { atMs: one.atMs, stop: () => { seen.sounding = seen.sounding.filter(other => other !== one) } }
      },
      quiet: () => { seen.sounding = [] }
    }
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const begin = (id: string, { epoch = 0, notBeforeMs = 0, untilMs = nowMs + 2000 } = {}) =>
    void receiver.begin({ sessionId: 's', epoch, utteranceId: id, audioId: id, notBeforeMs, untilMs })
  const send = (event: Event, sessionId = 's') => receiver.receive({ ...event, sessionId, seq: ++seq } as Packet)
  return {
    receiver, seen, flush, begin, send,
    get seq() { return seq },
    pass(ms: number) {
      nowMs += ms
      t.mock.timers.tick(ms)
    },
    sync: (epoch = 0, sessionId = 's', delayMs = 0) =>
      receiver.sync({ sessionId, sentAtMs: nowMs - 1000 - delayMs, speech: { epoch, seq } }),
    /** What the service does: it asks for the voice and starts the utterance for the time in the answer. */
    async speak(id: string, { epoch = 0, atMs = nowMs - 1000 } = {}) {
      const { length } = seen.answers
      begin(id, { epoch })
      seen.loads.get(id)?.done()
      await flush()
      const answer = seen.answers[length]
      send({ kind: 'start', utteranceId: id, epoch, atMs: answer && 'atMs' in answer ? answer.atMs : atMs, caption: '字幕 ' + id })
    }
  }
}

test('音の準備ができてから始まりを決め、字幕も声と同じ時刻に始めて一緒に終える', async t => {
  const { receiver, seen, sync, send, begin, pass, flush } = setup(t)
  sync(0, 's', 40)
  sync(0, 's', 3)
  sync(0, 's', 25)
  pass(100)
  begin('a')
  // However long the audio takes to get ready, nothing of it is lost and nothing is seen before it is heard.
  pass(700)
  await flush()
  assert.deepEqual([seen.heard, seen.answers, seen.caption], [[], [], ''])
  seen.loads.get('a')!.done()
  await flush()
  assert.deepEqual(seen.sounding, [{ sound: 'a', atMs: 1850 }])
  // The quickest delivery took 3 ms, so the page's clock is taken to be 1003 ms ahead.
  assert.deepEqual(seen.answers, [{ utteranceId: 'a', epoch: 0, atMs: 847 }])
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 847, caption: '字幕 a' })
  pass(49)
  assert.equal(seen.caption, '')
  pass(1)
  assert.equal(seen.caption, '字幕 a')
  // A Snapshot for another scene or pose changes nothing.
  sync()
  send({ kind: 'end', utteranceId: 'other', epoch: 0, atMs: 850 })
  assert.equal(seen.sounding.length, 1)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 900 })
  pass(52)
  assert.equal(seen.sounding.length, 1)
  pass(1)
  assert.deepEqual([seen.sounding, seen.caption, seen.heard], [[], '', ['a']])
  receiver.disconnect()
})

test('次の発話は、鳴っている発話を切らずに、指定された時刻から始める', async t => {
  const { seen, sync, send, speak, begin, pass, flush } = setup(t)
  sync()
  await speak('a')
  begin('b', { notBeforeMs: 400 })
  seen.loads.get('b')!.done()
  await flush()
  assert.deepEqual(seen.sounding, [{ sound: 'a', atMs: 1050 }, { sound: 'b', atMs: 1400 }])
  assert.deepEqual(seen.answers[1], { utteranceId: 'b', epoch: 0, atMs: 400 })
  pass(400)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 400 })
  send({ kind: 'start', utteranceId: 'b', epoch: 0, atMs: 400, caption: '字幕 b' })
  assert.deepEqual([seen.sounding.map(({ sound }) => sound), seen.caption], [['b'], '字幕 b'])
  // Both are gone at once when they are cancelled.
  begin('c', { notBeforeMs: 800 })
  seen.loads.get('c')!.done()
  await flush()
  assert.equal(seen.sounding.length, 2)
  send({ kind: 'cancelAll', epoch: 1, atMs: 400 })
  assert.deepEqual([seen.sounding, seen.caption], [[], ''])
})

test('取消は再生・字幕・準備中・予約をすべて止め、次の世代だけを通す', async t => {
  const { receiver, seen, sync, send, speak, begin, pass, flush } = setup(t)
  sync()
  await speak('playing')
  receiver.reserve({ sessionId: 's', epoch: 0, utteranceId: 'later', audioId: 'later' })
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 })
  assert.deepEqual([seen.sounding, seen.caption], [[], ''])
  assert(seen.loads.get('later')!.signal.aborted)
  await speak('later')
  receiver.reserve({ sessionId: 's', epoch: 0, utteranceId: 'stale', audioId: 'stale' })
  assert(!seen.loads.has('stale'))
  assert.deepEqual(seen.heard, ['playing'])

  // Cancelled while its audio was still loading.
  begin('loading', { epoch: 1 })
  send({ kind: 'cancelAll', epoch: 2, atMs: 0 })
  assert(seen.loads.get('loading')!.signal.aborted)
  seen.loads.get('loading')!.done()
  await flush()
  pass(50)
  assert.deepEqual([seen.heard, seen.caption, seen.answers.length], [['playing'], '', 1])

  await speak('next', { epoch: 2 })
  assert.deepEqual(seen.sounding, [{ sound: 'next', atMs: 1100 }])
  // A start of a newer generation and a Snapshot both prove a cancellation that was not seen.
  send({ kind: 'start', utteranceId: 'newer', epoch: 3, atMs: 50, caption: '字幕 newer' })
  assert.deepEqual([seen.sounding, seen.caption], [[], '字幕 newer'])
  await speak('last', { epoch: 3 })
  sync(4)
  assert.deepEqual([seen.sounding, seen.caption, seen.heard], [[], '', ['playing', 'next', 'last']])
})

test('再接続・別セッション・取りこぼし・重複では過去の発話を戻さない', async t => {
  const page = setup(t)
  const { receiver, seen, sync, send, speak, pass } = page
  await speak('unsynced')
  sync()
  pass(100)
  await speak('a')
  receiver.disconnect()
  assert.deepEqual([seen.sounding, seen.caption], [[], ''])
  await speak('offline')
  pass(100)
  sync()
  await speak('a', { atMs: 250 })
  send({ kind: 'start', utteranceId: 'before', epoch: 0, atMs: 150, caption: '前' })
  assert.deepEqual([seen.heard, seen.caption], [['a'], ''])
  await speak('b')
  receiver.receive({ kind: 'cancelAll', epoch: 1, atMs: 0, sessionId: 's', seq: page.seq })
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 }, 'old')
  assert.deepEqual(seen.sounding, [{ sound: 'b', atMs: 1250 }])

  // The Snapshot counts an event that did not arrive. It may have been the end.
  receiver.sync({ sessionId: 's', sentAtMs: 200, speech: { epoch: 0, seq: page.seq + 1 } })
  assert.deepEqual(seen.sounding, [])
  sync(0, 'restarted')
  await speak('c')
  assert.deepEqual(seen.heard, ['a', 'b'])
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 300, caption: '新しいセッション' }, 'restarted')
  pass(100)
  assert.equal(seen.caption, '新しいセッション')
})

test('画面から外れている間の発話は、待たせずに断り、戻った後も出さない', async t => {
  const { receiver, seen, sync, send, speak, begin, pass, flush } = setup(t)
  sync()
  await speak('a')
  receiver.show(false)
  assert.deepEqual([seen.sounding, seen.caption], [[], ''])
  pass(100)
  await speak('hidden')
  assert.deepEqual(seen.answers.at(-1), { utteranceId: 'hidden', epoch: 0, missed: 'late' })
  pass(100)
  receiver.show(true)
  await speak('hidden', { atMs: 250 })
  send({ kind: 'start', utteranceId: 'during', epoch: 0, atMs: 150, caption: '間' })
  assert.deepEqual([seen.heard, seen.caption], [['a'], ''])
  // It leaves while the audio is getting ready.
  begin('leaving')
  receiver.show(false)
  seen.loads.get('leaving')!.done()
  await flush()
  assert.deepEqual(seen.answers.at(-1), { utteranceId: 'leaving', epoch: 0, missed: 'late' })
  receiver.show(true)
  await speak('b')
  assert.deepEqual(seen.heard, ['a', 'b'])
})

test('先読みは一度だけ読み込み、始まるまで音も字幕も出さない', async t => {
  const { receiver, seen, sync, speak, begin, flush } = setup(t)
  sync()
  const reserved: Reserved = { sessionId: 's', epoch: 0, utteranceId: 'a', audioId: 'a' }
  receiver.reserve(reserved)
  const first = seen.loads.get('a')!
  first.done()
  receiver.reserve(reserved)
  await flush()
  assert.deepEqual([seen.heard, seen.answers, seen.caption], [[], [], ''])
  await speak('a')
  receiver.reserve(reserved)
  begin('a')
  await flush()
  assert.equal(seen.loads.get('a'), first)
  assert.deepEqual([seen.heard, seen.answers.length], [['a'], 1])
})

test('鳴らさなかった発話の音声は、始まり・終わり・取消・切断のどれかで必ず手放す', async t => {
  const { receiver, seen, sync, send, begin, pass, flush } = setup(t)
  sync()
  let count = 0
  const reserve = async (epoch = 0) => {
    const id = 'r' + count++
    receiver.reserve({ sessionId: 's', epoch, utteranceId: id, audioId: id })
    seen.loads.get(id)!.done()
    await flush()
    assert.equal(receiver.kept, 1)
    return id
  }
  // Another output sounds it, or none does, or this page only learns of the end.
  for (const kinds of [['start', 'end'], ['end']] as const) {
    const utteranceId = await reserve()
    for (const kind of kinds) send(kind === 'start' ? { kind, utteranceId, epoch: 0, atMs: 0 } : { kind, utteranceId, epoch: 0, atMs: 0 })
    assert.equal(receiver.kept, 0)
  }
  // It could not begin in time, its audio was broken, or the service gave up waiting first.
  seen.permitted = false
  begin(await reserve(), { untilMs: 0 })
  await flush()
  assert.equal(receiver.kept, 0)
  begin('broken')
  seen.loads.get('broken')!.fail()
  await flush()
  assert.equal(receiver.kept, 0)
  const slow = await reserve()
  begin(slow, { untilMs: 5000 })
  await flush()
  send({ kind: 'start', utteranceId: slow, epoch: 0, atMs: 0 })
  assert.equal(receiver.kept, 0)
  await reserve()
  receiver.disconnect()
  assert.equal(receiver.kept, 0)
  sync()
  await reserve()
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 })
  assert.equal(receiver.kept, 0)
  // One that it does sound stays until its end.
  seen.permitted = true
  begin(await reserve(1), { epoch: 1 })
  await flush()
  const utteranceId = 'r' + (count - 1)
  send({ kind: 'start', utteranceId, epoch: 1, atMs: 0 })
  assert.equal(receiver.kept, 1)
  send({ kind: 'end', utteranceId, epoch: 1, atMs: 0 })
  pass(100)
  assert.equal(receiver.kept, 0)
})

test('音が出せない時は理由を答え、字幕は出す', async t => {
  await t.test('failed', async t => {
    const { seen, sync, send, begin, flush } = setup(t)
    sync()
    begin('a')
    seen.loads.get('a')!.fail()
    await flush()
    assert.deepEqual(seen.answers, [{ utteranceId: 'a', epoch: 0, missed: 'failed' }])
    send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 0, caption: '読める' })
    assert.equal(seen.caption, '読める')
  })
  await t.test('late', async t => {
    const { seen, sync, begin, pass, flush } = setup(t)
    sync()
    seen.permitted = false
    begin('a', { untilMs: 100 })
    seen.loads.get('a')!.done()
    for (let i = 0; i < 4; i++) {
      await flush()
      pass(20)
    }
    // The permission may arrive a little later than the request.
    assert.deepEqual(seen.answers, [])
    await flush()
    pass(20)
    await flush()
    assert.deepEqual(seen.answers, [{ utteranceId: 'a', epoch: 0, missed: 'late' }])
    seen.permitted = true
    pass(100)
    await flush()
    assert.deepEqual(seen.heard, [])
  })
  await t.test('refused', async t => {
    const { seen, sync, begin, flush } = setup(t)
    sync()
    seen.awaited = false
    begin('a')
    seen.loads.get('a')!.done()
    await flush()
    assert.deepEqual([seen.heard, seen.sounding], [['a'], []])
  })
})

test('文ごとの字幕を切り替え、取消の後は出さない', async t => {
  const { seen, sync, send, pass } = setup(t)
  sync()
  const captions = [{ atMs: 0, text: '一つ目。' }, { atMs: 500, text: '二つ目。' }]
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 0, caption: '全文', captions })
  assert.equal(seen.caption, '一つ目。')
  pass(500)
  assert.equal(seen.caption, '二つ目。')
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 500 })
  assert.equal(seen.caption, '')
  send({ kind: 'start', utteranceId: 'b', epoch: 0, atMs: 500, captions })
  assert.equal(seen.caption, '一つ目。')
  send({ kind: 'cancelAll', epoch: 1, atMs: 500 })
  pass(1000)
  assert.equal(seen.caption, '')
})

test('時計の見積もりが途中で良くなっても、声と字幕の時刻を分けず、終わりも早めない', async t => {
  const { seen, sync, send, begin, pass, flush } = setup(t)
  sync(0, 's', 40)
  begin('a')
  seen.loads.get('a')!.done()
  await flush()
  assert.deepEqual([seen.sounding, seen.answers], [[{ sound: 'a', atMs: 1050 }], [{ utteranceId: 'a', epoch: 0, atMs: 10 }]])
  sync(0, 's', 0)
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 10, caption: '字幕 a' })
  pass(49)
  assert.equal(seen.caption, '')
  pass(1)
  assert.equal(seen.caption, '字幕 a')
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 50 })
  pass(39)
  assert.equal(seen.sounding.length, 1)
  pass(1)
  assert.deepEqual([seen.sounding, seen.caption], [[], ''])
})

/** Turn with a hand-driven clock. */
function turnAt(keep?: (id: string | undefined) => boolean) {
  let nowMs = 1000
  const turn = new Turn(() => nowMs, keep)
  const counts = new Map<string, number>()
  return {
    turn,
    pass: (ms: number) => { nowMs += ms },
    ask(id: string, sounding = false, ability: 'ready' | 'blocked' | 'hidden' = 'ready') {
      const count = (counts.get(id) ?? 0) + 1
      counts.set(id, count)
      return turn.ask(id, count, sounding, ability)
    }
  }
}

test('音声の担当は選ばれた出力だけで、開いただけでは鳴らさない', () => {
  const { turn, ask, pass } = turnAt()
  assert.equal(ask('a'), false)
  assert.equal(turn.state, 'none')
  turn.select('a')
  assert.equal(turn.state, 'waiting')
  assert.equal(ask('b'), false)
  assert(ask('a'))
  assert.equal(turn.state, 'ready')
  pass(500)
  assert(ask('a', true))
  turn.select(undefined)
  assert.equal(ask('a', true), false)
  assert.equal(turn.state, 'none')
})

test('前の出力が停止を伝えるまで、時間がいくら過ぎても次の出力を鳴らさない', () => {
  const { turn, ask, pass } = turnAt()
  turn.select('a')
  assert(ask('a'))
  turn.select('b')
  assert.equal(ask('b'), false)
  assert.equal(turn.state, 'waiting')
  // It fades out first and then says that it is silent.
  assert.equal(ask('a', true), false)
  assert.equal(ask('b'), false)
  assert.equal(ask('a', false), false)
  assert.equal(turn.holder, undefined)
  assert(ask('b'))
  assert.equal(turn.state, 'ready')

  // Nothing is heard from b any more. A browser that stands still would let its last sound out when it goes on.
  turn.select('a')
  pass(3600_000)
  assert.equal(ask('a'), false)
  assert.equal(turn.state, 'waiting')
  // It goes on after all, still sounding, and then it is silent.
  assert.equal(ask('b', true), false)
  assert.equal(ask('a'), false)
  assert.equal(ask('b', false), false)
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
  assert.equal(ask('a'), false)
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
  assert.equal(ask('a', false), false)
  assert.deepEqual([turn.holder, turn.unkept], ['a', true])
  assert.equal(ask('b'), false)
  works = true
  assert.equal(ask('a', false), false)
  assert(ask('b'))
  assert.deepEqual(kept, ['a', undefined, 'b'])
})

test('無音と伝えた後の記録だけができなかった担当は、もう来なくても記録できれば外れる', () => {
  let works = true
  const saved: (string | undefined)[] = []
  const { turn, ask } = turnAt(id => {
    if (works) saved.push(id)
    return works
  })
  turn.select('a')
  assert.equal(ask('a'), true)
  assert.equal(turn.settle(), false)
  turn.select('b')
  assert.equal(ask('b'), false)
  works = false
  assert.equal(ask('a'), false)
  assert.equal(turn.settle(), false)
  // Nobody else gets the voice before that, and the reason stays although another output is selected.
  turn.select('c')
  assert.deepEqual([ask('c'), turn.holder, turn.unkept], [false, 'a', true])
  works = true
  assert.equal(turn.settle(), true)
  assert.deepEqual([turn.holder, turn.unkept, saved.at(-1)], [undefined, false, undefined])
  assert.equal(turn.settle(), false)
  assert.equal(ask('c'), true)

  // One that asks to sound again before that keeps the voice.
  turn.select('a')
  works = false
  ask('c')
  turn.select('c')
  assert.equal(ask('c'), true)
  works = true
  assert.equal(turn.settle(), false)
  assert.equal(turn.holder, 'c')
})

test('遅れて届いた古い要求は、新しい許可を終わらせない', () => {
  const { turn } = turnAt()
  turn.select('a')
  assert(turn.ask('a', 2, false, 'ready'))
  turn.select('b')
  assert.equal(turn.ask('a', 1, false, 'ready'), false)
  assert.equal(turn.ask('b', 1, false, 'ready'), false)
  assert.equal(turn.state, 'waiting')
})

test('前の起動の担当も、戻って無音と伝えるまで待つ', () => {
  let nowMs = 0
  const turn = new Turn(() => nowMs)
  turn.recall('old')
  turn.select('a')
  assert.equal(turn.ask('a', 1, false, 'ready'), false)
  assert.equal(turn.state, 'waiting')
  nowMs = 3600_000
  assert.equal(turn.ask('a', 2, false, 'ready'), false)
  // Its browser runs again and connects under the same id.
  assert.equal(turn.ask('old', 9, true, 'ready'), false)
  assert.equal(turn.ask('a', 3, false, 'ready'), false)
  assert.equal(turn.ask('old', 10, false, 'ready'), false)
  assert(turn.ask('a', 4, false, 'ready'))
})

test('鳴らせない理由と、応答がない出力を操作側へ伝える', () => {
  const { turn, ask, pass } = turnAt()
  turn.select('a')
  assert.equal(ask('a', false, 'blocked'), false)
  assert.equal(turn.state, 'blocked')
  assert.equal(ask('a', false, 'hidden'), false)
  assert.equal(turn.state, 'hidden')
  assert(ask('a'))
  assert.equal(turn.state, 'ready')
  pass(leaseMs + guardMs + 1)
  assert.equal(turn.state, 'lost')
})

test('PageVoice は遅延値が欠落または不正でも有限の開始時刻と安全な無音判定を使う', async t => {
  const saved = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))

  let currentTime = 1
  let outputLatency: unknown = undefined
  let baseLatency: unknown = undefined
  const gates: { state: Int32Array, port: { postMessage(v: unknown): void, onmessage?: (e: { data: number }) => void }, disconnected: boolean }[] = []
  const sources: { startedAt?: number, stoppedAt?: number, onended?: () => void }[] = []

  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode {
    onended?: () => void
    startedAt?: number
    stoppedAt?: number
    constructor() { super(); sources.push(this) }
    start(at = 0) { this.startedAt = at }
    stop(at = 0) { this.stoppedAt = at }
  }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode {
    port = { postMessage() {}, onmessage: undefined as ((e: { data: number }) => void) | undefined }
    disconnected = false
    constructor(_ctx: unknown, name: string, opts?: { processorOptions?: { state?: Int32Array } }) {
      super()
      if (name === 'gate') gates.push({ state: opts!.processorOptions!.state!, port: this.port, disconnected: false })
    }
    override disconnect() {
      const found = gates.find(g => g.port === this.port)
      if (found) found.disconnected = true
    }
  }
  class FakeAudioContext {
    state = 'running'
    sampleRate = 48000
    destination = {}
    onstatechange?: () => void
    audioWorklet = { addModule: async () => {} }
    get currentTime() { return currentTime }
    get outputLatency() { return outputLatency as number }
    get baseLatency() { return baseLatency as number }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource,
    OscillatorNode: FakeSource,
    GainNode: FakeGain
  })

  for (const [outLat, baseLat, expectMinExtraMs] of [
    [undefined, undefined, 0],
    [0, 0, 0],
    [Number.NaN, -0.5, 0],
    [Number.POSITIVE_INFINITY, 0.05, 50],
    [0, 0.04, 40]
  ] as const) {
    gates.length = sources.length = 0
    currentTime = 1
    outputLatency = outLat
    baseLatency = baseLat
    const pv = new PageVoice()
    await new Promise(setImmediate)
    assert.equal(pv.ability, 'ready')
    pv.hold(performance.now() + leaseMs)
    // First play opens the carrier and waits for settleMs.
    assert.equal(pv.play({} as AudioBuffer, 0), undefined)
    assert.equal(sources.length, 1)
    currentTime += settleMs / 1000 + 0.05
    const before = performance.now()
    const playing = pv.play({} as AudioBuffer, 0)
    assert(playing && Number.isFinite(playing.atMs))
    assert(playing.atMs >= before + aheadMs + expectMinExtraMs - 5)
    assert(Number.isFinite(sources[1]!.startedAt))
    // Without a valid outputLatency, sounding must stay true until unknownMs (500 ms) of audio blocks pass.
    pv.hold()
    for (const g of gates) g.port.onmessage?.({ data: currentTime * 48000 / 128 })
    currentTime += 0.3
    assert.equal(pv.sounding, true)
    currentTime += 0.25
    assert.equal(pv.sounding, false)
  }
})

test('PageVoice は高遅延の排出待ちを切り詰めず、非分離または時間内未確認の finish では無音と偽らない', async t => {
  const saved = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  const gates: { state: Int32Array, port: { postMessage: (v: unknown) => void, onmessage?: (e: { data: number }) => void } }[] = []
  let currentTime = 1
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode { start() {} stop() {} }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode {
    port = { postMessage() {}, onmessage: undefined as ((e: { data: number }) => void) | undefined }
    constructor(_ctx: unknown, name: string, opts?: { processorOptions?: { state?: Int32Array } }) {
      super()
      if (name === 'gate') gates.push({ state: opts!.processorOptions!.state!, port: this.port })
    }
  }
  class FakeAudioContext {
    state = 'running'
    sampleRate = 48000
    destination = {}
    outputLatency = 1.5
    baseLatency = 0.02
    audioWorklet = { addModule: async () => {} }
    get currentTime() { return currentTime }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })

  const pv = new PageVoice()
  await new Promise(setImmediate)
  pv.hold(performance.now() + leaseMs)
  pv.play({} as AudioBuffer, 0)
  // Without crossOriginIsolated (Node default), finish() cannot prove silence and returns false.
  assert.equal(pv.finish(), false)
  // Full drain for outputLatency=1.5s is 3020 ms, never truncated to 2000 ms.
  for (const g of gates) g.port.onmessage?.({ data: currentTime * 48000 / 128 })
  currentTime += 2.5
  assert.equal(pv.sounding, true)
  currentTime += 0.6
  assert.equal(pv.sounding, false)
})

test('停止済みゲートは後続の期限更新で再開放されず、AudioContext 中断時も旧再生元を停止する', async t => {
  const { readFileSync } = await import('node:fs')
  const { Script } = await import('node:vm')
  let GateClass: (new (opts: { processorOptions: { state: Int32Array, until: { audio: number, wall: number } } }) => {
    port: { onmessage: ((e: { data: unknown }) => void) | null, sent: unknown[] }
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean
  }) | undefined
  const vmCtx = {
    Atomics, Date,
    AudioWorkletProcessor: class {
      port = { onmessage: null as ((e: { data: unknown }) => void) | null, sent: [] as unknown[], postMessage(m: unknown) { this.sent.push(m) } }
    },
    registerProcessor(name: string, cls: typeof GateClass) { if (name === 'gate') GateClass = cls },
    currentTime: 1, currentFrame: 0
  }
  new Script(readFileSync('web/obs/gate.js', 'utf8')).runInNewContext(vmCtx)
  const gateState = new Int32Array(2)
  const gate = new GateClass!({ processorOptions: { state: gateState, until: { audio: 10, wall: Date.now() + 10000 } } })
  gate.port.onmessage!({ data: null })
  gate.port.onmessage!({ data: { audio: 20, wall: Date.now() + 20000 } })
  const out = [new Float32Array(4)]
  assert.equal(gate.process([[new Float32Array([0.5, 0.5, 0.5, 0.5])]], [out]), false)
  assert.equal(out[0]![0], 0)
  assert.equal(Atomics.load(gateState, 1), 1)
  assert.deepEqual(gate.port.sent, [1])

  const saved = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  let acState = 'running', acTime = 1
  const sources: { stopCount: number }[] = []
  const posted: unknown[] = []
  let acInstance: { onstatechange?: () => void } | undefined
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode {
    stopCount = 0
    constructor() { super(); sources.push(this) }
    start() {}
    stop() { this.stopCount++ }
  }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode {
    port = { postMessage(v: unknown) { posted.push(v) }, onmessage: undefined }
  }
  class FakeAC {
    sampleRate = 48000; destination = {}; outputLatency = 0.05; baseLatency = 0.01
    onstatechange?: () => void
    audioWorklet = { addModule: async () => {} }
    constructor() { acInstance = this }
    get state() { return acState }
    get currentTime() { return acTime }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    AudioContext: FakeAC, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })
  const pv = new PageVoice()
  await new Promise(setImmediate)
  pv.hold(performance.now() + leaseMs)
  pv.play({} as AudioBuffer, 0)
  acTime += settleMs / 1000 + 0.05
  assert(pv.play({} as AudioBuffer, 0))
  assert.equal(sources.length, 2)
  // AudioContext suspend must stop all active sources immediately, not skip source.stop().
  acState = 'suspended'
  acInstance!.onstatechange?.()
  assert.deepEqual(sources.map(s => s.stopCount), [1, 1])
  // Subsequent hold(newUntil) after resume must not post new deadlines to already-stopped gates.
  posted.length = 0
  acState = 'running'
  pv.hold(performance.now() + leaseMs)
  assert.deepEqual(posted, [])
})

test('openOutput は実再生中の非保存離脱で無音未確認なら off も closing も送らず旧字幕を消し、問い合わせ中を含む復帰と無音通知失敗再送を行う', async t => {
  const { openOutput } = await import('../src/obs/page.js')
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  const win = new EventTarget()
  const captionEl = { className: '', hidden: true, textContent: '' }
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: () => captionEl
  })
  let acTime = 1
  const gates: { port: { postMessage: (v: unknown) => void, onmessage?: (e: { data: number }) => void } }[] = []
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode { start() {} stop() {} }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode {
    port = { postMessage() {}, onmessage: undefined as ((e: { data: number }) => void) | undefined }
    constructor(_ctx: unknown, name: string) {
      super()
      if (name === 'gate') gates.push({ port: this.port })
    }
  }
  class FakeAudioContext {
    state = 'running'; sampleRate = 48000; destination = {}; outputLatency = 0.05; baseLatency = 0.01
    audioWorklet = { addModule: async () => {} }
    get currentTime() { return acTime }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    document: doc, window: win, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })

  const asked: { count: number, sound: string, ability: string }[] = []
  let holdAsk: Promise<boolean> | undefined
  let failNextOff = false
  const { receiver, askVoice } = openOutput({
    parent: { append() {} } as unknown as HTMLElement,
    load: async () => new ArrayBuffer(0),
    ask: async state => {
      asked.push(state)
      if (failNextOff && state.sound === 'off') {
        failNextOff = false
        throw Error('network')
      }
      if (holdAsk) {
        const pending = holdAsk
        holdAsk = undefined
        return pending
      }
      return true
    },
    began: async () => true
  })
  t.after(() => win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })))
  await new Promise(resolve => setTimeout(resolve, 20))
  // Actually start playback (carrier then utterance) and show a caption.
  const t0 = performance.now()
  receiver.sync({ sessionId: 's1', sentAtMs: 0, speech: { epoch: 0, seq: 0 } })
  const begin1 = receiver.begin({ sessionId: 's1', epoch: 0, utteranceId: 'u1', audioId: 'a1', notBeforeMs: 0, untilMs: 5000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  acTime += settleMs / 1000 + 0.05
  await begin1
  assert.equal(gates.length, 2)
  receiver.receive({ sessionId: 's1', seq: 1, epoch: 0, kind: 'start', utteranceId: 'u1', atMs: 0, caption: '古い字幕' })
  assert.equal(captionEl.hidden, false)
  assert.equal(captionEl.textContent, '古い字幕')

  // Case A: Non-persisted pagehide while sounding (non-isolated -> finish() is false).
  // Must clear old caption AND send neither off nor closing!
  const beforeHide = asked.length
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
  assert.equal(captionEl.hidden, true)
  assert.equal(captionEl.textContent, '')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(asked.slice(beforeHide), [])

  // Restore via pageshow (even after non-persisted leave): must update joinedAtMs (ignoring older atMs) and resume askVoice.
  const beforeShow = asked.length
  const elapsedBeforeShow = performance.now() - t0
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert(asked.length > beforeShow)
  // An utterance from before pageshow must be ignored (joinedAtMs updated).
  receiver.receive({ sessionId: 's1', seq: 2, epoch: 0, kind: 'start', utteranceId: 'u-old', atMs: Math.max(0, elapsedBeforeShow - 10), caption: '離脱中の字幕' })
  assert.equal(captionEl.hidden, true)
  // An utterance after pageshow is shown.
  receiver.receive({ sessionId: 's1', seq: 3, epoch: 0, kind: 'start', utteranceId: 'u-new', atMs: performance.now() - t0 + 10, caption: '復帰後の字幕' })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(captionEl.hidden, false)
  assert.equal(captionEl.textContent, '復帰後の字幕')

  // Case B: pagehide -> pageshow while an ask() is still in-flight!
  let resolveAsk!: (v: boolean) => void
  holdAsk = new Promise<boolean>(r => { resolveAsk = r })
  void askVoice()
  await new Promise(resolve => setTimeout(resolve, 10))
  const countDuringInflight = asked.length
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  resolveAsk(true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert(asked.length > countDuringInflight)

  // Case C: When hidden and sound=off fails (network error), openOutput retries askVoice automatically.
  for (const g of gates) g.port.onmessage?.({ data: acTime * 48000 / 128 })
  acTime += 1
  failNextOff = true
  const beforeFailOff = asked.length
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  await new Promise(resolve => setTimeout(resolve, 40))
  const offAsks = asked.slice(beforeFailOff).filter(a => a.sound === 'off')
  assert(offAsks.length >= 2, `failed sound=off must be retried, got ${offAsks.length}`)

  // Clean up polling timer.
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
})

test('Receiver は連続発話で旧 end タイマー前や旧 end 到着前に次 start が来ても旧音声を end 時刻に解放する', async t => {
  // Case A: u1's end timer is scheduled, u2 starts before u1's end timer fires.
  await t.test('end タイマー発火前に次 start', async t => {
    const { receiver, seen, sync, speak, send, pass } = setup(t)
    sync()
    await speak('u1')
    assert.equal(receiver.kept, 1)
    assert.equal(seen.sounding.length, 1)
    // u1 ends 100 ms later.
    send({ kind: 'end', utteranceId: 'u1', epoch: 0, atMs: 100 })
    pass(20)
    // u2 starts before u1's end timer fires: must replace caption, keep u1 sounding until its end, then release u1.
    await speak('u2')
    assert.equal(receiver.kept, 2)
    assert.equal(seen.sounding.length, 2)
    pass(79)
    assert.equal(receiver.kept, 2)
    pass(1)
    assert.equal(receiver.kept, 1, 'u1 voice must be released when its end time arrives')
    assert.deepEqual(seen.sounding.map(s => s.sound), ['u2'])
    assert.equal(seen.caption, '字幕 u2')
    send({ kind: 'end', utteranceId: 'u2', epoch: 0, atMs: 200 })
    pass(100)
    assert.equal(receiver.kept, 0)
    assert.deepEqual(seen.sounding, [])
    assert.equal(seen.caption, '')
    receiver.disconnect()
  })
  // Case B: u2 starts before u1's end packet even arrives.
  await t.test('end 到着前に次 start', async t => {
    const { receiver, seen, sync, speak, send, pass } = setup(t)
    sync()
    await speak('u1')
    pass(20)
    await speak('u2')
    assert.equal(receiver.kept, 2)
    // u1's end packet arrives after u2 is already #active.
    send({ kind: 'end', utteranceId: 'u1', epoch: 0, atMs: 100 })
    pass(79)
    assert.equal(receiver.kept, 2)
    pass(1)
    assert.equal(receiver.kept, 1, 'u1 voice must be released even when u1 end arrives after u2 start')
    assert.deepEqual(seen.sounding.map(s => s.sound), ['u2'])
    assert.equal(seen.caption, '字幕 u2')
    send({ kind: 'end', utteranceId: 'u2', epoch: 0, atMs: 200 })
    pass(100)
    assert.equal(receiver.kept, 0)
    assert.deepEqual(seen.sounding, [])
    assert.equal(seen.caption, '')
    receiver.disconnect()
  })
})

test('openOutput は非表示のまま履歴復帰しても定期問合せを継続して lost にせず、旧音声と旧字幕も復活させない', async t => {
  const { openOutput } = await import('../src/obs/page.js')
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  const win = new EventTarget()
  const captionEl = { className: '', hidden: true, textContent: '' }
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: () => captionEl
  })
  let acTime = 1
  const gates: { port: { postMessage: (v: unknown) => void, onmessage?: (e: { data: number }) => void }, posted: unknown[] }[] = []
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode { start() {} stop() {} }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode {
    posted: unknown[] = []
    port = {
      postMessage: (v: unknown) => { this.posted.push(v) },
      onmessage: undefined as ((e: { data: number }) => void) | undefined
    }
    constructor(_ctx: unknown, name: string) {
      super()
      if (name === 'gate') gates.push({ port: this.port, posted: this.posted })
    }
  }
  class FakeAudioContext {
    state = 'running'; sampleRate = 48000; destination = {}; outputLatency = 0.05; baseLatency = 0.01
    audioWorklet = { addModule: async () => {} }
    get currentTime() { return acTime }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    document: doc, window: win, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })

  let nowMs = 0
  const turn = new Turn(() => nowMs)
  turn.select('p1')
  const asked: { count: number, sound: string, ability: string }[] = []
  const { receiver, askVoice } = openOutput({
    parent: { append() {} } as unknown as HTMLElement,
    load: async () => new ArrayBuffer(0),
    ask: async state => {
      asked.push(state)
      return turn.ask('p1', state.count, state.sound === 'on', state.ability as 'ready' | 'blocked' | 'hidden')
    },
    began: async () => true
  })
  t.after(() => win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })))
  await new Promise(resolve => setTimeout(resolve, 20))
  await askVoice()

  // Start playback and caption while visible.
  receiver.sync({ sessionId: 's1', sentAtMs: 0, speech: { epoch: 0, seq: 0 } })
  const begin1 = receiver.begin({ sessionId: 's1', epoch: 0, utteranceId: 'u1', audioId: 'a1', notBeforeMs: 0, untilMs: 5000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  acTime += settleMs / 1000 + 0.05
  await begin1
  assert.equal(gates.length, 2)
  receiver.receive({ sessionId: 's1', seq: 1, epoch: 0, kind: 'start', utteranceId: 'u1', atMs: 0, caption: '旧字幕' })
  assert.equal(captionEl.hidden, false)
  assert.equal(captionEl.textContent, '旧字幕')

  // Leave via persisted pagehide (clears next timer & caption, cuts gates), then drain audio thread.
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
  assert.equal(captionEl.hidden, true)
  assert.equal(captionEl.textContent, '')
  for (const g of gates) g.port.onmessage?.({ data: acTime * 48000 / 128 })
  acTime += 1
  for (const g of gates) g.posted.length = 0

  // Restore via pageshow WHILE STILL HIDDEN (doc.hidden = true).
  doc.hidden = true
  const beforeShow = asked.length
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(asked.length, beforeShow + 1)
  assert.equal(asked.at(-1)!.sound, 'off')
  assert.equal(asked.at(-1)!.ability, 'hidden')
  assert.equal(turn.state, 'hidden')

  // Wait past askEveryMs (500 ms) and advance Turn clock past leaseMs + guardMs (3500 ms) across polls:
  // periodic polling must keep running so Turn stays 'hidden' and never becomes 'lost'.
  const afterFirst = asked.length
  for (let i = 0; i < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 600))
    nowMs += 2000
    assert.equal(turn.state, 'hidden', `must stay hidden and not become lost (step ${i})`)
  }
  assert(asked.length >= afterFirst + 2, `periodic polling must continue while hidden after pageshow, got ${asked.length - afterFirst} follow-up polls`)
  assert(asked.slice(beforeShow).every(a => a.sound === 'off' && a.ability === 'hidden'))
  // Old stopped gates must never receive new deadlines (only null cut at most) and old caption must stay hidden.
  for (const g of gates) assert(g.posted.every(m => m === null), `unexpected deadline posted to stopped gate: ${JSON.stringify(g.posted)}`)
  assert.equal(captionEl.hidden, true)
  assert.equal(captionEl.textContent, '')
})

test('output.ts は HTTP 5xx で無音通知を再試行し、同セッション SSE 再接続時に即座に問い合わせを再送する', async t => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), {
    hidden: true,
    title: '',
    body: { append() {} },
    createElement: () => ({ className: '', hidden: true, textContent: '' })
  })
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode { start() {} stop() {} }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode { port = { postMessage() {}, onmessage: undefined } }
  class FakeAudioContext {
    state = 'running'; sampleRate = 48000; destination = {}; outputLatency = 0.05; baseLatency = 0.01; currentTime = 1
    audioWorklet = { addModule: async () => {} }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  const fetched: { url: string, at: number }[] = []
  let fail5xxCount = 0
  const fakeFetch = async (input: string | URL | Request) => {
    const url = String(input)
    fetched.push({ url, at: performance.now() })
    if (url.startsWith('/voice') && fail5xxCount > 0) {
      fail5xxCount--
      return new Response('unavailable', { status: 503 })
    }
    return new Response(JSON.stringify({ granted: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  Object.assign(globalThis, {
    document: doc, window: win, fetch: fakeFetch, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })

  const outputSpec = '../src/output.js?unit=reconnect5xx'
  await import(outputSpec)
  t.after(() => win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })))
  win.dispatchEvent(new CustomEvent('client', { detail: { id: 'c1', number: 1 } }))
  win.dispatchEvent(new CustomEvent('snapshot', { detail: { sessionId: 'sess1', sentAtMs: 0, speech: { epoch: 0, seq: 0 } } }))
  await new Promise(resolve => setTimeout(resolve, 30))

  // Part 1: HTTP 503 on hidden leave must throw in output.ts so openOutput retries sound=off immediately (not waiting 500 ms).
  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  await new Promise(resolve => setTimeout(resolve, 20))
  fail5xxCount = 1
  const before5xx = fetched.length
  const t5xx = performance.now()
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  await new Promise(resolve => setTimeout(resolve, 80))
  const voiceAfter5xx = fetched.slice(before5xx).filter(f => f.url.startsWith('/voice') && f.url.includes('sound=off'))
  assert(voiceAfter5xx.length >= 2, `503 on sound=off must trigger immediate retry within 80ms, got ${voiceAfter5xx.length}`)
  assert(voiceAfter5xx[1]!.at - t5xx < 200, `retry after 503 must happen before 500ms poll interval`)

  // Part 2: Same-session SSE disconnect -> snapshot must trigger immediate askVoice() well before 500ms poll interval.
  // Wait for a fresh poll so the 500ms timer has just reset, then immediately fire disconnect + same-session snapshot.
  const baseCount = fetched.length
  for (const end = performance.now() + 800; fetched.length === baseCount && performance.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert(fetched.length > baseCount, 'expected periodic poll')
  const beforeReconnect = fetched.length
  const tReconnect = performance.now()
  win.dispatchEvent(new CustomEvent('disconnect', { detail: 0 }))
  win.dispatchEvent(new CustomEvent('snapshot', { detail: { sessionId: 'sess1', sentAtMs: 100, speech: { epoch: 0, seq: 0 } } }))
  await new Promise(resolve => setTimeout(resolve, 50))
  const reconnectAsks = fetched.slice(beforeReconnect).filter(f => f.url.startsWith('/voice') && f.url.includes('sound=off'))
  assert(reconnectAsks.length >= 1, 'same-session snapshot after disconnect must immediately re-send /voice')
  assert(reconnectAsks[0]!.at - tReconnect < 200, `same-session reconnect ask must not wait for 500ms timer (${reconnectAsks[0]!.at - tReconnect}ms)`)
})

test('Receiver は読込中または待機中の非表示から完了前に再表示されても旧発話を再生しない', async t => {
  await t.test('音声読込中に非表示→再表示', async t => {
    const { receiver, seen, sync, begin, flush } = setup(t)
    sync()
    begin('old-loading')
    // Hide while audio is still loading, then show again BEFORE load completes.
    receiver.show(false)
    receiver.show(true)
    seen.loads.get('old-loading')!.done()
    await flush()
    assert.deepEqual(seen.heard, [], 'old utterance must not play after hide->show during load')
    assert.deepEqual(seen.sounding, [])
    assert.deepEqual(seen.answers.at(-1), { utteranceId: 'old-loading', epoch: 0, missed: 'late' })
    assert.equal(receiver.kept, 0)
  })
  await t.test('再生許可待ち中に非表示→再表示', async t => {
    const { receiver, seen, sync, begin, pass, flush } = setup(t)
    sync()
    seen.permitted = false
    begin('old-waiting', { untilMs: 2000 })
    seen.loads.get('old-waiting')!.done()
    await flush()
    // Hide and re-show during retryMs backoff, then permit audio.
    receiver.show(false)
    receiver.show(true)
    seen.permitted = true
    pass(50)
    await flush()
    assert.deepEqual(seen.heard, [], 'old utterance must not play after hide->show during retry wait')
    assert.deepEqual(seen.answers.at(-1), { utteranceId: 'old-waiting', epoch: 0, missed: 'late' })
    assert.equal(receiver.kept, 0)
  })
})

test('openOutput の非終了時非表示は /voice を直列化し並列送信しない', async t => {
  const { openOutput } = await import('../src/obs/page.js')
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: () => ({ className: '', hidden: true, textContent: '' })
  })
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode { start() {} stop() {} }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode { port = { postMessage() {}, onmessage: undefined } }
  class FakeAudioContext {
    state = 'running'; sampleRate = 48000; destination = {}; outputLatency = 0.05; baseLatency = 0.01; currentTime = 1
    audioWorklet = { addModule: async () => {} }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    document: doc, window: win, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })

  let inFlight = 0
  let maxInFlight = 0
  const asked: { count: number, sound: string, ability: string }[] = []
  let holdFirst: (() => void) | undefined
  openOutput({
    parent: { append() {} } as unknown as HTMLElement,
    load: async () => new ArrayBuffer(0),
    ask: async state => {
      asked.push(state)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (asked.length === 1) await new Promise<void>(r => { holdFirst = r })
        return state.ability === 'ready'
      } finally {
        inFlight--
      }
    },
    began: async () => true
  })
  t.after(() => win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(inFlight, 1, 'initial askVoice should be in-flight')
  // Hide while askVoice() is in-flight: must NOT launch a parallel /voice request.
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(maxInFlight, 1, `leave(false) must serialize /voice requests, saw maxInFlight=${maxInFlight}`)
  holdFirst!()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(maxInFlight, 1)
  assert.deepEqual(asked.at(-1), { count: 2, sound: 'off', ability: 'hidden' })
  // After pagehide sets leaving=true, a follow-up visibilitychange (leave(false)) must still send sound=off.
  win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
  const afterPagehide = asked.length
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  assert(asked.length > afterPagehide, 'visibilitychange after pagehide must still notify sound=off when silent')
  assert.deepEqual(asked.at(-1), { count: asked.at(-1)!.count, sound: 'off', ability: 'hidden' })
})

/** An output page with a fake device and nothing to play, asking a service that the test answers. */
async function openQuiet(t: TestContext, answer: (n: number) => Promise<boolean>) {
  const { openOutput } = await import('../src/obs/page.js')
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    AudioBufferSourceNode: globalThis.AudioBufferSourceNode,
    OscillatorNode: globalThis.OscillatorNode,
    GainNode: globalThis.GainNode
  }
  t.after(() => Object.assign(globalThis, saved))
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: () => ({ className: '', hidden: true, textContent: '' })
  })
  class FakeNode { connect(next: unknown) { return next } disconnect() {} }
  class FakeSource extends FakeNode { start() {} stop() {} }
  class FakeGain extends FakeNode {
    gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() { return this }, linearRampToValueAtTime() { return this } }
  }
  class FakeWorklet extends FakeNode { port = { postMessage() {}, onmessage: undefined } }
  class FakeAudioContext {
    state = 'running'; sampleRate = 48000; destination = {}; outputLatency = 0.05; baseLatency = 0.01; currentTime = 1
    audioWorklet = { addModule: async () => {} }
    resume = async () => {}
    decodeAudioData = async (d: ArrayBuffer) => d as unknown as AudioBuffer
  }
  Object.assign(globalThis, {
    document: doc, window: win, AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorklet,
    AudioBufferSourceNode: FakeSource, OscillatorNode: FakeSource, GainNode: FakeGain
  })
  const asked: { count: number, sound: string, ability: string }[] = []
  openOutput({
    parent: { append() {} } as unknown as HTMLElement,
    load: async () => new ArrayBuffer(0),
    ask: async state => answer(asked.push(state)),
    began: async () => true
  })
  t.after(() => win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })))
  return {
    asked,
    hide() {
      doc.hidden = true
      doc.dispatchEvent(new Event('visibilitychange'))
    }
  }
}

/** A request that fails as one to a stopped service does: not at once, and every time. */
const unreachable = async () => {
  await new Promise(resolve => setTimeout(resolve, 5))
  throw Error('unreachable')
}

test('openOutput はサービスに届かない間、非表示になっても問い合わせを連打しない', async t => {
  const { asked, hide } = await openQuiet(t, async n => n === 1 || unreachable())
  await new Promise(resolve => setTimeout(resolve, 20))
  const before = asked.length
  hide()
  await new Promise(resolve => setTimeout(resolve, 200))
  // The notice of silence and one more at once. The next one waits for the ordinary period.
  assert.equal(asked.length - before, 2)
  assert(asked.slice(before).every(a => a.sound === 'off' && a.ability === 'hidden'))
})

test('openOutput は問い合わせ中に非表示になった時の無音通知が失敗しても、周期を待たず一度だけ送り直す', async t => {
  let release!: (granted: boolean) => void
  const { asked, hide } = await openQuiet(t, n => n === 1 ? new Promise<boolean>(resolve => { release = resolve }) : unreachable())
  await new Promise(resolve => setTimeout(resolve, 10))
  hide()
  assert.equal(asked.length, 1, 'the request in flight is not doubled')
  release(true)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(asked.length - 1, 2)
  assert(asked.slice(1).every(a => a.sound === 'off' && a.ability === 'hidden'))
})

test('Turn の #counts は非選択・非担当の古い出力を上限内に収め、担当と選択出力の順序保護は維持する', () => {
  let nowMs = 0
  const turn = new Turn(() => nowMs)
  turn.select('holder')
  assert.equal(turn.ask('holder', 5, false, 'ready'), true)
  assert.equal(turn.ask('old-idle', 5, false, 'ready'), false)
  // Simulate 1100 other outputs asking over a long-running session.
  for (let i = 0; i < 1100; i++) assert.equal(turn.ask(`temp-${i}`, 1, false, 'ready'), false)
  // Holder must still reject replayed older count <= 5.
  assert.equal(turn.ask('holder', 4, false, 'ready'), false)
  assert.equal(turn.ask('holder', 6, false, 'ready'), true)
  // Release holder and verify old-idle's count was evicted so #counts did not grow without bound.
  turn.select('old-idle')
  assert.equal(turn.ask('holder', 7, false, 'ready'), false)
  assert.equal(turn.ask('old-idle', 1, false, 'ready'), true)
})

test('口の受理は音声担当や字幕に依存せず、非表示・再接続・取消で過去を復活させない', t => {
  const { receiver, seen, sync, send, pass } = setup(t)
  const mouth = () => seen.mouth
  seen.permitted = false
  sync()
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 100 })
  assert.equal(mouth(), undefined)
  pass(100)
  assert.deepEqual(mouth(), { sessionId: 's', epoch: 0, utteranceId: 'a' })
  assert.equal(seen.caption, '')
  assert.deepEqual(seen.heard, [])
  receiver.show(false)
  assert.equal(mouth(), undefined)
  receiver.show(true)
  send({ kind: 'start', utteranceId: 'past', epoch: 0, atMs: 50 })
  assert.equal(mouth(), undefined)
  send({ kind: 'start', utteranceId: 'b', epoch: 0, atMs: 100 })
  assert.equal(mouth()?.utteranceId, 'b')
  receiver.disconnect()
  sync()
  assert.equal(mouth(), undefined)
  send({ kind: 'start', utteranceId: 'c', epoch: 0, atMs: 100 })
  assert.equal(mouth()?.utteranceId, 'c')
  send({ kind: 'cancelAll', epoch: 1, atMs: 100 })
  assert.equal(mouth(), undefined)
  sync(0, 'new')
  send({ kind: 'start', utteranceId: 'd', epoch: 0, atMs: 150 }, 'new')
  pass(50)
  assert.deepEqual(mouth(), { sessionId: 'new', epoch: 0, utteranceId: 'd' })
  send({ kind: 'end', utteranceId: 'd', epoch: 0, atMs: 160 }, 'new')
  pass(10)
  assert.deepEqual(mouth(), { sessionId: 'new', epoch: 0, utteranceId: 'd', ending: true })
  receiver.show(false)
  assert.equal(mouth(), undefined)
})

test('開始済みの直前の発話だけを新しい演技へ引き継ぎ、離脱や世代変更で忘れる', t => {
  const { receiver, seen, sync, send, pass } = setup(t)
  const at = (utteranceId: string, atMs: number, epoch = 0) => ({ utteranceId, atMs, epoch })
  const pose = () => seen.mouth
  sync()
  send({ kind: 'start', ...at('a', 0) })
  send({ kind: 'end', ...at('a', 30) })
  send({ kind: 'start', ...at('b', 30) })
  pass(30)
  assert.deepEqual(pose(), { utteranceId: 'b', epoch: 0, sessionId: 's',
    previous: { sessionId: 's', epoch: 0, utteranceId: 'a' } })
  send({ kind: 'end', ...at('b', 30) })
  send({ kind: 'start', ...at('c', 30) })
  assert.equal(pose()?.previous?.utteranceId, 'b')
  receiver.show(false)
  receiver.show(true)
  send({ kind: 'start', ...at('d', 30) })
  assert.equal(pose()?.previous, undefined)
  send({ kind: 'end', ...at('d', 30) })
  receiver.disconnect()
  sync()
  send({ kind: 'start', ...at('e', 30) })
  assert.equal(pose()?.previous, undefined)
  send({ kind: 'end', ...at('e', 30) })
  send({ kind: 'start', ...at('f', 30, 1) })
  assert.equal(pose()?.previous, undefined)
  assert.equal(pose()?.epoch, 1)
})
