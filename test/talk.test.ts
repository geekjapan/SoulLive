import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { connect } from '../src/live.js'
import { start } from '../src/server.js'
import { mountTalk } from '../src/talk.js'

const controlHook = `
export async function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.includes('/dist/src/control.js')) {
    if (specifier === './view.js') return { shortCircuit: true, url: 'talk-test://view' }
    if (specifier === './model/player.js') return { shortCircuit: true, url: 'talk-test://player' }
    // Only the device test drives the camera itself.
    if (specifier === './camera.js' && context.parentURL.includes('unit=devices')) return { shortCircuit: true, url: 'talk-test://camera' }
  }
  return nextResolve(specifier, context)
}
export async function load(url, context, nextLoad) {
  if (url === 'talk-test://view') {
    return {
      shortCircuit: true,
      format: 'module',
      source: 'export const events = { send(payload) { return globalThis.__controlTestSend?.(payload) ?? false } }'
    }
  }
  if (url === 'talk-test://player') {
    return {
      shortCircuit: true,
      format: 'module',
      source: 'export const openPlayer = async () => ({ dispose() {} })'
    }
  }
  if (url === 'talk-test://camera') {
    return {
      shortCircuit: true,
      format: 'module',
      source: 'export const mountCamera = () => ({ camera: () => globalThis.__controlTestCamera(), applyTuning() {}, syncTuning: async () => {} })'
    }
  }
  return nextLoad(url, context)
}
`
register('data:text/javascript,' + encodeURIComponent(controlHook))

function fakeElement(tag = 'div') {
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const children: unknown[] = []
  const el: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    textContent: '',
    value: '',
    valueAsNumber: 0,
    htmlFor: { add() {} },
    disabled: false,
    hidden: false,
    min: '',
    max: '',
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    options: [] as unknown[],
    files: null,
    children,
    get childElementCount() { return children.length },
    get firstElementChild() { return children[0] },
    append(...items: unknown[]) { children.push(...items) },
    replaceChildren(...items: unknown[]) { children.length = 0; children.push(...items) },
    remove() {},
    setAttribute(name: string, value: string) { if (name === 'class') this.className = value },
    addEventListener(name: string, fn: (event: unknown) => void) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
    },
    dispatch(name: string, event: unknown = {}) {
      for (const fn of listeners.get(name) ?? []) fn(event)
    },
    querySelectorAll() { return [] },
    querySelector() { return fakeElement() },
    attachShadow() { return fakeElement('shadow') }
  }
  return el
}

function makeTalkHost() {
  const bySelector = new Map<string, ReturnType<typeof fakeElement>>([
    ['#line', fakeElement('input')],
    ['#record', fakeElement('button')],
    ['#discard', fakeElement('button')],
    ['#talk-status', fakeElement('div')],
    ['#talk-log', fakeElement('ul')],
    ['form', fakeElement('form')],
    ['#say', fakeElement('button')]
  ])
  const host = {
    querySelector: (selector: string) => bySelector.get(selector)!
  } as unknown as HTMLElement
  return { host, bySelector }
}

test('talk.ts は初回音声フレーム前のマイク切断・中断でハングせず資源解放して再試行できる', async t => {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    document: globalThis.document,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode
  }
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
  })
  globalThis.document = { createElement: (tag: string) => fakeElement(tag) } as unknown as Document

  class FakeTrack extends EventTarget {
    readyState: 'live' | 'ended' = 'live'
    stopped = false
    onended: (() => void) | null = null
    stop() { this.stopped = true; this.readyState = 'ended' }
    endFromOs() {
      this.readyState = 'ended'
      this.dispatchEvent(new Event('ended'))
      this.onended?.()
    }
  }
  let currentTrack!: FakeTrack
  let currentNode!: { port: { onmessage: ((e: { data: Float32Array }) => void) | null } }
  let contexts: FakeAudioContext[] = []
  let nextState: 'running' | 'suspended' = 'running'

  class FakeAudioContext extends EventTarget {
    state: 'running' | 'suspended' | 'closed' = nextState
    sampleRate = 16000
    closed = false
    audioWorklet = { addModule: async () => {} }
    constructor() { super(); contexts.push(this) }
    createMediaStreamSource() { return { connect() {} } }
    async resume() {}
    async close() { this.closed = true; this.state = 'closed' }
  }
  class FakeWorkletNode {
    port = { onmessage: null as ((e: { data: Float32Array }) => void) | null }
    constructor() { currentNode = this }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          currentTrack = new FakeTrack()
          return {
            getTracks: () => [currentTrack],
            getAudioTracks: () => [currentTrack]
          }
        }
      }
    }
  })
  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode
  })

  // Case 1: track ends BEFORE first AudioWorklet message arrives -> must reject promptly, clean up, allow retry.
  await t.test('初回フレーム前にトラック切断してもハングせず再試行で復帰', async () => {
    contexts = []
    nextState = 'running'
    const { host, bySelector } = makeTalkHost()
    let endedCount = 0
    const talk = mountTalk(host, async () => new Response('{}'), () => { endedCount++ })

    const attempt1 = talk.microphone()
    await new Promise(resolve => setTimeout(resolve, 10))
    const firstTrack = currentTrack
    const firstCtx = contexts[0]!
    firstTrack.endFromOs()
    await assert.rejects(
      Promise.race([
        attempt1,
        new Promise((_, reject) => setTimeout(() => reject(Error('HUNG_BEFORE_FIRST_FRAME')), 500))
      ]),
      err => (err as Error).message !== 'HUNG_BEFORE_FIRST_FRAME'
    )
    assert.equal(firstTrack.stopped, true, 'stream track must be stopped on failure')
    assert.equal(firstCtx.closed, true, 'AudioContext must be closed on failure')
    assert.equal(endedCount, 0)

    // Retry succeeds once a frame arrives.
    const attempt2 = talk.microphone()
    await new Promise(resolve => setTimeout(resolve, 10))
    currentNode.port.onmessage?.({ data: new Float32Array(128) })
    await attempt2
    assert.equal(bySelector.get('#record')!.disabled, false)
  })

  // Case 2: AudioContext stays suspended with no frames -> must time out, release resources, and allow retry.
  await t.test('suspended のまま無音フレーム未着でもタイムアウト解放し再試行できる', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    contexts = []
    nextState = 'suspended'
    const { host, bySelector } = makeTalkHost()
    const talk = mountTalk(host, async () => new Response('{}'), () => {})

    const attempt1 = talk.microphone()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    const firstTrack = currentTrack
    const firstCtx = contexts[0]!
    t.mock.timers.tick(6000)
    await assert.rejects(attempt1)
    assert.equal(firstTrack.stopped, true)
    assert.equal(firstCtx.closed, true)

    nextState = 'running'
    const attempt2 = talk.microphone()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    currentNode.port.onmessage?.({ data: new Float32Array(128) })
    await attempt2
    assert.equal(bySelector.get('#record')!.disabled, false)
  })
})

test('control.ts は初回 /page 採番完了前に停止を押しても後続発話を誤って stale 棄却しない', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'soullive-ctrl-page-'))
  await mkdir(join(runtime, 'js'))
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime, 'js/llm.mjs'), 'export const load = async () => ({ reply: () => "ok" })')
  await writeFile(join(runtime, 'js/asr.mjs'), 'export const load = async () => ({ recognize: () => "{}" })')
  await writeFile(join(runtime, 'js/tts.mjs'), `
export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak() { return { audio: Float32Array.from({ length: 2400 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 } }
})`)
  const live = await start(0, 0)
  const joined = connect(live, { runtime, models: runtime })
  t.after(async () => {
    joined.close()
    live.close()
    await rm(runtime, { recursive: true })
  })

  const { origin, hash } = new URL(live.control)
  const realFetch = globalThis.fetch
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    EventSource: globalThis.EventSource
  }
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
    delete (globalThis as Record<string, unknown>).__controlTestSend
  })

  const win = new EventTarget()
  const buttons: ReturnType<typeof fakeElement>[] = []
  const talkHost = makeTalkHost()
  const operatorRoot = fakeElement('div')
  const outputAlert = fakeElement('div')
  outputAlert.querySelector = () => fakeElement('button')
  const elements = new Map<string, ReturnType<typeof fakeElement>>([
    ['#file', fakeElement('input')],
    ['#mouth', fakeElement('input')],
    ['#manual-mouth', fakeElement('fieldset')],
    ['#notice', fakeElement('p')],
    ['output', fakeElement('output')],
    ['#output-alert', outputAlert],
    ['#voice-output', fakeElement('select')],
    ['#show-number', fakeElement('button')],
    ['#voice-status', fakeElement('p')],
    ['#info', fakeElement('p')],
    ['#face', fakeElement('section')],
    ['#talk', talkHost.host as unknown as ReturnType<typeof fakeElement>],
    ['#operator', operatorRoot],
    ['#stop-now', fakeElement('button')]
  ])
  const doc = {
    querySelector: (selector: string) => elements.get(selector) ?? fakeElement(),
    createElement: (tag: string) => {
      const el = fakeElement(tag)
      if (tag === 'button') buttons.push(el)
      return el
    }
  }
  let releaseFirstPage!: () => void
  const firstPageGate = new Promise<void>(r => { releaseFirstPage = r })
  let pageCalls = 0
  const sayResults: { voice?: string }[] = []
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const raw = String(input)
    const url = raw.startsWith('/') ? origin + raw : raw
    const reqInit: RequestInit = init?.method === 'POST'
      ? { ...init, headers: { Origin: origin, ...(init.headers as Record<string, string> | undefined) } }
      : { ...init }
    if (raw === '/page' && ++pageCalls === 1) {
      const res = await realFetch(url, reqInit)
      // Delay returning the pre-stop /page response until AFTER stop has executed on the server.
      await firstPageGate
      return res
    }
    const res = await realFetch(url, reqInit)
    if (raw === '/say') {
      const clone = res.clone()
      sayResults.push(await clone.json())
    }
    return res
  }

  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => {} } } })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    location: { hash, origin, reload() {} },
    fetch: fakeFetch,
    localStorage: { getItem: () => null, setItem() {} },
    EventSource: { CLOSED: 2 },
    __controlTestSend: () => false
  })

  const controlSpec = '../src/control.js?unit=prepage-stop'
  await import(controlSpec)
  // Wait for initial /page request to have reached the server (epoch=0) and pause at firstPageGate.
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(pageCalls, 1)

  // Press stop BEFORE the initial /page response returns to control.ts.
  const stopBtn = buttons.find(b => b.className === 'stop')!
  assert(stopBtn, 'stop button should be mounted')
  ;(stopBtn.dispatch as (name: string) => void)('click')
  // Wait for /stop to reach server and bump epoch to 1.
  for (const end = Date.now() + 2000; live.snapshot().speech.epoch < 1 && Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(live.snapshot().speech.epoch, 1)

  // Now release the stale pre-stop /page response (epoch=0), WITHOUT delivering any WS cancelAll event.
  releaseFirstPage()
  await new Promise(resolve => setTimeout(resolve, 40))

  // Operator now speaks via /say: must succeed (voice === 'ready'), NOT be falsely dropped as 'stale'!
  talkHost.bySelector.get('#line')!.value = '停止後の発話'
  ;(talkHost.bySelector.get('#say')!.onclick as () => void)()
  for (const end = Date.now() + 2000; sayResults.length === 0 && Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(sayResults.length, 1)
  assert.equal(sayResults[0]!.voice, 'ready', `post-stop /say must not be falsely rejected as stale: ${JSON.stringify(sayResults[0])}`)
})

test('talk.ts は AudioContext 生成・addModule・close 失敗時にトラックを解放し未処理例外を出さず再試行できる', async t => {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    document: globalThis.document,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode
  }
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => {
    process.off('unhandledRejection', onUnhandled)
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
  })
  globalThis.document = { createElement: (tag: string) => fakeElement(tag) } as unknown as Document

  class FakeTrack extends EventTarget {
    readyState: 'live' | 'ended' = 'live'
    stopped = false
    onended: (() => void) | null = null
    stop() { this.stopped = true; this.readyState = 'ended' }
    endFromOs() {
      this.readyState = 'ended'
      this.dispatchEvent(new Event('ended'))
      this.onended?.()
    }
  }
  let currentTrack!: FakeTrack
  let currentNode!: { port: { onmessage: ((e: { data: Float32Array }) => void) | null } }
  let ctorError: Error | null = null
  let addModuleError: Error | null = null
  let closeBehavior: 'ok' | 'reject' | 'throw' = 'ok'

  class FakeAudioContext extends EventTarget {
    state: 'running' | 'closed' = 'running'
    sampleRate = 16000
    audioWorklet = {
      addModule: async () => {
        if (addModuleError) throw addModuleError
      }
    }
    constructor() {
      super()
      if (ctorError) throw ctorError
    }
    createMediaStreamSource() { return { connect() {} } }
    async resume() {}
    close() {
      this.state = 'closed'
      if (closeBehavior === 'throw') throw Error('sync close failure')
      if (closeBehavior === 'reject') return Promise.reject(Error('async close failure'))
      return Promise.resolve()
    }
  }
  class FakeWorkletNode {
    port = { onmessage: null as ((e: { data: Float32Array }) => void) | null }
    constructor() { currentNode = this }
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          currentTrack = new FakeTrack()
          return { getTracks: () => [currentTrack], getAudioTracks: () => [currentTrack] }
        }
      }
    }
  })
  Object.assign(globalThis, { AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode })

  const { host, bySelector } = makeTalkHost()
  let endedCount = 0
  const talk = mountTalk(host, async () => new Response('{}'), () => { endedCount++ })

  // 1. AudioContext constructor throws -> stream tracks must be stopped immediately (no leak).
  ctorError = Error('AudioContext limit')
  await assert.rejects(() => talk.microphone(), /AudioContext limit/)
  assert.equal(currentTrack.stopped, true, 'stream track must be stopped when new AudioContext() throws')
  ctorError = null

  // 2. addModule rejects AND context.close() rejects -> no unhandled rejection, track stopped, original error propagated.
  addModuleError = Error('worklet load failed')
  closeBehavior = 'reject'
  await assert.rejects(() => talk.microphone(), /worklet load failed/)
  assert.equal(currentTrack.stopped, true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(unhandled, [], 'rejected context.close() on startup failure must not cause unhandledRejection')

  // 3. addModule rejects AND context.close() throws synchronously -> original error propagated, track stopped.
  closeBehavior = 'throw'
  await assert.rejects(() => talk.microphone(), /worklet load failed/)
  assert.equal(currentTrack.stopped, true)
  addModuleError = null

  // 4. After startup succeeds, track ends while context.close() rejects or throws -> ended() still fires, no unhandled rejection, retry works.
  for (const mode of ['reject', 'throw'] as const) {
    closeBehavior = mode
    const beforeEnded = endedCount
    const start = talk.microphone()
    await new Promise(resolve => setTimeout(resolve, 10))
    currentNode.port.onmessage?.({ data: new Float32Array(128) })
    await start
    assert.equal(bySelector.get('#record')!.disabled, false)
    currentTrack.endFromOs()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(endedCount, beforeEnded + 1, `ended() must still fire when close() does ${mode}`)
    assert.equal(currentTrack.stopped, true)
    assert.deepEqual(unhandled, [], `close() ${mode} in finish() must not cause unhandledRejection`)
  }

  // 5. Retry after all failures succeeds cleanly.
  closeBehavior = 'ok'
  const retry = talk.microphone()
  await new Promise(resolve => setTimeout(resolve, 10))
  currentNode.port.onmessage?.({ data: new Float32Array(128) })
  await retry
  assert.equal(bySelector.get('#record')!.disabled, false)
})

test('control.ts は初回 /page 採番前に停止を 2 回押しても直後の発話を誤って stale 棄却しない', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'soullive-ctrl-page2-'))
  await mkdir(join(runtime, 'js'))
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime, 'js/llm.mjs'), 'export const load = async () => ({ reply: () => "ok" })')
  await writeFile(join(runtime, 'js/asr.mjs'), 'export const load = async () => ({ recognize: () => "{}" })')
  await writeFile(join(runtime, 'js/tts.mjs'), `
export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak() { return { audio: Float32Array.from({ length: 2400 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 } }
})`)
  const live = await start(0, 0)
  const joined = connect(live, { runtime, models: runtime })
  t.after(async () => {
    joined.close()
    live.close()
    await rm(runtime, { recursive: true })
  })

  const { origin, hash } = new URL(live.control)
  const realFetch = globalThis.fetch
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    EventSource: globalThis.EventSource
  }
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
    delete (globalThis as Record<string, unknown>).__controlTestSend
  })

  const win = new EventTarget()
  const buttons: ReturnType<typeof fakeElement>[] = []
  const talkHost = makeTalkHost()
  const operatorRoot = fakeElement('div')
  const outputAlert = fakeElement('div')
  outputAlert.querySelector = () => fakeElement('button')
  const elements = new Map<string, ReturnType<typeof fakeElement>>([
    ['#file', fakeElement('input')],
    ['#mouth', fakeElement('input')],
    ['#manual-mouth', fakeElement('fieldset')],
    ['#notice', fakeElement('p')],
    ['output', fakeElement('output')],
    ['#output-alert', outputAlert],
    ['#voice-output', fakeElement('select')],
    ['#show-number', fakeElement('button')],
    ['#voice-status', fakeElement('p')],
    ['#info', fakeElement('p')],
    ['#face', fakeElement('section')],
    ['#talk', talkHost.host as unknown as ReturnType<typeof fakeElement>],
    ['#operator', operatorRoot],
    ['#stop-now', fakeElement('button')]
  ])
  const doc = {
    querySelector: (selector: string) => elements.get(selector) ?? fakeElement(),
    createElement: (tag: string) => {
      const el = fakeElement(tag)
      if (tag === 'button') buttons.push(el)
      return el
    }
  }
  let releaseFirstPage!: () => void
  const firstPageGate = new Promise<void>(r => { releaseFirstPage = r })
  let pageCalls = 0
  const sayResults: { voice?: string }[] = []
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const raw = String(input)
    const url = raw.startsWith('/') ? origin + raw : raw
    const reqInit: RequestInit = init?.method === 'POST'
      ? { ...init, headers: { Origin: origin, ...(init.headers as Record<string, string> | undefined) } }
      : { ...init }
    if (raw === '/page' && ++pageCalls === 1) {
      const res = await realFetch(url, reqInit)
      await firstPageGate
      return res
    }
    const res = await realFetch(url, reqInit)
    if (raw === '/say') {
      const clone = res.clone()
      sayResults.push(await clone.json())
    }
    return res
  }

  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => {} } } })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    location: { hash, origin, reload() {} },
    fetch: fakeFetch,
    localStorage: { getItem: () => null, setItem() {} },
    EventSource: { CLOSED: 2 },
    __controlTestSend: () => false
  })

  const controlSpec = '../src/control.js?unit=prepage-double-stop'
  await import(controlSpec)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(pageCalls, 1)

  const stopBtn = buttons.find(b => b.className === 'stop')!
  assert(stopBtn, 'panel stop button should be mounted')
  const upperStop = elements.get('#stop-now')!
  // The upper stop fires while /page is held; WS delivers cancelAll epoch=1.
  ;(upperStop.dispatch as (name: string) => void)('click')
  for (const end = Date.now() + 2000; live.snapshot().speech.epoch < 1 && Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  win.dispatchEvent(new CustomEvent('speech', { detail: { kind: 'cancelAll', epoch: 1, atMs: 1, sessionId: live.sessionId, seq: 1 } }))

  // Stop #2 fires BEFORE /page resolves; WS cancelAll epoch=2 has NOT arrived yet!
  ;(stopBtn.dispatch as (name: string) => void)('click')
  for (const end = Date.now() + 2000; live.snapshot().speech.epoch < 2 && Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(live.snapshot().speech.epoch, 2)

  // Release the stale initial /page response (epoch=0) now.
  releaseFirstPage()
  await new Promise(resolve => setTimeout(resolve, 40))

  // Immediately speak via /say: must succeed (voice === 'ready'), NOT falsely drop as 'stale'!
  talkHost.bySelector.get('#line')!.value = '二回停止後の発話'
  ;(talkHost.bySelector.get('#say')!.onclick as () => void)()
  for (const end = Date.now() + 2000; sayResults.length === 0 && Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(sayResults.length, 1)
  assert.equal(sayResults[0]!.voice, 'ready', `double pre-page stop must not cause false stale: ${JSON.stringify(sayResults[0])}`)
})

test('talk.ts は addModule 待ちの期限切れ・切断および初回フレーム前の AudioContext 終了で解放し再試行できる', async t => {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    document: globalThis.document,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode
  }
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
  })
  globalThis.document = { createElement: (tag: string) => fakeElement(tag) } as unknown as Document

  class FakeTrack extends EventTarget {
    readyState: 'live' | 'ended' = 'live'
    stopped = false
    onended: (() => void) | null = null
    stop() { this.stopped = true; this.readyState = 'ended' }
    endFromOs() {
      this.readyState = 'ended'
      this.dispatchEvent(new Event('ended'))
      this.onended?.()
    }
  }
  let currentTrack!: FakeTrack
  let currentNode!: { port: { onmessage: ((e: { data: Float32Array }) => void) | null } }
  let contexts: FakeAudioContext[] = []
  let addModuleMode: 'hang' | 'ok' = 'hang'

  class FakeAudioContext extends EventTarget {
    state: 'running' | 'suspended' | 'closed' = 'running'
    sampleRate = 16000
    closed = false
    audioWorklet = {
      addModule: () => addModuleMode === 'hang' ? new Promise<void>(() => {}) : Promise.resolve()
    }
    constructor() { super(); contexts.push(this) }
    createMediaStreamSource() { return { connect() {} } }
    async resume() {}
    async close() { this.closed = true; this.state = 'closed' }
  }
  class FakeWorkletNode {
    port = { onmessage: null as ((e: { data: Float32Array }) => void) | null }
    constructor() { currentNode = this }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          currentTrack = new FakeTrack()
          return {
            getTracks: () => [currentTrack],
            getAudioTracks: () => [currentTrack]
          }
        }
      }
    }
  })
  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode
  })

  // Case 1: addModule hangs -> times out within firstFrameMs, stops track, closes context, retry succeeds.
  await t.test('addModule が固着しても期限切れで解放し再試行できる', async sub => {
    contexts = []
    addModuleMode = 'hang'
    sub.mock.timers.enable({ apis: ['setTimeout'] })
    const { host, bySelector } = makeTalkHost()
    const talk = mountTalk(host, async () => new Response('{}'), () => {})

    const p1 = talk.microphone()
    await Promise.resolve()
    await Promise.resolve()
    const t1 = currentTrack
    const c1 = contexts[0]!
    sub.mock.timers.tick(5500)
    await assert.rejects(p1)
    assert.equal(t1.stopped, true, 'track must be stopped on addModule timeout')
    assert.equal(c1.closed, true, 'AudioContext must be closed on addModule timeout')

    addModuleMode = 'ok'
    const p2 = talk.microphone()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    currentNode.port.onmessage?.({ data: new Float32Array(128) })
    await p2
    assert.equal(bySelector.get('#record')!.disabled, false)
  })

  // Case 2: Track disconnects while addModule is pending -> aborts immediately, stops track, closes context, retry succeeds.
  await t.test('addModule 待ち中のトラック切断で即中断・解放し再試行できる', async () => {
    contexts = []
    addModuleMode = 'hang'
    const { host, bySelector } = makeTalkHost()
    const talk = mountTalk(host, async () => new Response('{}'), () => {})

    const p1 = talk.microphone()
    await new Promise(r => setTimeout(r, 10))
    const t1 = currentTrack
    const c1 = contexts[0]!
    t1.endFromOs()
    await assert.rejects(
      Promise.race([p1, new Promise((_, reject) => setTimeout(() => reject(Error('HUNG_ADD_MODULE')), 400))]),
      err => (err as Error).message !== 'HUNG_ADD_MODULE'
    )
    assert.equal(t1.stopped, true)
    assert.equal(c1.closed, true)

    addModuleMode = 'ok'
    const p2 = talk.microphone()
    await new Promise(r => setTimeout(r, 10))
    currentNode.port.onmessage?.({ data: new Float32Array(128) })
    await p2
    assert.equal(bySelector.get('#record')!.disabled, false)
  })

  // Case 3: AudioContext closes (statechange -> closed) BEFORE first frame arrives -> aborts immediately, cleans up, retry succeeds.
  await t.test('初回フレーム前の AudioContext 終了で即中断・解放し再試行できる', async () => {
    contexts = []
    addModuleMode = 'ok'
    const { host, bySelector } = makeTalkHost()
    const talk = mountTalk(host, async () => new Response('{}'), () => {})

    const p1 = talk.microphone()
    await new Promise(r => setTimeout(r, 10))
    const t1 = currentTrack
    const c1 = contexts[0]!
    const n1 = currentNode
    c1.state = 'closed'
    c1.dispatchEvent(new Event('statechange'))
    await assert.rejects(
      Promise.race([p1, new Promise((_, reject) => setTimeout(() => reject(Error('HUNG_AUDIO_CLOSED')), 400))]),
      err => (err as Error).message === 'マイクの音声処理が終了しました。'
    )
    assert.equal(t1.stopped, true, 'track must be stopped when AudioContext closes before first frame')
    assert.equal(c1.closed, true)
    assert.equal(n1.port.onmessage, null, 'worklet message handler must be detached')

    const p2 = talk.microphone()
    await new Promise(r => setTimeout(r, 10))
    currentNode.port.onmessage?.({ data: new Float32Array(128) })
    await p2
    assert.equal(bySelector.get('#record')!.disabled, false)
  })
})

test('talk.ts は connect 例外・稼働後 AudioContext 終了・手動停止ボタンで資源解放し再試行できる', async t => {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    document: globalThis.document,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode
  }
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
  })
  globalThis.document = { createElement: (tag: string) => fakeElement(tag) } as unknown as Document

  class FakeTrack extends EventTarget {
    readyState: 'live' | 'ended' = 'live'
    stopped = false
    onended: (() => void) | null = null
    stop() { this.stopped = true; this.readyState = 'ended' }
  }
  let currentTrack!: FakeTrack
  let currentNode!: { port: { onmessage: ((e: { data: Float32Array }) => void) | null } }
  let contexts: FakeAudioContext[] = []
  let failConnect = false

  class FakeAudioContext extends EventTarget {
    state: 'running' | 'suspended' | 'closed' = 'running'
    sampleRate = 16000
    closed = false
    audioWorklet = { addModule: async () => {} }
    constructor() { super(); contexts.push(this) }
    createMediaStreamSource() {
      return {
        connect() {
          if (failConnect) throw Error('connect failed')
        }
      }
    }
    async resume() {}
    async close() { this.closed = true; this.state = 'closed' }
  }
  class FakeWorkletNode {
    port = { onmessage: null as ((e: { data: Float32Array }) => void) | null }
    constructor() { currentNode = this }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          currentTrack = new FakeTrack()
          return { getTracks: () => [currentTrack], getAudioTracks: () => [currentTrack] }
        }
      }
    }
  })
  Object.assign(globalThis, { AudioContext: FakeAudioContext, AudioWorkletNode: FakeWorkletNode })

  // 1. Synchronous connect() throw cleans up immediately and allows retry.
  failConnect = true
  const { host, bySelector } = makeTalkHost()
  const micStop = fakeElement('button')
  micStop.hidden = true
  bySelector.set('#mic-stop', micStop)
  const closedEvents: unknown[] = []
  const talk = mountTalk(host, async () => new Response('{}'), (ev?: unknown) => closedEvents.push(ev ?? 'ended'))

  await assert.rejects(() => talk.microphone(), /connect failed/)
  assert.equal(currentTrack.stopped, true)
  assert.equal(contexts[0]!.closed, true)

  // 2. After connect succeeds, AudioContext statechange -> closed triggers ended and releases track.
  failConnect = false
  const p2 = talk.microphone()
  await new Promise(r => setTimeout(r, 10))
  currentNode.port.onmessage?.({ data: new Float32Array(128) })
  await p2
  assert.equal(micStop.hidden, false, '#mic-stop must appear once microphone is active')
  const ctx2 = contexts[1]!
  const track2 = currentTrack
  ctx2.state = 'closed'
  ctx2.dispatchEvent(new Event('statechange'))
  assert.equal(track2.stopped, true, 'runtime AudioContext closure must stop microphone track')
  assert.equal(closedEvents.at(-1), 'ended')
  assert.equal(micStop.hidden, true)

  // 3. Clicking #mic-stop stops microphone manually with 'off' event and allows restart.
  const p3 = talk.microphone()
  await new Promise(r => setTimeout(r, 10))
  currentNode.port.onmessage?.({ data: new Float32Array(128) })
  await p3
  assert.equal(micStop.hidden, false)
  const track3 = currentTrack
  const ctx3 = contexts[2]!
  ;(micStop.onclick as (() => void) | null)?.()
  assert.equal(track3.stopped, true)
  assert.equal(ctx3.closed, true)
  assert.equal(micStop.hidden, true)
  assert.equal(closedEvents.at(-1), 'off')
})

/** The control page on a fake DOM, talking to a service of its own. answer may hold or replace a request. */
async function openControl(t: TestContext, unit: string,
  answer: (path: string, init: RequestInit | undefined, pass: () => Promise<Response>) => Promise<Response>) {
  const live = await start(0, 0)
  const { origin, hash } = new URL(live.control)
  const realFetch = globalThis.fetch
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    EventSource: globalThis.EventSource
  }
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    Object.assign(globalThis, saved)
    delete (globalThis as Record<string, unknown>).__controlTestSend
    delete (globalThis as Record<string, unknown>).__controlTestCamera
    live.close()
  })
  const win = new EventTarget()
  const buttons: ReturnType<typeof fakeElement>[] = []
  const outputAlert = fakeElement('div')
  outputAlert.querySelector = () => fakeElement('button')
  const elements = new Map<string, ReturnType<typeof fakeElement>>([
    ['#mouth', fakeElement('input')],
    ['#manual-mouth', fakeElement('fieldset')],
    ['#output-alert', outputAlert],
    ['#talk', makeTalkHost().host as unknown as ReturnType<typeof fakeElement>]
  ])
  const doc = {
    querySelector: (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, fakeElement())
      return elements.get(selector)!
    },
    createElement: (tag: string) => {
      const el = fakeElement(tag)
      if (tag === 'button') buttons.push(el)
      return el
    }
  }
  const fakeFetch = (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    const reqInit: RequestInit = init?.method === 'POST'
      ? { ...init, headers: { Origin: origin, ...(init.headers as Record<string, string> | undefined) } }
      : { ...init }
    return answer(path, init, () => realFetch(path.startsWith('/') ? origin + path : path, reqInit))
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => {} } } })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    location: { hash, origin, reload() {} },
    fetch: fakeFetch,
    localStorage: { getItem: () => null, setItem() {} },
    EventSource: { CLOSED: 2 },
    __controlTestSend: () => false
  })
  const controlSpec = `../src/control.js?unit=${unit}`
  await import(controlSpec)
  const click = (label: string) => {
    const button = buttons.find(b => b.textContent === label || (b.children as unknown[]).includes(label))
    assert(button, label)
    ;(button.dispatch as (name: string) => void)('click')
  }
  return { live, win, elements, click }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('control.ts はカメラの準備中に選んだモードを上書きせず、続けて選んだモードは選んだ順に届ける', async t => {
  let held: (() => void) | undefined
  let holdNext = false
  const { live, click } = await openControl(t, 'devices', (path, _init, pass) => {
    if (path !== '/mode' || !holdNext) return pass()
    holdNext = false
    return new Promise<void>(resolve => { held = resolve }).then(pass)
  })
  const hooks = globalThis as Record<string, unknown>
  let cameraReady!: () => void
  hooks.__controlTestCamera = () => new Promise<void>(resolve => { cameraReady = resolve })
  click('カメラを開始')
  click('手動')
  await sleep(30)
  assert.equal(live.snapshot().mode, 'manual')
  cameraReady()
  await sleep(30)
  assert.equal(live.snapshot().mode, 'manual', 'the choice made while the camera started stays')

  // Without a choice in between, starting the camera switches to tracking.
  hooks.__controlTestCamera = async () => {}
  click('カメラを開始')
  await sleep(30)
  assert.equal(live.snapshot().mode, 'tracking')

  // The first request is late on its way. The later choice must not be overtaken by it.
  holdNext = true
  click('AI')
  click('手動')
  await sleep(30)
  held!()
  await sleep(30)
  assert.equal(live.snapshot().mode, 'manual')
})

test('control.ts は送信中の口スライダーを、遅れて届いた姿勢の値へ戻さない', async t => {
  let respond: (() => void) | undefined
  const { live, win, elements } = await openControl(t, 'mouth', (path, _init, pass) => path !== '/manual' ? pass()
    : new Promise<Response>(resolve => { respond = () => resolve(new Response(null, { status: 204 })) }))
  const pose = (value: number) => {
    const detail = { ...live.snapshot(), actor: {
      model: { id: 'sha256:' + '0'.repeat(64), format: 'inx', rig: { mouth: { uuid: 1, name: 'ParamMouthOpenY', min: 0, max: 1, rest: 0 } } },
      loadRevision: 1,
      pose: { mouth: { value, source: 'manual' } },
      manual: {}
    } }
    win.dispatchEvent(new CustomEvent('snapshot', { detail }))
    win.dispatchEvent(new CustomEvent('pose', { detail }))
  }
  const slider = elements.get('#mouth')!
  pose(0.2)
  assert.equal(slider.value, '0.2')
  slider.value = '0.8'
  slider.valueAsNumber = 0.8
  ;(slider.oninput as () => void)()
  await sleep(10)
  pose(0.2)
  assert.equal(slider.value, '0.8', 'a pose from before the change does not move the slider back')
  pose(0.8)
  respond!()
  await sleep(10)
  assert.equal(slider.value, '0.8')
  pose(0.5)
  assert.equal(slider.value, '0.5', 'once the edit is through, the slider follows the model again')
})

for (const reload of [false, true]) {
  test(`手動軸送信に失敗したときは同じ表示世代・同じ軸の待ちだけを捨てる（表示更新: ${reload}）`, async t => {
    const requests: { part: string, value: number, loadRevision: number }[] = []
    let rejectFirst!: () => void
    const { live, win, elements } = await openControl(t, 'failed-axis-' + reload, (path, init, pass) => {
      if (path !== '/manual') return pass()
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length !== 1) return Promise.resolve(new Response(null, { status: 204 }))
      return new Promise(resolve => {
        rejectFirst = () => resolve(new Response(null, { status: 500 }))
      })
    })
    const pose = (loadRevision: number) => {
      const detail = { ...live.snapshot(), actor: {
        model: { id: 'sha256:' + '0'.repeat(64), format: 'inx', rig: {
          mouth: { uuid: 1, name: 'ParamMouthOpenY', min: 0, max: 1, rest: 0 },
          yaw: { uuid: 2, name: 'ParamAngleX', min: -30, max: 30, rest: 0 }
        } },
        loadRevision, manual: { mouth: 1 }, pose: { mouth: { source: 'manual', value: 1 } }
      } }
      win.dispatchEvent(new CustomEvent('snapshot', { detail }))
      win.dispatchEvent(new CustomEvent('pose', { detail }))
    }
    const input = (element: ReturnType<typeof fakeElement>, value: number) => {
      element.value = String(value)
      element.valueAsNumber = value
      ;(element.oninput as () => void)()
    }
    pose(1)
    const mouth = elements.get('#mouth')!
    input(mouth, 0.25)
    input(mouth, 0.75)
    const revision = reload ? 2 : 1
    if (reload) {
      pose(revision)
      input(mouth, 0.5)
    }
    const [row] = elements.get('#manual-axes')!.children as ReturnType<typeof fakeElement>[]
    const yaw = (row!.children as ReturnType<typeof fakeElement>[]).find(child => child.id === 'manual-yaw')!
    input(yaw, 10)
    rejectFirst()
    await sleep(10)
    const edits = () => requests.map(({ part, value, loadRevision }) => [part, value, loadRevision])
    const expected = [['mouth', 0.25, 1], ...(reload ? [['mouth', 0.5, 2]] : []), ['yaw', 10, revision]]
    assert.deepEqual(edits(), expected)
    assert.equal(mouth.value, '1')
    assert.match(String(elements.get('#notice')!.textContent), /変更できません/)
    input(mouth, 0.5)
    await sleep(10)
    assert.deepEqual(edits(), [...expected, ['mouth', 0.5, revision]])
    assert.equal(elements.get('#notice')!.textContent, '')
  })
}
