import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { acceptsSpeech, resolvePart, type SpeechEvent } from '../src/contract.js'
import { chibiVoice, pinned } from '../src/speech/chibi.js'
import { at, hopMs, levels, onAxis, track, wav, type Clip } from '../src/speech/clip.js'
import { Speech, type Failed, type Id, type Options, type Sink } from '../src/speech/queue.js'

const rate = 24000

/** [ms, loudness] stretches of a 200 Hz tone. */
function tone(...parts: [number, number][]): Clip {
  const samples = parts.flatMap(([ms, gain]) =>
    Array.from({ length: ms * rate / 1000 }, (_, i) => Math.round(gain * 32767 * Math.sin(2 * Math.PI * 200 * i / rate))))
  return { samples: Int16Array.from(samples), sampleRate: rate }
}
/** 1000 ms of voice. Its first voiced hop is the first one, so nothing is cut. */
const second = tone([1000, 0.5])
const settled = () => new Promise(resolve => setImmediate(resolve))

/** The pure queue: a clock moved by hand and a synthesizer answered by hand. */
function stage(t: TestContext, options: Partial<Options> = {}) {
  let ms = 0
  const asked: { text: string, signal: AbortSignal, answer: (clip?: Clip) => Promise<unknown> }[] = []
  const speech = new Speech({
    sessionId: 's1',
    now: () => ms,
    synthesize: (text, signal) => new Promise((resolve, reject) => {
      asked.push({ text, signal, answer: clip => { clip ? resolve(clip) : reject(new Error('broken')); return settled() } })
    }),
    ...options
  })
  // Unanswered lines would keep the process until they time out.
  t.after(() => speech.cancelAll())
  const log = listen(speech)
  const add = (utteranceId: string, epoch = 0, text = utteranceId, sessionId = 's1') =>
    speech.add({ sessionId, utteranceId, epoch, text })
  const pass = (to: number) => { ms = to }
  const move = (to: number) => { pass(to); return speech.update() }
  return { speech, asked, log, add, pass, move }
}

function listen(speech: Speech) {
  const events: string[] = []
  const reserved: Id[] = []
  const failed: Failed[] = []
  const sink: Sink = {
    event: event => { events.push(`${event.kind} ${event.kind === 'cancelAll' ? '' : event.utteranceId + ' '}${event.epoch} @${event.atMs}`) },
    reserved: utterance => { reserved.push(utterance) },
    failed: utterance => { failed.push(utterance) }
  }
  return { events, reserved, failed, detach: speech.attach(sink) }
}

test('PCM の音量から口を決め、声の前の無音を除いて開始をそろえる', () => {
  const clip = tone([300, 0], [400, 0.5], [200, 0], [300, 0.05], [100, 0])
  const made = track('あ', clip)
  assert(Math.abs(made.durationMs - 1030) <= 2 * hopMs)
  const onset = levels(made).findIndex(level => level >= -50) * hopMs
  assert(onset <= 40)
  assert.equal(made.mouth[0], 0)
  assert.equal(made.mouth.at(-1), 0)
  assert(made.mouth.every(open => open >= 0 && open <= 1))
  const opened = made.mouth.findIndex(open => open > 0.1) * hopMs
  assert(Math.abs(opened - onset) <= hopMs, `${opened} / ${onset}`)
  assert(at(made, 200).mouth > 0.95)
  assert.equal(at(made, 530).mouth, 0)
  const soft = at(made, 780).mouth
  assert(soft > 0.1 && soft < 0.5, String(soft))
  assert.equal(at(made, 5000).mouth, 0)
  assert.throws(() => track('あ', tone([300, 0])))
  assert.throws(() => track('あ', { ...clip, sampleRate: 0 }))
})

test('字幕は元の文のまま、各文の声が始まる時に替わる', () => {
  const clip = tone([100, 0], [400, 0.5], [300, 0], [400, 0.5])
  const pieces = [{ text: 'はい。', samples: 0.6 * rate }, { text: '次です。', samples: 0.6 * rate }]
  const { captions } = track('はい。 次です', { ...clip, pieces })
  assert.deepEqual(captions.map(({ text }) => text), ['はい。', '次です'])
  assert.equal(captions[0]!.atMs, 0)
  assert(Math.abs(captions[1]!.atMs - 730) <= 2 * hopMs, String(captions[1]!.atMs))
  assert.deepEqual(track('<b>別</b>', { ...clip, pieces }).captions, [{ atMs: 0, text: '<b>別</b>' }])
  assert.deepEqual(track('全文', clip).captions, [{ atMs: 0, text: '全文' }])
})

test('口をモデルの軸へ移し、PCM を WAV にする', () => {
  assert.deepEqual([0, 0.5, 1].map(open => onAxis({ min: -1, max: 2 }, open)), [-1, 0.5, 2])
  const bytes = Buffer.from(wav({ samples: Int16Array.of(1, -2), sampleRate: rate }))
  assert.equal(bytes.length, 48)
  assert.equal(bytes.toString('latin1', 0, 4) + bytes.toString('latin1', 8, 16), 'RIFFWAVEfmt ')
  assert.deepEqual([bytes.readUInt32LE(4), bytes.readUInt32LE(24), bytes.readUInt32LE(40)], [40, rate, 4])
  assert.deepEqual([bytes.readInt16LE(44), bytes.readInt16LE(46)], [1, -2])
})

test('一つの時計で発話を順に流し、同じ世代の次の発話も受け取る', async t => {
  const { speech, asked, log, add, move } = stage(t)
  assert.equal(add('a'), null)
  assert.equal(add('b'), null)
  assert.deepEqual(asked.map(({ text }) => text), ['a'])
  move(50)
  await asked[0]!.answer(second)
  await asked[1]!.answer(second)
  assert.deepEqual(log.reserved.map(({ utteranceId }) => utteranceId), ['a', 'b'])
  assert.deepEqual(speech.pending, [{ utteranceId: 'a', state: 'playing' }, { utteranceId: 'b', state: 'reserved' }])
  assert.equal(speech.audio('b')?.samples.length, rate)
  const frame = move(550)!
  assert.deepEqual({ ...frame, mouth: 0 },
    { sessionId: 's1', utteranceId: 'a', epoch: 0, atMs: 550, positionMs: 500, mouth: 0, caption: 'a',
      performance: { expression: 'neutral', gaze: 'center', gesture: 'none' } })
  assert(frame.mouth > 0.9)
  assert.deepEqual(speech.pending.map(({ state }) => state), ['playing', 'reserved'])
  // The change is timed by the clock, not by the late frame.
  assert.equal(move(1063)?.utteranceId, 'b')
  assert.equal(speech.audio('a'), undefined)
  assert.equal(move(2050), null)
  assert.equal(add('c'), null)
  await asked[2]!.answer(second)
  assert.equal(move(2250)?.utteranceId, 'c')
  assert.deepEqual(log.events, ['start a 0 @50', 'end a 0 @1050', 'start b 0 @1050', 'end b 0 @2050', 'start c 0 @2050'])
})

test('声を出す側が答えた時刻から、口と字幕を始める。答えを待つ間は何も始めない', async t => {
  const begun: { utteranceId: string, notBeforeMs: number, answer: (atMs?: number) => Promise<unknown>, fail: () => Promise<unknown> }[] = []
  const { speech, asked, log, add, move } = stage(t, {
    begin: ({ utteranceId }, notBeforeMs) => new Promise((resolve, reject) => {
      begun.push({
        utteranceId, notBeforeMs,
        answer: atMs => { resolve(atMs); return settled() }, fail: () => { reject(Error()); return settled() }
      })
    })
  })
  for (const id of ['a', 'b', 'c', 'd']) add(id)
  for (let i = 0; i < 4; i++) await asked[i]!.answer(second)
  // However long the speaker needs, the line is not lost and nothing is shown before it is heard.
  assert.equal(move(900), null)
  assert.deepEqual([begun.length, log.events], [1, []])
  await begun[0]!.answer(1000)
  assert.equal(move(999), null)
  assert.deepEqual(move(1000)?.positionMs, 0)
  // The next one is asked for shortly before this one ends, and follows without a gap.
  move(1499)
  assert.equal(begun.length, 1)
  move(1500)
  assert.deepEqual([begun[1]!.utteranceId, begun[1]!.notBeforeMs], ['b', 2000])
  await begun[1]!.answer(2000)
  assert.equal(move(2000)?.utteranceId, 'b')
  // A speaker that needs longer leaves a pause. It costs no word.
  move(2500)
  assert.equal(move(3100), null)
  await begun[2]!.answer(3250)
  assert.equal(move(3249), null)
  assert.equal(move(3250)?.utteranceId, 'c')
  // Nobody hears it: the captions and the mouth go on alone.
  move(3750)
  await begun[3]!.answer()
  assert.equal(move(4250)?.utteranceId, 'd')
  assert.deepEqual(log.events, ['start a 0 @1000', 'end a 0 @2000', 'start b 0 @2000', 'end b 0 @3000',
    'start c 0 @3250', 'end c 0 @4250', 'start d 0 @4250'])

  // An answer that comes after a cancellation starts nothing.
  speech.cancelAll()
  add('e', 1)
  await asked.at(-1)!.answer(second)
  speech.cancelAll()
  add('f', 2)
  await asked.at(-1)!.answer(second)
  await begun[4]!.answer(4300)
  assert.equal(move(4400), null)
  await begun[5]!.fail()
  assert.equal(move(4450)?.utteranceId, 'f')
  assert.equal(log.events.at(-1), 'start f 2 @4400')
})

test('準備中・予約済み・再生中を取り消し、遅れた結果を捨てて次の発話を始める', async t => {
  const { speech, asked, log, add, move } = stage(t)
  for (const id of ['playing', 'reserved', 'preparing', 'waiting']) add(id)
  await asked[0]!.answer(second)
  await asked[1]!.answer(second)
  const mouth = { uuid: 1, name: 'mouth', min: -1, max: 2, rest: 0.25 }
  const manual = { manual: { mouth: 0.3 } }
  const speaking = move(500)!
  assert.equal(resolvePart('mouth', manual, onAxis(mouth, speaking.mouth))?.source, 'speech')
  assert.deepEqual(speech.pending.map(({ state }) => state), ['playing', 'reserved', 'preparing', 'preparing'])

  assert.deepEqual(speech.cancelAll(), { kind: 'cancelAll', epoch: 1, atMs: 500 })
  assert.deepEqual(speech.pending, [])
  assert(asked[2]!.signal.aborted)
  assert.equal(speech.update(), null)
  assert.deepEqual(resolvePart('mouth', manual, undefined), { source: 'manual', value: 0.3 })
  for (const id of ['playing', 'reserved', 'preparing']) assert.equal(speech.audio(id), undefined)

  // The next line does not wait for the old synthesis, whose result comes later and is dropped.
  assert.equal(add('next', 1), null)
  assert.equal(asked.at(-1)!.text, 'next')
  await asked[2]!.answer(second)
  assert.deepEqual(speech.pending, [{ utteranceId: 'next', state: 'preparing' }])
  assert.equal(add('late', 0), 'stale')
  move(600)
  await asked.at(-1)!.answer(second)
  assert.equal(move(700)?.utteranceId, 'next')
  move(5000)
  assert.deepEqual(log.events, ['start playing 0 @0', 'cancelAll 1 @500', 'start next 1 @600', 'end next 1 @1600'])
  assert.deepEqual(log.reserved.map(({ utteranceId }) => utteranceId), ['playing', 'reserved', 'next'])
  assert.deepEqual(log.failed, [])
})

test('ほかの部分からの取消を一度だけ受け、先に終わった発話は終了として伝える', async t => {
  const { speech, asked, log, add, pass, move } = stage(t)
  add('a')
  await asked[0]!.answer(second)
  assert.equal(move(990)?.utteranceId, 'a')
  // The utterance ends at 1000, before the cancellation, and no frame came between.
  pass(1012)
  const cancel: SpeechEvent = { kind: 'cancelAll', epoch: 1, atMs: 1010 }
  assert(!speech.accept(cancel, 's0'))
  assert(!speech.accept({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 990 }, 's1'))
  assert(!speech.accept({ ...cancel, epoch: Infinity }, 's1'))
  assert(speech.accept(cancel, 's1'))
  assert(!speech.accept(cancel, 's1'))
  assert.deepEqual(log.events, ['start a 0 @0', 'end a 0 @1000', 'cancelAll 1 @1010'])
})

test('新しい世代の発話が取消より先に届いても、古い発話を止めて受け取る', async t => {
  const { speech, asked, log, add, move } = stage(t)
  add('a')
  await asked[0]!.answer(second)
  move(500)
  assert.equal(add('b', 1), null)
  assert(!speech.accept({ kind: 'cancelAll', epoch: 1, atMs: 490 }, 's1'))
  assert.equal(speech.epoch, 1)
  assert.deepEqual(speech.pending, [{ utteranceId: 'b', state: 'preparing' }])
  assert.deepEqual(log.events, ['start a 0 @0', 'cancelAll 1 @500'])
})

test('受け取れない発話を理由で区別する', async t => {
  const { speech, asked, add, move } = stage(t, { limit: 2 })
  assert.equal(add('a', 0, 'あ', 's0'), 'session')
  assert.equal(add('a', NaN), 'stale')
  assert.equal(add('a', 0, ' \n'), 'empty')
  assert.equal(add('a'), null)
  assert.equal(add('a'), 'duplicate')
  assert.equal(add('b'), null)
  assert.equal(add('c'), 'full')
  await asked[0]!.answer(second)
  move(1000)
  assert.equal(add('a'), 'duplicate')
  assert.equal(add('c'), null)
  assert.equal(speech.epoch, 0)
})

test('再接続した受け手には次の発話だけを渡す', async t => {
  const { speech, asked, log, add, move } = stage(t)
  add('old')
  add('next')
  await asked[0]!.answer(second)
  move(400)
  log.detach()
  const again = listen(speech)
  move(600)
  assert.deepEqual(again.events, [])
  await asked[1]!.answer(second)
  move(1200)
  assert.deepEqual(again.events, ['end old 0 @1000', 'start next 0 @1000'])
  assert.deepEqual(log.events, ['start old 0 @0'])
  // A restarted service has another session, and the lines of the old one are refused.
  const restarted = stage(t, { sessionId: 's2' })
  assert.equal(restarted.add('old'), 'session')
  assert.deepEqual(restarted.speech.pending, [])
})

test('合成の失敗と時間切れはその発話だけを外し、次へ進む', async t => {
  const { asked, log, add, move } = stage(t, { timeoutMs: 20 })
  add('broken')
  add('silent')
  add('stuck')
  add('good')
  await asked[0]!.answer()
  await asked[1]!.answer(tone([500, 0]))
  const { signal } = asked[2]!
  await new Promise(resolve => signal.addEventListener('abort', resolve))
  await settled()
  await asked[3]!.answer(second)
  assert.equal(move(10)?.utteranceId, 'good')
  assert.deepEqual(log.failed.map(({ utteranceId, reason }) => [utteranceId, reason]),
    [['broken', 'failed'], ['silent', 'failed'], ['stuck', 'timeout']])
  assert.deepEqual(log.events, ['start good 0 @0'])
  assert.equal(add('broken'), null)
})

test('受け手が通知の中で取り消しても、全員に同じ順で届く', async t => {
  const { speech, asked, add, log, move } = stage(t)
  log.detach()
  speech.attach({ event: event => { if (event.kind === 'start') speech.cancelAll() } })
  const other = listen(speech)
  add('a')
  await asked[0]!.answer(second)
  assert.equal(move(10), null)
  assert.deepEqual(other.events, ['start a 0 @0', 'cancelAll 1 @0'])
  assert.deepEqual(other.reserved.map(({ utteranceId }) => utteranceId), ['a'])
})

test('版違いと読込失敗を断り、中断や異常終了の後も次を合成する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'soullive-speech-'))
  t.after(() => rm(root, { recursive: true }))
  await mkdir(join(root, 'js'))
  const version = (value: string) => writeFile(join(root, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: value }))
  await version('0.5.0')
  await assert.rejects(chibiVoice(root, root), /0\.6\.0/)
  await version(pinned.runtime)
  await writeFile(join(root, 'js/tts.mjs'), 'export const load = async () => { throw new Error() }')
  await assert.rejects(chibiVoice(root, root))
  await writeFile(join(root, 'js/tts.mjs'), `
    export const load = async () => ({ sampleRate: 24000, frameMs: 10, speak(text, { durations }) {
      if (text === '停止') for (;;);
      if (text === '終了') process.exit(1)
      if (text === '失敗') throw new Error()
      durations({ sentence: text, frames: [1, 1] })
      return { audio: new Float32Array(480).fill(0.5), sampleRate: 24000 }
    } })`)
  const voice = await chibiVoice(root, root)
  t.after(() => voice.close())
  const { signal } = new AbortController()
  const expected = { samples: new Int16Array(480).fill(16384), sampleRate: 24000, pieces: [{ text: 'はい', samples: 480 }] }
  assert.deepEqual(await voice.synthesize('はい', signal), expected)
  await assert.rejects(voice.synthesize('失敗', signal))
  await assert.rejects(voice.synthesize('終了', signal))
  assert.deepEqual(await voice.synthesize('はい', signal), expected)
  const stop = new AbortController()
  const stuck = voice.synthesize('停止', stop.signal)
  setTimeout(() => stop.abort(), 50)
  await assert.rejects(stuck)
  assert.deepEqual(await voice.synthesize('はい', signal), expected)
  await voice.close()
  await assert.rejects(voice.synthesize('はい', signal))
})

/** A speaker that follows the notices alone. Its recording is on the session clock. */
function recorder(speech: Speech, now: () => number) {
  type Take = { utteranceId: string, epoch: number, samples: Int16Array, startAtMs: number, stoppedAtMs?: number }
  const takes: Take[] = []
  const events: (SpeechEvent & { heardAtMs: number })[] = []
  let epoch = speech.epoch
  let playing: Take | undefined
  const stop = () => {
    if (playing) playing.stoppedAtMs = now()
    playing = undefined
  }
  speech.attach({
    event(event) {
      if (!acceptsSpeech(epoch, event)) return
      epoch = event.epoch
      events.push({ ...event, heardAtMs: now() })
      if (event.kind !== 'start') return stop()
      const { utteranceId, atMs } = event
      playing = { utteranceId, epoch, samples: speech.audio(utteranceId)!.samples, startAtMs: atMs }
      takes.push(playing)
    }
  })
  return {
    takes,
    events,
    render(lengthMs: number) {
      const out = new Int16Array(Math.ceil(lengthMs * rate / 1000))
      for (const { samples, startAtMs, stoppedAtMs = lengthMs } of takes) {
        const from = Math.round(startAtMs * rate / 1000)
        out.set(samples.subarray(0, Math.max(0, Math.round(stoppedAtMs * rate / 1000) - from)), from)
      }
      return out
    }
  }
}

const { SOULLIVE_CHIBI_RUNTIME: runtime, SOULLIVE_CHIBI_VOICES: voices, SOULLIVE_SPEECH_EVIDENCE: evidence } = process.env

test('実 chibi-tts の声を実時間で流し、取消後の無音と次の発話を記録する', {
  skip: runtime && voices ? false : 'SOULLIVE_CHIBI_RUNTIME と SOULLIVE_CHIBI_VOICES が必要です',
  timeout: 60000
}, async t => {
  const origin = performance.now()
  const now = () => performance.now() - origin
  const voice = await chibiVoice(runtime!, voices!)
  t.after(() => voice.close())
  const loadedAtMs = now()
  const synthesis: { text: string, tookMs: number, audioMs?: number }[] = []
  const speech = new Speech({
    sessionId: 'local',
    now,
    async synthesize(text, signal) {
      const from = now()
      const entry: typeof synthesis[number] = { text, tookMs: 0 }
      synthesis.push(entry)
      try {
        const clip = await voice.synthesize(text, signal)
        entry.audioMs = clip.samples.length / clip.sampleRate * 1000
        return clip
      } finally {
        entry.tookMs = now() - from
      }
    }
  })
  const frames: { atMs: number, utteranceId?: string, mouth?: number, caption?: string }[] = []
  const timer = setInterval(() => {
    const frame = speech.update()
    frames.push(frame ? { atMs: frame.atMs, utteranceId: frame.utteranceId, mouth: frame.mouth, caption: frame.caption } : { atMs: now() })
  }, 1000 / 60)
  t.after(() => clearInterval(timer))
  const until = async (done: () => boolean) => { while (!done()) await new Promise(resolve => setTimeout(resolve, 5)) }
  const add = (utteranceId: string, epoch: number, text: string) =>
    assert.equal(speech.add({ sessionId: 'local', utteranceId, epoch, text }), null)
  const states = () => Object.fromEntries(speech.pending.map(({ utteranceId, state }) => [utteranceId, state]))

  const main = recorder(speech, now)
  add('u1', 0, '今日の配信を始めます。よろしくお願いします。')
  add('u2', 0, 'えっ、もう時間？ うれしいな！')
  add('u3', 0, 'これから少し長めに話します。途中で止めるので、最後までは聞こえません。')
  add('u4', 0, '予約したこの文は流れません。')
  await until(() => main.takes.some(({ utteranceId, startAtMs }) => utteranceId === 'u3' && now() - startAtMs > 1000))
  add('u5', 0, '準備しているこの文も、長めですが流れません。止めた後に届いたら捨てます。')
  await new Promise(resolve => setTimeout(resolve, 5))
  const before = states()
  assert.deepEqual(before, { u3: 'playing', u4: 'reserved', u5: 'preparing' })
  const cancel = speech.cancelAll()
  assert.equal(speech.update(), null)

  add('u6', 1, '止めました。次の話をしますね。')
  add('u7', 1, 'つなぎ直した受け手には、この文から届きます。')
  await until(() => states().u6 === 'playing')
  const rejoined = recorder(speech, now)
  await until(() => speech.pending.length === 0)
  await new Promise(resolve => setTimeout(resolve, 200))
  clearInterval(timer)

  const lengthMs = now()
  const recording = main.render(lengthMs)
  assert.deepEqual(main.takes.map(({ utteranceId }) => utteranceId), ['u1', 'u2', 'u3', 'u6', 'u7'])
  assert.deepEqual(rejoined.takes.map(({ utteranceId }) => utteranceId), ['u7'])
  const loudness = levels({ samples: recording, sampleRate: rate })
  const starts = main.takes.map(({ utteranceId, startAtMs, stoppedAtMs }) => {
    const voiceAtMs = loudness.findIndex((level, i) => i * hopMs >= startAtMs - hopMs && level >= -50) * hopMs
    const own = frames.filter(frame => frame.utteranceId === utteranceId)
    const mouthAtMs = own.find(({ mouth }) => mouth! > 0.1)!.atMs
    const captionAtMs = own.find(({ caption }) => caption)!.atMs
    return {
      utteranceId, startAtMs, stoppedAtMs, voiceAtMs, mouthAtMs, captionAtMs,
      mouthMinusVoiceMs: mouthAtMs - voiceAtMs, captionMinusVoiceMs: captionAtMs - voiceAtMs,
      captions: [...new Set(own.map(({ caption }) => caption))]
    }
  })
  const cancelAtMs = cancel.atMs
  const nextAtMs = main.takes[3]!.startAtMs
  const stopDelayMs = main.takes[2]!.stoppedAtMs! - cancelAtMs
  const quiet = recording.subarray(Math.round(main.takes[2]!.stoppedAtMs! * rate / 1000), Math.floor(nextAtMs * rate / 1000))
  const result = {
    pinned, input: 'original Japanese lines in this test', loadedAtMs, synthesis, starts,
    cancel: { atMs: cancelAtMs, before, stopDelayMs, nextStartAtMs: nextAtMs, quietMs: quiet.length / rate * 1000, quietPeak: Math.max(...quiet.map(Math.abs)) },
    events: main.events, rejoinedEvents: rejoined.events, frames
  }
  if (evidence) {
    await mkdir(evidence, { recursive: true })
    await writeFile(join(evidence, 'recording.wav'), wav({ samples: recording, sampleRate: rate }))
    await writeFile(join(evidence, 'timeline.json'), JSON.stringify(result, null, 1))
  }
  t.diagnostic(JSON.stringify({ ...result, events: undefined, rejoinedEvents: undefined, frames: undefined }))
  assert.equal(result.cancel.quietPeak, 0)
  assert(stopDelayMs < 5)
  assert(quiet.length > 0)
  assert(!frames.some(({ atMs, utteranceId }) => atMs >= cancelAtMs && ['u3', 'u4', 'u5'].includes(utteranceId!)))
  for (const { mouthMinusVoiceMs, captionMinusVoiceMs } of starts) {
    assert(Math.abs(mouthMinusVoiceMs) < 100 && Math.abs(captionMinusVoiceMs) < 100, JSON.stringify(starts))
  }
  assert.deepEqual(starts[0]!.captions, ['今日の配信を始めます。', 'よろしくお願いします。'])
  assert(frames.some(({ mouth }) => mouth! > 0.8))
})

test('音声合成 worker は [-1, 1] を超える浮動小数サンプルを Int16 折返しせず飽和クランプする（境界試験）', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'soullive-tts-clamp-'))
  t.after(() => rm(runtime, { recursive: true }))
  await mkdir(join(runtime, 'js'))
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime, 'js/tts.mjs'), `
export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak() {
    return {
      audio: Float32Array.of(1.5, -1.5, 1.0001, -1.0001, 2.0, -2.0, Number.NaN, 0.5, -0.5),
      sampleRate: 24000
    }
  }
})`)
  const voice = await chibiVoice(runtime, runtime)
  t.after(() => voice.close())
  const clip = await voice.synthesize('clamp', new AbortController().signal)
  assert(clip)
  assert.deepEqual(
    Array.from(clip.samples),
    [32767, -32768, 32767, -32768, 32767, -32768, 0, 16384, -16383]
  )
})

test('Speech は許可済みの表情・視線・動作を声・口・字幕と同じ時計で Frame に載せ、終了・取消・次発話で残留させない', async t => {
  const { speech, asked, move } = stage(t)
  const raw = { expression: 'smile', gaze: 'left', gesture: 'nod' } as const
  const lineWithPerf = { sessionId: 's1', utteranceId: 'p1', epoch: 0, text: 'うれしい', performance: raw }
  assert.equal(speech.add(lineWithPerf as Parameters<typeof speech.add>[0]), null)
  assert.equal(speech.add({
    sessionId: 's1', utteranceId: 'p2', epoch: 0, text: '普通です',
    performance: { expression: 'evil', gaze: 'sideways', gesture: 'jump' }
  } as unknown as Parameters<typeof speech.add>[0]), null)
  move(50)
  await asked[0]!.answer(second)
  await asked[1]!.answer(second)
  const f1 = move(100) as (ReturnType<typeof speech.update> & { performance?: unknown }) | null
  assert(f1)
  assert.deepEqual(f1.performance, raw)
  const f2 = move(1100) as (ReturnType<typeof speech.update> & { performance?: unknown }) | null
  assert(f2)
  assert.deepEqual(f2.performance, { expression: 'neutral', gaze: 'center', gesture: 'none' })
  speech.cancelAll()
  assert.equal(speech.update(), null)
})

test('toPcm16 の特殊値境界（±Infinity・NaN・-0・空配列）と Speech の開始/終了境界を正しく扱う', async t => {
  const { toPcm16 } = await import('../src/speech/clip.js')
  assert.deepEqual(
    Array.from(toPcm16([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, -0, 0, 1, -1])),
    [32767, -32768, 0, 0, 0, 32767, -32767]
  )
  assert.equal(toPcm16([]).length, 0)

  const { speech, asked, move } = stage(t)
  assert.equal(speech.add({ sessionId: 's1', utteranceId: 'b1', epoch: 0, text: '境界' }), null)
  move(100)
  await asked[0]!.answer(second)
  const atStart = move(100)
  assert(atStart && atStart.positionMs === 0)
  const beforeEnd = move(1099)
  assert(beforeEnd && beforeEnd.positionMs === 999)
  assert.equal(move(1100), null)
})
