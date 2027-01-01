import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { connect } from '../src/live.js'
import { Receiver } from '../src/obs/receiver.js'
import { start } from '../src/server.js'
import { Speech } from '../src/speech/queue.js'
import { header, yaw } from './header.js'
import type { OutputSpeech, Snapshot, SpeechPacket } from '../src/contract.js'

// Intercept ./model/player.js (browser-only module served from web/model/player.js) so dist/src/view.js runs in Node tests.
const hook = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === './model/player.js' && context.parentURL?.includes('/dist/src/view.js')) {
    return { shortCircuit: true, url: 'view-test://player' }
  }
  return nextResolve(specifier, context)
}
export async function load(url, context, nextLoad) {
  if (url === 'view-test://player') {
    return {
      shortCircuit: true,
      format: 'module',
      source: 'export const openPlayer = (...args) => globalThis.__viewTestOpenPlayer(...args)'
    }
  }
  return nextLoad(url, context)
}
`
register('data:text/javascript,' + encodeURIComponent(hook))

function snap(revision: number, modelId?: string, loadRevision = 1, mouth = 0, physics = false): Snapshot {
  return {
    version: 2,
    sessionId: 's1',
    revision,
    atMs: revision * 10,
    sentAtMs: revision * 10,
    scene: { id: 'default', x: 0, y: 0, scale: 1 },
    physics,
    mode: 'ai',
    speech: { epoch: 0, seq: 0 },
    actor: modelId ? {
      model: {
        id: modelId as `sha256:${string}`,
        format: 'inp',
        rig: { mouth: { uuid: 1, name: 'mouth', min: 0, max: 1, rest: 0 } }
      },
      loadRevision,
      manual: {},
      pose: { mouth: { value: mouth, source: 'manual' } }
    } : null
  }
}

async function mountView(tag: string, prime?: { hidden: boolean, remove(): void }) {
  const keys = ['document', 'window', 'fetch', 'EventSource', 'ResizeObserver',
    'requestAnimationFrame', 'cancelAnimationFrame', '__viewTestOpenPlayer']
  const saved = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  const win = new EventTarget()
  type FakeCanvas = {
    dataset: Record<string, string>, style: Record<string, string>, lost: boolean, losses: (() => void)[]
    getContext: () => { isContextLost: () => boolean }, addEventListener: (type: string, listener: (event: { target: unknown }) => void) => void, remove: () => void
  }
  const canvases: FakeCanvas[] = []
  const stage = {
    clientWidth: 400,
    clientHeight: 400,
    children: [] as typeof canvases,
    replaceChildren(...nodes: typeof canvases) { this.children = nodes },
    querySelector(sel: string) { return sel === 'canvas' ? this.children[0] ?? null : null }
  }
  const doc = {
    querySelector(sel: string) { return sel === '#stage' ? stage : null },
    getElementById(id: string) { return id === 'output-prime' ? prime ?? null : null }
  }
  let source!: FakeEventSource
  class FakeEventSource extends EventTarget {
    readyState = 1
    constructor() { super(); source = this }
  }
  let resizeCb: (() => void) | undefined
  class FakeResizeObserver {
    constructor(cb: () => void) { resizeCb = cb }
    observe() {}
  }
  let nextRaf = 1
  const rafs = new Map<number, FrameRequestCallback>()
  const cancelledRafs: number[] = []
  const draws: { modelId: string, width: number, height: number, mouth: number }[] = []
  let openHandler: (bytes: Uint8Array) => Promise<void> = async () => {}
  let drawHandler: (pose: readonly { uuid: number, value: number }[], width: number, canvas: FakeCanvas, nowMs?: number) => void = () => {}

  ;(globalThis as Record<string, unknown>).__viewTestOpenPlayer = async (bytes: Uint8Array) => {
    await openHandler(bytes)
    const modelId = new TextDecoder().decode(bytes)
    const canvas: FakeCanvas = {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      lost: false,
      losses: [],
      getContext: () => ({ isContextLost: () => canvas.lost }),
      addEventListener(type, listener) {
        if (type === 'webglcontextlost') canvas.losses.push(() => listener({ target: canvas }))
      },
      remove() { stage.children = stage.children.filter(c => c !== canvas) }
    }
    canvases.push(canvas)
    return {
      canvas,
      axes: () => [],
      draw() {},
      drawPose(pose: readonly { uuid: number, value: number }[], width: number, height: number, nowMs?: number) {
        drawHandler(pose, width, canvas, nowMs)
        draws.push({ modelId, width, height, mouth: pose[0]?.value ?? 0 })
      },
      dispose() {}
    }
  }

  Object.assign(globalThis, {
    document: doc,
    window: win,
    EventSource: FakeEventSource,
    ResizeObserver: FakeResizeObserver,
    fetch: async (url: string | URL | Request) => {
      const s = String(url)
      if (s.startsWith('/model/')) return new Response(s.slice('/model/'.length), { status: 200 })
      return new Response(null, { status: 204 })
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRaf++
      rafs.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      cancelledRafs.push(id)
      rafs.delete(id)
    }
  })

  try {
    await import(`../src/view.js?case=${tag}`)
  } catch (error) {
    restore()
    throw error
  }
  const emitMessage = (s: Snapshot) => source.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(s) }))
  const emitSpeech = (packet: SpeechPacket) => source.dispatchEvent(new MessageEvent('speech', { data: JSON.stringify(packet) }))
  const runRaf = (id: number) => {
    const cb = rafs.get(id)
    rafs.delete(id)
    cb?.(performance.now())
  }
  const triggerResize = (width: number) => {
    stage.clientWidth = width
    resizeCb?.()
  }
  return {
    win, stage, draws, rafs, cancelledRafs, emitMessage, emitSpeech, runRaf, triggerResize,
    setOpenHandler: (fn: (b: Uint8Array) => Promise<void>) => { openHandler = fn },
    setDrawHandler: (fn: (pose: readonly { uuid: number, value: number }[], width: number, canvas: FakeCanvas, nowMs?: number) => void) => { drawHandler = fn },
    restore
  }
}

test('view.ts は同一モデル読み込み中の姿勢更新やリサイズを落とさない', async t => {
  const env = await mountView('loading-pose')
  t.after(env.restore)
  let injected = false
  env.win.addEventListener('pose', () => {
    if (injected) return
    injected = true
    // Arrives while display() still has loading === true, with the same attempt (sessionId + loadRevision).
    // Even if its scheduled rAF runs before loading flips false (or ResizeObserver invokes display()), it must not be dropped.
    env.emitMessage(snap(2, 'sha256:m1', 1, 0.9))
    for (const id of [...env.rafs.keys()]) env.runRaf(id)
    env.triggerResize(800)
  })
  env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
  await new Promise(resolve => setTimeout(resolve, 70))
  for (const id of [...env.rafs.keys()]) env.runRaf(id)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(env.stage.children[0]?.dataset.revision, '2', 'same-model pose update during loading must not be dropped')
  assert.equal(env.draws.at(-1)?.mouth, 0.9)
  assert.equal(env.draws.at(-1)?.width, 800, 'resize during loading must not be dropped')
})

test('view.ts は消化済みの古い rAF をキャンセルし後続の姿勢更新へ割り込ませない', async t => {
  const env = await mountView('stale-raf')
  t.after(env.restore)
  env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(env.draws.length, 1)

  // Pose rev=2 queues soonTimer (50ms) + rAF #1. Let soonTimer fire while rAF #1 is still pending.
  env.emitMessage(snap(2, 'sha256:m1', 1, 0.5))
  const firstRafId = [...env.rafs.keys()][0]
  assert(firstRafId !== undefined, 'expected rAF for same-model pose update')
  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(env.stage.children[0]?.dataset.revision, '2')
  assert(env.cancelledRafs.includes(firstRafId), 'stale rAF must be cancelled once soonTimer drew rev=2')

  // Pose rev=3 arrives; running stale rAF #1 must NOT trigger rev=3 early.
  env.emitMessage(snap(3, 'sha256:m1', 1, 0.8))
  const drawsBefore = env.draws.length
  env.runRaf(firstRafId)
  assert.equal(env.draws.length, drawsBefore, 'stale rAF must not interrupt rev=3')
  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(env.stage.children[0]?.dataset.revision, '3')
})

test('出力は描画の時間やフレーム間隔によらず、ステージの寸法で口を描く', async t => {
  const env = await mountView('native-raster')
  t.after(env.restore)
  env.stage.clientWidth = 1920
  env.stage.clientHeight = 1080
  let clock = 0, drawMs = 0
  t.mock.method(performance, 'now', () => clock)
  env.setDrawHandler(() => { clock += drawMs })
  const loaded = new Promise(resolve => env.win.addEventListener('pose', resolve, { once: true }))
  env.emitMessage(snap(1, 'sha256:m1'))
  await loaded
  let revision = 1
  // The first group can be a slow display with fast painting. The next can meet a 30 fps budget.
  // The last two groups represent a transient stall and sustained slow painting.
  for (const [duration, gap, frames] of [[2, 50, 20], [25, 33, 20], [260, 50, 3], [260, 50, 20]] as const) {
    drawMs = duration
    for (let i = 0; i < frames; i++) {
      clock += Math.max(0, gap - drawMs)
      revision += 3
      env.emitMessage(snap(revision, 'sha256:m1', 1, i % 2))
      for (const id of [...env.rafs.keys()]) env.runRaf(id)
    }
  }
  assert.equal(env.draws.length, 64)
  assert(env.draws.every(draw => draw.width === 1920 && draw.height === 1080))
  assert.equal(env.draws.at(-1)?.mouth, 1)
  assert.equal(env.stage.children[0]?.style.width, '100%')
  assert.equal(env.stage.children[0]?.style.left, '0%')
})

test('発話開始は次の描画枠で口を動かし、通常終了は字幕を先に届ける', async t => {
  const env = await mountView('speech-draw-order')
  t.after(env.restore)
  const nextPose = () => new Promise(resolve => env.win.addEventListener('pose', resolve, { once: true }))
  const loaded = nextPose()
  env.emitMessage(snap(1, 'sha256:m1'))
  await loaded
  const order: string[] = []
  env.setDrawHandler(pose => { order.push(`口 ${pose[0]?.value}`) })
  env.win.addEventListener('speech', event => {
    const speech = (event as CustomEvent<SpeechPacket>).detail
    order.push(speech.kind === 'start' ? '字幕を表示' : '字幕を消去')
  })
  const frame = () => { for (const id of [...env.rafs.keys()]) env.runRaf(id) }
  const time = { sessionId: 's1', epoch: 0, atMs: 10 }
  env.emitSpeech({ ...time, kind: 'start', seq: 1, utteranceId: 'u1', caption: 'こんにちは' })
  env.emitMessage(snap(2, 'sha256:m1', 1, 1))
  assert.deepEqual(order, ['字幕を表示'])
  frame()
  assert.deepEqual(order, ['字幕を表示', '口 1'])

  order.length = 0
  const painted = nextPose()
  env.emitSpeech({ ...time, kind: 'end', seq: 2, utteranceId: 'u1' })
  env.emitMessage(snap(3, 'sha256:m1', 1, 0))
  assert.deepEqual(order, ['字幕を消去'])
  frame()
  assert.deepEqual(order, ['字幕を消去'])
  await painted
  assert.deepEqual(order, ['字幕を消去', '口 0'])
})

test('view.ts は同一モデル姿勢更新の 50 ms 待機中でもモデル切替と解除を待たせず即時描画する', async t => {
  const env = await mountView('fast-switch-clear')
  t.after(env.restore)
  env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(env.stage.children[0]?.dataset.model, 'sha256:m1')

  // Trigger 50ms same-model pose wait, then immediately switch to m2 (without firing rAF).
  env.emitMessage(snap(2, 'sha256:m1', 1, 0.4))
  env.emitMessage(snap(3, 'sha256:m2', 2, 0.0))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(env.stage.children[0]?.dataset.model, 'sha256:m2', 'model switch must not be delayed by 50ms pose timer')

  // Trigger 50ms same-model pose wait on m2, then immediately clear model (actor: null).
  env.emitMessage(snap(4, 'sha256:m2', 2, 0.6))
  env.emitMessage(snap(5, undefined, 3, 0.0))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(env.stage.children.length, 0, 'model clear must not be delayed by 50ms pose timer')
})

test('view.ts は表示中モデルの drawPose が恒久例外でも同一状態を無限再予約せず、新しい更新で復帰する', async t => {
  t.mock.method(console, 'error', () => {})
  const env = await mountView('persistent-draw-error')
  t.after(env.restore)
  env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(env.stage.children[0]?.dataset.revision, '1')

  // Persistent drawPose exception on rev=2 (context not lost): must try exactly once while no new update arrives.
  let failDraws = true
  let failAttempts = 0
  env.setDrawHandler(() => {
    if (!failDraws) return
    failAttempts++
    throw Error('persistent drawPose failure')
  })
  env.emitMessage(snap(2, 'sha256:m1', 1, 0.5))
  await new Promise(resolve => setTimeout(resolve, 180))
  assert.equal(failAttempts, 1, `drawPose exception must not re-schedule the same snapshot infinitely (attempts=${failAttempts})`)
  assert.equal(env.rafs.size, 0, 'no pending rAF should remain after failed draw with no new input')

  // Recover cleanly once a new snapshot arrives.
  failDraws = false
  env.emitMessage(snap(3, 'sha256:m1', 1, 0.9))
  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(env.stage.children[0]?.dataset.revision, '3')
  assert.equal(env.draws.at(-1)?.mouth, 0.9)
})

/** As a player reports a context that was lost while it drew: the error itself says nothing about it. */
const interrupted = () => Error('描画が中断しました。再読み込みしてください。')
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('view.ts は新しい描画だけが最初の実寸の描画で中断しても描き直す', async t => {
  t.mock.method(console, 'error', () => {})
  const env = await mountView('first-draw-lost')
  t.after(env.restore)
  let opens = 0
  env.setOpenHandler(async () => { opens++ })
  env.setDrawHandler((_pose, _width, canvas) => {
    if (opens !== 1) return
    canvas.lost = true
    throw interrupted()
  })
  env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
  await sleep(80)
  assert.equal(opens, 2, 'the model is opened again')
  assert.equal(env.stage.children[0]?.dataset.revision, '1')
})

for (const [tag, told] of [['both-lost-told-first', 'before the new one fails'], ['both-lost-told-later', 'after the new one fails']] as const) {
  test(`view.ts は新旧の描画が一緒に中断したら1回として描き直す（前の中断が伝わるのは${told === 'before the new one fails' ? '先' : '後'}）`, async t => {
    t.mock.method(console, 'error', () => {})
    const env = await mountView(tag)
    t.after(env.restore)
    let opens = 0
    let old: ReturnType<typeof env.stage.querySelector>
    env.setOpenHandler(async () => {
      if (++opens !== 2) return
      await sleep(5)
      old = env.stage.children[0]!
      old.lost = true
      if (told === 'before the new one fails') old.losses.forEach(tell => tell())
      await sleep(5)
    })
    env.setDrawHandler((_pose, _width, canvas) => {
      if (opens !== 2 || canvas === old) return
      canvas.lost = true
      if (told === 'after the new one fails') queueMicrotask(() => old!.losses.forEach(tell => tell()))
      throw interrupted()
    })
    env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
    await sleep(20)
    env.emitMessage(snap(2, 'sha256:m2', 2, 0.1))
    await sleep(150)
    assert.equal(opens, 3, 'one try, at once')
    assert.equal(env.stage.children[0]?.dataset.model, 'sha256:m2')
    // The next interruption of this load is its second: it waits one second, not four.
    const shown = env.stage.children[0]!
    env.setDrawHandler(() => {})
    shown.lost = true
    shown.losses.forEach(tell => tell())
    await sleep(1300)
    assert.equal(opens, 4)
  })
}

test('view.ts は中断した表示が残っていても、自分で開けないモデルを読み直さない', async t => {
  t.mock.method(console, 'error', () => {})
  const env = await mountView('broken-after-loss')
  t.after(env.restore)
  let opens = 0
  env.setOpenHandler(async () => {
    if (++opens > 1) throw Error('このモデルは開けません。')
  })
  env.emitMessage(snap(1, 'sha256:m1', 1, 0.1))
  await sleep(20)
  const old = env.stage.children[0]!
  old.lost = true
  old.losses.forEach(tell => tell())
  // Before the next try begins, the operator chooses another model, which fails by itself.
  env.emitMessage(snap(2, 'sha256:m2', 2, 0.1))
  await sleep(80)
  assert.equal(opens, 2)
})

test('出力は受理した発話だけで口を動かし、モデル読込中に捨てた発話は手動0に戻る', async t => {
  const env = await mountView('output-speech')
  t.after(env.restore)
  const utterance = { sessionId: 's1', epoch: 1, utteranceId: 'a' }
  const state = snap(1, 'sha256:m1')
  const actor = state.actor!
  actor.pose.mouth = { source: 'speech', value: 0.8 }
  actor.speechMouth = { ...utterance, fallback: { source: 'manual', value: 0 } }
  const wait = () => new Promise(resolve => setTimeout(resolve, 20))
  const draw = async () => {
    for (const id of [...env.rafs.keys()]) env.runRaf(id)
    await wait()
    return env.draws.at(-1)?.mouth
  }
  const accept = (detail?: typeof utterance) => env.win.dispatchEvent(new CustomEvent('output-speech', { detail }))
  env.emitMessage(state)
  assert.equal(await draw(), 0)
  accept({ ...utterance, sessionId: 'old' })
  assert.equal(await draw(), 0)
  accept({ ...utterance, utteranceId: 'previous' })
  assert.equal(await draw(), 0)
  accept(utterance)
  assert.equal(await draw(), 0.8)

  let release!: () => void
  const turn = new Promise<void>(resolve => { release = resolve })
  env.setOpenHandler(() => turn)
  env.emitMessage(snap(2, 'sha256:m2', 2))
  await wait()
  accept()
  assert.equal(await draw(), 0)
  assert.equal(env.stage.children[0]?.dataset.model, 'sha256:m1')
  release()
  await wait()
  assert.equal(env.stage.children[0]?.dataset.model, 'sha256:m2')

  actor.speechMouth.fallback = { source: 'tracking', value: 0.3 }
  env.emitMessage({ ...state, revision: 3 })
  await wait()
  env.emitMessage({ ...state, revision: 4 })
  assert.equal(await draw(), 0.3, 'an old speech pose cannot restore the discarded mouth')
})

test('出力の初回モデルは取得できても初回描画の待機が終わるまで初期化しない', async t => {
  let removed = false
  const prime = { hidden: true, remove: () => { removed = true } }
  const env = await mountView('first-paint', prime)
  t.after(env.restore)
  let opened = false
  let ready!: () => void
  const opening = new Promise<void>(resolve => { ready = resolve })
  env.setOpenHandler(async () => {
    opened = true
    ready()
  })
  env.emitMessage(snap(1, 'sha256:m1'))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(prime.hidden, false)
  assert.equal(opened, false, 'model bytes are ready but animation frames have not run')
  for (let i = 0; i < 4; i++) {
    const [frame] = env.rafs.keys()
    assert(frame !== undefined)
    env.runRaf(frame)
  }
  assert.equal(opened, false, 'the final paint still needs a task before WebGL starts')
  await opening
  assert.equal(removed, true)
})

test('出力は受理した演技と自然な復帰だけを表示し、取消後の最初の描画で古い姿勢を戻す', async t => {
  const env = await mountView('acting-cancel')
  t.after(env.restore)
  const state = snap(1, 'sha256:m1')
  const identity = { sessionId: state.sessionId, epoch: 0, utteranceId: 'u1' }
  const actor = state.actor!
  actor.model.rig.yaw = { uuid: 2, name: 'yaw', min: -1, max: 1, rest: 0 }
  actor.pose = { mouth: { source: 'speech', value: 0.8 }, yaw: { source: 'ai', value: 0.6 } }
  actor.speechMouth = { ...identity, fallback: { source: 'manual', value: 0 } }
  actor.speechActing = { ...identity, fallback: { yaw: { source: 'idle', value: 0.1 } } }
  const poses: number[][] = []
  env.setDrawHandler(pose => { poses.push(pose.map(axis => axis.value)) })
  const accept = (detail?: typeof identity & { ending?: true }) =>
    env.win.dispatchEvent(new CustomEvent('output-speech', { detail }))
  const draw = () => { for (const id of [...env.rafs.keys()]) env.runRaf(id) }
  const loaded = new Promise(resolve => env.win.addEventListener('pose', resolve, { once: true }))
  env.emitMessage(state)
  await loaded
  assert.deepEqual(poses.at(-1), [0, 0.1], 'a page that joined late must not take any old speech axis')
  accept(identity)
  draw()
  assert.deepEqual(poses.at(-1), [0.8, 0.6])
  accept({ ...identity, ending: true })
  draw()
  assert.deepEqual(poses.at(-1), [0, 0.6], 'natural release stays visible only to the accepting output')
  accept()
  draw()
  assert.deepEqual(poses.at(-1), [0, 0.1], 'the discarded output uses the fallback while the server still describes the release')
  accept(identity)
  draw()
  const order: string[] = []
  env.setDrawHandler(pose => {
    order.push('draw')
    poses.push(pose.map(axis => axis.value))
  })
  env.win.addEventListener('speech', () => {
    order.push('caption cleared')
    accept()
  }, { once: true })
  const firstDraw = new Promise(resolve => env.win.addEventListener('pose', resolve, { once: true }))
  env.emitSpeech({ sessionId: state.sessionId, epoch: 1, seq: 2, kind: 'cancelAll', atMs: 20 })
  assert.deepEqual(order, ['caption cleared'])
  env.emitMessage({ ...state, revision: 2 })
  draw()
  assert.deepEqual(order, ['caption cleared'], 'even the first animation frame is left for the caption')
  await firstDraw
  assert.deepEqual(order, ['caption cleared', 'draw'])
  assert.deepEqual(poses.at(-1), [0, 0.1], 'the first pose draw cannot restore the cancelled axes from an old snapshot')
})

test('連続発話の合成・個別の演技・復元を出力の受理に応じて描画する', async t => {
  const env = await mountView('acting-carry')
  t.after(env.restore)
  const state = snap(1, 'sha256:m1')
  const a = { sessionId: state.sessionId, epoch: 0, utteranceId: 'a' }
  const b = { ...a, utteranceId: 'b' }
  const actor = state.actor!
  actor.model.rig.yaw = { uuid: 2, name: 'yaw', min: -1, max: 1, rest: 0 }
  actor.pose = { yaw: { source: 'ai', value: 0.7 } }
  actor.speechActing = {
    ...b,
    fallback: { yaw: { source: 'idle', value: 0.1 } },
    carry: {
      ...a,
      own: { yaw: { source: 'ai', value: 0.4 } },
      prior: { yaw: { source: 'ai', value: 0.3 } }
    }
  }
  let drawn: readonly { value: number }[] | undefined
  env.setDrawHandler(pose => { drawn = pose })
  const rendered = () => new Promise(resolve => env.win.addEventListener('pose', resolve, { once: true }))
  const loaded = rendered()
  env.emitMessage(state)
  await loaded

  const cases = [
    ['AとBを受理', { ...b, previous: a }, 0.7],
    ['Bだけを受理', b, 0.4],
    ['Aの通常終了のみ受理', { ...a, ending: true }, 0.3],
    ['両方破棄', undefined, 0.1]
  ] as const
  for (const [label, accepted, expected] of cases) {
    const painted = rendered()
    env.win.dispatchEvent(new CustomEvent('output-speech', { detail: accepted }))
    for (const id of [...env.rafs.keys()]) env.runRaf(id)
    await painted
    assert.deepEqual(drawn, [{ uuid: 2, value: expected }], label)
  }
})

test('実発話キューの境界で破棄したAの演技を次の発話へ引き継がない', async () => {
  for (const gaze of ['center', 'left'] as const) {
    const withA = await boundary(gaze, true)
    const withoutA = await boundary(gaze, false)
    assert.deepEqual(withA.dropped, withoutA.dropped, `B単独・Cとの描画比較 (${gaze})`)
    const [first, next, third] = withA.kept
    const [bOnly, bNext, cOnly] = withoutA.kept
    assert(first - bOnly > next - bNext && next - bNext > 0, `Aを完了した側は補間を維持 (${gaze})`)
    assert.equal(third, cOnly, 'Aの残分はB経由でCへ移らない')
  }
})

async function boundary(gaze: 'center' | 'left', withA: boolean) {
  const live = await start(0, 0)
  try {
    const bytes = header(2, 16, [yaw])
    const { origin, hash } = new URL(live.control)
    const headers = { Origin: origin, 'X-Control-Key': hash.slice(1) }
    const post = (path: string, body: BodyInit) => fetch(origin + path, { method: 'POST', headers, body })
    assert.equal((await post('/model/inx', bytes)).status, 202)
    const modelId = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
    assert.equal((await post('/model/commit', JSON.stringify({ modelId }))).status, 204)
    live.setMode('ai')
    let now = 0
    live.now = () => now
    const queue = new Speech({
      sessionId: live.sessionId, now: live.now,
      synthesize: async () => ({ samples: new Int16Array(1600).fill(1000), sampleRate: 16000 }),
      begin: async (id, at) => !withA && id.utteranceId === 'B' ? 100 : at
    })
    const makeReceiver = () => {
      let accepted: OutputSpeech | undefined
      const receiver = new Receiver({
        voice: { decode: async () => null, play: () => undefined, quiet() {} },
        now: live.now, load: async () => new ArrayBuffer(0), caption() {},
        began: async () => false, speechPose: value => { accepted = value }
      })
      receiver.sync({ ...live.snapshot(), sentAtMs: now })
      return { receiver, accepted: () => accepted }
    }
    const kept = makeReceiver()
    const dropped = makeReceiver()
    const detach = queue.attach({ event(event) {
      const packet = live.publishSpeech(live.sessionId, event)
      assert(packet)
      kept.receiver.receive(packet)
      dropped.receiver.receive(packet)
    } })
    const originalUpdate = Speech.prototype.update
    const originalInterval = globalThis.setInterval
    let tick!: () => void
    // Inject the fixed PCM queue into the production tick without starting an audio device.
    Speech.prototype.update = function () { return originalUpdate.call(queue) }
    try {
      const joined = (() => {
        globalThis.setInterval = ((callback: () => void) => { tick = callback }) as unknown as typeof setInterval
        try { return connect(live, { runtime: '.', models: '.' }) }
        finally { globalThis.setInterval = originalInterval }
      })()
      try {
        const env = await mountView(`live-boundary-${gaze}-${withA}`)
        try {
          let angle: number | undefined
          env.setDrawHandler(pose => { angle = pose.find(axis => axis.uuid === 7)?.value ?? 0 })
          const draw = async (output: typeof kept) => {
            angle = undefined
            const rendered = once(env.win, 'pose', { signal: AbortSignal.timeout(2000) })
            env.win.dispatchEvent(new CustomEvent('output-speech', { detail: output.accepted() }))
            env.emitMessage(live.snapshot())
            for (const id of [...env.rafs.keys()]) env.runRaf(id)
            await rendered
            assert.notEqual(angle, undefined, 'poseの通知だけでなくdrawPoseを呼ぶ')
            return angle!
          }
          const add = (id: string) => assert.equal(queue.add({
            sessionId: live.sessionId, epoch: 0, utteranceId: id, text: id,
            performance: { expression: 'neutral', gesture: 'none', gaze: id === 'A' ? 'right' : gaze }
          }), null)
          const ready = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate) }
          if (withA) add('A')
          add('B')
          await ready()
          tick()
          now = 80
          tick()
          assert.equal(kept.accepted()?.utteranceId, withA ? 'A' : undefined)
          dropped.receiver.show(false)
          dropped.receiver.show(true)
          assert.equal(dropped.accepted(), undefined)
          const sample = async (at: number, id: string) => {
            now = at
            tick()
            assert.equal(kept.accepted()?.utteranceId, id)
            assert.equal(dropped.accepted()?.utteranceId, id)
            return [await draw(kept), await draw(dropped)] as const
          }
          const first = await sample(100, 'B')
          const next = await sample(117, 'B')
          add('C')
          await ready()
          const third = await sample(200, 'C')
          return { kept: [first[0], next[0], third[0]] as const, dropped: [first[1], next[1], third[1]] }
        } finally {
          env.restore()
        }
      } finally {
        joined.close()
      }
    } finally {
      Speech.prototype.update = originalUpdate
      detach()
      kept.receiver.show(false)
      dropped.receiver.show(false)
      queue.cancelAll()
    }
  } finally {
    live.close()
  }
}

test('物理の有効時だけ連続描画に時刻を渡し、OFFで固定値に戻って再開する', async t => {
  const env = await mountView('physics-toggle')
  t.after(env.restore)
  const records: { value: number | undefined, at?: number }[] = []
  env.setDrawHandler((pose, _width, _canvas, at) => records.push({ value: pose[0]?.value, at }))
  const draw = async (rev: number, physics: boolean) => {
    const painted = once(env.win, 'pose', { signal: AbortSignal.timeout(2000) })
    env.emitMessage(snap(rev, 'sha256:m1', 1, 0, physics))
    for (const id of [...env.rafs.keys()]) env.runRaf(id)
    await painted
  }
  await draw(1, false)
  assert.deepEqual(records.at(-1), { value: 0, at: undefined })
  await draw(2, true)
  assert(Number.isFinite(records.at(-1)?.at))
  const first = records.length
  for (const id of [...env.rafs.keys()]) env.runRaf(id)
  assert(records.length > first)
  assert(Number.isFinite(records.at(-1)?.at))
  const last = records.at(-1)!.at!
  await draw(3, false)
  assert.deepEqual(records.at(-1), { value: 0, at: undefined })
  const stopped = records.length
  for (const id of [...env.rafs.keys()]) env.runRaf(id)
  assert.equal(records.length, stopped)
  await draw(4, true)
  assert(records.at(-1)!.at! >= last)
  await draw(5, false)
})
