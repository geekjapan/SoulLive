import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import type { Snapshot } from '../src/contract.js'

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
      pose: { mouth: { value: mouth, source: 'speech' } }
    } : null
  }
}

async function mountView(tag: string) {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    fetch: globalThis.fetch,
    EventSource: globalThis.EventSource,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame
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
    querySelector(sel: string) { return sel === '#stage' ? stage : null }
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
  const draws: { modelId: string, width: number, mouth: number }[] = []
  let openHandler: (bytes: Uint8Array) => Promise<void> = async () => {}
  let drawHandler: (pose: readonly { value: number }[], width: number, canvas: FakeCanvas) => void = () => {}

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
      drawPose(pose: readonly { value: number }[], width: number) {
        drawHandler(pose, width, canvas)
        draws.push({ modelId, width, mouth: pose[0]?.value ?? 0 })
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

  await import(`../src/view.js?case=${tag}`)
  const emitMessage = (s: Snapshot) => source.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(s) }))
  const runRaf = (id: number) => {
    const cb = rafs.get(id)
    rafs.delete(id)
    cb?.(performance.now())
  }
  const triggerResize = (width: number) => {
    stage.clientWidth = width
    resizeCb?.()
  }
  const restore = () => {
    delete (globalThis as Record<string, unknown>).__viewTestOpenPlayer
    Object.assign(globalThis, saved)
  }
  return {
    win, stage, draws, rafs, cancelledRafs, emitMessage, runRaf, triggerResize,
    setOpenHandler: (fn: (b: Uint8Array) => Promise<void>) => { openHandler = fn },
    setDrawHandler: (fn: (pose: readonly { value: number }[], width: number, canvas: FakeCanvas) => void) => { drawHandler = fn },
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
