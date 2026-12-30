import assert from 'node:assert/strict'
import test from 'node:test'
import type { FaceLandmarker } from '@mediapipe/tasks-vision'
import { mountCamera } from '../src/camera.js'
import { mountOperator } from '../src/operator/panel.js'

function fakeEl(tag = 'div') {
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const children: unknown[] = []
  const el: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    textContent: '',
    value: '1',
    checked: false,
    disabled: false,
    hidden: false,
    muted: false,
    srcObject: null,
    currentTime: 0,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    children,
    play: async () => {},
    onclick: null as null | (() => void),
    oninput: null as null | (() => void),
    onchange: null as null | (() => void),
    append(...items: unknown[]) { children.push(...items) },
    setAttribute(name: string, value: string) { if (name === 'id') el.id = value },
    addEventListener(name: string, fn: (event: unknown) => void) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
    },
    removeEventListener(name: string, fn: (event: unknown) => void) {
      const list = listeners.get(name)
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    dispatch(name: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(event)
      if (name === 'click' && typeof el.onclick === 'function') el.onclick()
      if (name === 'input' && typeof el.oninput === 'function') el.oninput()
      if (name === 'change' && typeof el.onchange === 'function') el.onchange()
    },
    querySelector() { return null },
    querySelectorAll() { return [] },
    attachShadow() { return fakeEl('shadow') }
  }
  return el
}

function makeFaceHost() {
  const status = fakeEl('p')
  const neutral = fakeEl('button')
  neutral.disabled = true
  const stop = fakeEl('button')
  stop.hidden = true
  const neutralStatus = fakeEl('p')
  const sensitivity = fakeEl('input')
  sensitivity.value = '1'
  const sensitivityValue = fakeEl('span')
  sensitivityValue.textContent = '1.0'
  const parts = ['yaw', 'pitch', 'roll', 'leftEye', 'rightEye', 'mouth']
  const boxes = new Map<string, ReturnType<typeof fakeEl>>()
  for (const part of parts) {
    const box = fakeEl('input')
    box.dataset = { invert: part }
    box.checked = false
    boxes.set(part, box)
  }
  const bySelector = new Map<string, ReturnType<typeof fakeEl>>([
    ['#face-status', status],
    ['#neutral', neutral],
    ['#camera-stop', stop],
    ['#neutral-status', neutralStatus],
    ['#track-sensitivity', sensitivity],
    ['#track-sensitivity-value', sensitivityValue]
  ])
  const host = {
    querySelector: (sel: string) => bySelector.get(sel) ?? null,
    querySelectorAll: (sel: string) => sel === 'input[data-invert]' ? [...boxes.values()] : []
  } as unknown as HTMLElement
  return { host, status, neutral, stop, neutralStatus, sensitivity, sensitivityValue, boxes }
}

function makeTrack() {
  const listeners = new Map<string, (() => void)[]>()
  let stopped = 0
  const track = {
    readyState: 'live' as 'live' | 'ended',
    onended: null as null | (() => void),
    get stopped() { return stopped },
    stop() { stopped++; track.readyState = 'ended' },
    addEventListener(name: string, fn: () => void) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
    },
    removeEventListener(name: string, fn: () => void) {
      const list = listeners.get(name)
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    end() {
      track.readyState = 'ended'
      for (const fn of [...(listeners.get('ended') ?? [])]) fn()
      track.onended?.()
    }
  }
  return track
}

function faceDetection() {
  return {
    faceLandmarks: [[{ x: 0.5, y: 0.5 }]],
    faceBlendshapes: [{ categories: [{ categoryName: 'jawOpen', score: 0.4 }] }],
    facialTransformationMatrixes: [{ rows: 4, columns: 4, data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }]
  }
}

function setupBrowserEnv(t: test.TestContext, options: {
  getUserMedia?: () => Promise<unknown>
  onVideo?: (video: ReturnType<typeof fakeEl>) => void
} = {}) {
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedDoc = globalThis.document
  const docListeners = new Map<string, (() => void)[]>()
  const doc = {
    hidden: false,
    createElement(tag: string) {
      const el = fakeEl(tag)
      if (tag === 'video') options.onVideo?.(el)
      return el
    },
    addEventListener(name: string, fn: () => void) {
      const list = docListeners.get(name) ?? []
      list.push(fn)
      docListeners.set(name, list)
    },
    removeEventListener(name: string, fn: () => void) {
      const list = docListeners.get(name)
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    setHidden(next: boolean) {
      doc.hidden = next
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn()
    }
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: options.getUserMedia ?? (async () => { throw Error('no media') }) } }
  })
  globalThis.document = doc as unknown as Document
  t.after(() => {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    globalThis.document = savedDoc
  })
  return { doc }
}

test('video.play 固着は期限で失敗・資源解放して再試行でき、load 固着は停止・切断で即中断し遅延解決で復活しない', async t => {
  const { host, stop, status } = makeFaceHost()
  t.after(() => (stop.dispatch as (name: string) => void)('click'))
  const events: ('ended' | 'off')[] = []
  const tracks: ReturnType<typeof makeTrack>[] = []
  let playBehavior: 'hang' | 'ok' = 'hang'
  const videos: ReturnType<typeof fakeEl>[] = []
  setupBrowserEnv(t, {
    getUserMedia: async () => {
      const track = makeTrack()
      tracks.push(track)
      return { getVideoTracks: () => [track], getTracks: () => [track] }
    },
    onVideo: video => {
      videos.push(video)
      video.currentTime = 1
      video.play = () => playBehavior === 'hang' ? new Promise(() => {}) : Promise.resolve()
    }
  })

  let lateResolve!: (detector: FaceLandmarker) => void
  let lateClosed = 0
  let lateDetects = 0
  let loadCount = 0
  let activeDetects = 0
  const loader = async (): Promise<FaceLandmarker> => {
    loadCount++
    if (loadCount === 1) {
      return new Promise<FaceLandmarker>(resolve => { lateResolve = resolve })
    }
    return {
      detectForVideo() { activeDetects++; return faceDetection() },
      close() {}
    } as unknown as FaceLandmarker
  }

  const face = mountCamera(host, async () => ({ ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }),
    ev => events.push(ev), { startupMs: 60, load: loader })

  // 1. video.play() hangs -> must time out within startupMs, stop track, hide #camera-stop, and throw.
  await assert.rejects(() => face.camera())
  assert.equal(tracks[0]!.stopped, 1, 'hung video.play track must be stopped')
  assert.equal(videos[0]!.srcObject, null)
  assert.equal(stop.hidden, true)

  // 2. load() hangs -> #camera-stop must be visible during startup and cancel immediately; late load must close and NOT resurrect!
  playBehavior = 'ok'
  const p2 = face.camera()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(stop.hidden, false, '#camera-stop must be available while model/WASM is loading')
  ;(stop.dispatch as (name: string) => void)('click')
  await assert.rejects(() => p2)
  assert.deepEqual(events, ['off'])
  assert.equal(tracks[1]!.stopped, 1)

  // Now the abandoned load() finishes late: must close abandoned detector and NEVER start detectForVideo!
  lateResolve({
    detectForVideo() { lateDetects++; return faceDetection() },
    close() { lateClosed++ }
  } as unknown as FaceLandmarker)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(lateDetects, 0, 'abandoned load must never resurrect detection loop')
  assert.equal(lateClosed, 1, 'abandoned late detector must be closed to prevent resource leak')

  // 3. Disconnect before first frame while load() is pending -> cancels immediately with 'ended', then retry succeeds!
  let load3Resolve!: (d: FaceLandmarker) => void
  let load3Closed = 0
  const face2 = mountCamera(host, async () => ({ ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }),
    ev => events.push(ev), {
      startupMs: 500,
      load: () => {
        if (!load3Resolve) return new Promise<FaceLandmarker>(r => { load3Resolve = r })
        return Promise.resolve({ detectForVideo() { activeDetects++; return faceDetection() }, close() {} } as unknown as FaceLandmarker)
      }
    })
  const p3 = face2.camera()
  await new Promise(r => setTimeout(r, 15))
  tracks[2]!.end()
  await assert.rejects(() => p3)
  assert.equal(events.at(-1), 'ended')
  load3Resolve({ detectForVideo() { lateDetects++; return faceDetection() }, close() { load3Closed++ } } as unknown as FaceLandmarker)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(load3Closed, 1)
  assert.equal(lateDetects, 0)

  // Retry succeeds cleanly.
  await face2.camera()
  await new Promise(r => setTimeout(r, 40))
  assert(activeDetects > 0, 'retry after failures must run detection')
  assert.equal(status.textContent, '顔を追跡しています。')
  ;(stop.dispatch as (name: string) => void)('click')
})

test('operator/panel は起動中の手動停止や切断で決まった状態を catch の failed で上書きしない', async t => {
  const savedDoc = globalThis.document
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedStorage = globalThis.localStorage
  const savedLocation = globalThis.location
  const buttons: ReturnType<typeof fakeEl>[] = []
  globalThis.document = {
    createElement(tag: string) {
      const el = fakeEl(tag)
      if (tag === 'button') buttons.push(el)
      return el
    }
  } as unknown as Document
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => {} } } })
  globalThis.localStorage = { getItem: () => null, setItem() {} } as unknown as Storage
  globalThis.location = { origin: 'http://127.0.0.1:17615' } as unknown as Location
  t.after(() => {
    globalThis.document = savedDoc
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
    globalThis.localStorage = savedStorage
    globalThis.location = savedLocation
  })

  const root = fakeEl('section')
  const shadow = fakeEl('shadow')
  root.attachShadow = () => shadow
  let mode: 'off' | 'ended' = 'off'
  const operator = mountOperator(root as unknown as HTMLElement, {
    outputUrl: async () => 'http://127.0.0.1:17616/',
    devices: {
      async camera() {
        operator.device('camera', mode)
        throw Error('aborted during startup')
      }
    }
  })
  const camBtn = buttons.find(b => b.textContent === 'カメラを開始')!
  assert(camBtn, 'camera button must exist')

  // Case 1: operator stopped during startup -> must remain 'off' ('カメラを開始'), NOT 'failed' ('カメラを再試行').
  mode = 'off'
  ;(camBtn.dispatch as (name: string) => void)('click')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(camBtn.textContent, 'カメラを開始', `expected off button label, got ${camBtn.textContent}`)
  assert.equal(camBtn.disabled, false)

  // Case 2: track ended during startup -> must remain 'lost' ('接続が切れました'), NOT 'failed' ('使えません').
  mode = 'ended'
  ;(camBtn.dispatch as (name: string) => void)('click')
  await new Promise(r => setTimeout(r, 20))
  const camRow = (shadow.children as ReturnType<typeof fakeEl>[])
    .flatMap(c => (c.children as ReturnType<typeof fakeEl>[]) ?? [])
    .flatMap(c => (c.children as ReturnType<typeof fakeEl>[]) ?? [])
    .find(c => c.id === 'camera')
  assert(camRow, 'camera status span must exist')
  assert.match(String(camRow.textContent), /接続が切れました/, `expected lost text, got ${camRow.textContent}`)
  assert.equal(camBtn.disabled, false)
})

test('camera UI は初期同期・1項目部分送信・連続変更の順序保証・他画面反映を行う', async () => {
  const { host, sensitivity, sensitivityValue, boxes } = makeFaceHost()
  const sent: { path: string, body: Record<string, unknown> }[] = []
  let releaseFirst!: () => void
  let holdFirst = false
  const face = mountCamera(host, async (path, body) => {
    const parsed = JSON.parse(String(body))
    sent.push({ path, body: parsed })
    if (holdFirst && parsed.sensitivity === 1.4) {
      await new Promise<void>(r => { releaseFirst = r })
    }
    return {
      ok: true,
      json: async () => ({ sensitivity: parsed.sensitivity ?? 1.8, inverted: { mouth: true, ...(parsed.inverted ?? {}) } })
    }
  }, () => {})

  // 1. syncTuning hydrates UI from service state.
  assert.equal(typeof face.syncTuning, 'function')
  await face.syncTuning()
  assert.equal(sensitivity.value, '1.8')
  assert.equal(sensitivityValue.textContent, '1.8')
  assert.equal(boxes.get('mouth')!.checked, true)
  assert.equal(boxes.get('yaw')!.checked, false)

  // 2. Changing only yaw inversion sends ONLY inverted.yaw (NOT sensitivity or other invert flags!).
  sent.length = 0
  boxes.get('yaw')!.checked = true
  ;(boxes.get('yaw')!.dispatch as (name: string) => void)('change')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.path, '/track/tuning')
  assert.equal('sensitivity' in sent[0]!.body, false, 'toggling yaw must not resend sensitivity')
  assert.deepEqual(sent[0]!.body.inverted, { yaw: true }, 'toggling yaw must not resend other invert checkboxes')
  assert.equal(typeof sent[0]!.body.seq, 'number')

  // 3. Consecutive slider changes serialize & coalesce with monotonic seq so latest intent always wins.
  sent.length = 0
  holdFirst = true
  sensitivity.value = '1.4'
  ;(sensitivity.dispatch as (name: string) => void)('input')
  sensitivity.value = '2.0'
  ;(sensitivity.dispatch as (name: string) => void)('input')
  sensitivity.value = '2.3'
  ;(sensitivity.dispatch as (name: string) => void)('input')
  await new Promise(r => setTimeout(r, 10))
  assert.equal(sent.length, 1, 'second edit must wait instead of racing out of order')
  releaseFirst()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(sent.length, 2)
  assert.equal(sent[1]!.body.sensitivity, 2.3)
  assert((sent[1]!.body.seq as number) > (sent[0]!.body.seq as number))
})

test('映像停止で追跡中誤表示を解消し、背面タブ間引きと前面復帰即再取得を扱う', async t => {
  const { host, status, neutral, neutralStatus, stop } = makeFaceHost()
  let videoEl!: ReturnType<typeof fakeEl>
  let tracksSent = 0
  const { doc } = setupBrowserEnv(t, {
    getUserMedia: async () => {
      const track = makeTrack()
      return { getVideoTracks: () => [track], getTracks: () => [track] }
    },
    onVideo: video => {
      videoEl = video
      video.currentTime = 1
      video.play = async () => {}
    }
  })
  const face = mountCamera(host, async path => {
    if (path === '/track') tracksSent++
    return { ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }
  }, () => {}, {
    stallMs: 70,
    load: async () => ({ detectForVideo: () => faceDetection(), close() {} } as unknown as FaceLandmarker)
  })

  await face.camera()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(status.textContent, '顔を追跡しています。')
  assert(tracksSent >= 1)

  // Video timestamp stops advancing -> status must leave '顔を追跡しています。' and stale recent must clear.
  await new Promise(r => setTimeout(r, 110))
  assert.notEqual(status.textContent, '顔を追跡しています。', 'frozen video must not keep showing tracking active')
  ;(neutral.dispatch as (name: string) => void)('click')
  assert.match(String(neutralStatus.textContent), /登録できません/, 'stale recent frames must be cleared on video stall')

  // Video resumes -> tracking status returns.
  videoEl.currentTime = 2
  await new Promise(r => setTimeout(r, 60))
  assert.equal(status.textContent, '顔を追跡しています。')

  // Tab goes hidden -> status warns of background throttling and clears recent; foreground triggers immediate follow.
  doc.setHidden(true)
  assert.notEqual(status.textContent, '顔を追跡しています。', 'hidden tab must report background throttling')
  const beforeWake = tracksSent
  videoEl.currentTime = 3
  doc.setHidden(false)
  await new Promise(r => setTimeout(r, 20))
  assert(tracksSent > beforeWake, 'returning to foreground must re-acquire immediately')
  assert.equal(status.textContent, '顔を追跡しています。')
  ;(stop.dispatch as (name: string) => void)('click')
})

test('2画面で同一項目をほぼ同時変更しても応答と通知の順序に関わらずサーバー最終値へ収束し別項目も保持する', async () => {
  const uiA = makeFaceHost()
  const uiB = makeFaceHost()

  // Simulated server with monotonic version and controllable HTTP/WS delivery order.
  let serverState: { sensitivity: number, inverted: Record<string, boolean>, version: number } = {
    sensitivity: 1, inverted: {}, version: 0
  }
  const tabs: ReturnType<typeof mountCamera>[] = []
  let holdAResponse: ((res: unknown) => void) | undefined
  let holdNextA = false

  const makeAsk = (tab: 'A' | 'B') => async (_path: string, body: BodyInit) => {
    const patch = JSON.parse(String(body)) as { sensitivity?: number, inverted?: Record<string, boolean> }
    if (patch.sensitivity !== undefined) serverState.sensitivity = patch.sensitivity
    if (patch.inverted) serverState.inverted = { ...serverState.inverted, ...patch.inverted }
    if (patch.sensitivity !== undefined || patch.inverted !== undefined) serverState.version++
    const snap = { sensitivity: serverState.sensitivity, inverted: { ...serverState.inverted }, version: serverState.version }
    const response = { ok: true, json: async () => snap }
    if (tab === 'A' && holdNextA) {
      holdNextA = false
      // Broadcast happens as server commits, while Tab A's HTTP response is delayed behind Tab B's update!
      for (const t of tabs) t.applyTuning(snap)
      return await new Promise(resolve => { holdAResponse = () => resolve(response) })
    }
    for (const t of tabs) t.applyTuning(snap)
    return response
  }

  const tabA = mountCamera(uiA.host, makeAsk('A'), () => {})
  const tabB = mountCamera(uiB.host, makeAsk('B'), () => {})
  tabs.push(tabA, tabB)

  // Case 1: Tab A edits sensitivity=1.4 (v1, HTTP response delayed), Tab B edits sensitivity=2.2 (v2, completes & broadcasts WS v2)
  // BEFORE Tab A's v1 HTTP response arrives -> both MUST converge to server final value 2.2!
  holdNextA = true
  uiA.sensitivity.value = '1.4'
  ;(uiA.sensitivity.dispatch as (name: string) => void)('input')
  await new Promise(r => setTimeout(r, 10))

  uiB.sensitivity.value = '2.2'
  ;(uiB.sensitivity.dispatch as (name: string) => void)('input')
  await new Promise(r => setTimeout(r, 15))
  assert.equal(serverState.sensitivity, 2.2)
  assert.equal(uiB.sensitivity.value, '2.2')

  // Now release Tab A's delayed HTTP response (v1: 1.4): Tab A MUST NOT stay at 1.4!
  holdAResponse!({})
  await new Promise(r => setTimeout(r, 20))
  assert.equal(uiA.sensitivity.value, '2.2', `Tab A must converge to server final value 2.2, got ${uiA.sensitivity.value}`)
  assert.equal(uiA.sensitivityValue.textContent, '2.2')
  assert.equal(uiB.sensitivity.value, '2.2')

  // Case 2: Stale lower-version notification arriving out of order after newer state must NOT revert UI.
  tabA.applyTuning({ sensitivity: 1.1, inverted: { mouth: true }, version: 1 })
  assert.equal(uiA.sensitivity.value, '2.2', 'stale lower version must not overwrite newer UI value')
  assert.equal(uiA.boxes.get('mouth')!.checked, false)

  // Case 3: Concurrent edits to DIFFERENT fields (Tab A edits sensitivity=1.9, Tab B edits inverted.yaw=true) preserve both!
  holdNextA = true
  uiA.sensitivity.value = '1.9'
  ;(uiA.sensitivity.dispatch as (name: string) => void)('input')
  await new Promise(r => setTimeout(r, 10))
  uiB.boxes.get('yaw')!.checked = true
  ;(uiB.boxes.get('yaw')!.dispatch as (name: string) => void)('change')
  await new Promise(r => setTimeout(r, 15))
  holdAResponse!({})
  await new Promise(r => setTimeout(r, 20))
  assert.equal(uiA.sensitivity.value, '1.9')
  assert.equal(uiB.sensitivity.value, '1.9')
  assert.equal(uiA.boxes.get('yaw')!.checked, true, 'Tab A must preserve Tab B yaw inversion')
  assert.equal(uiB.boxes.get('yaw')!.checked, true)
})

test('検出器読込が毎回期限超えでも再試行で開始でき、import()固着・読込固着からも復帰し遅延完了を解放する', async t => {
  const { host, stop, status } = makeFaceHost()
  t.after(() => (stop.dispatch as (name: string) => void)('click'))
  const tracks: ReturnType<typeof makeTrack>[] = []
  setupBrowserEnv(t, {
    getUserMedia: async () => {
      const track = makeTrack()
      tracks.push(track)
      return { getVideoTracks: () => [track], getTracks: () => [track] }
    },
    onVideo: video => {
      video.currentTime = 1
      video.play = async () => {}
    }
  })

  // Case 1: Slow detector load taking 90ms EVERY time with startupMs=50ms -> Attempt 1 times out (bounded!), Attempt 2 reuses in-flight load and succeeds!
  let slowLoadCalls = 0
  let slowDetects = 0
  const slowFace = mountCamera(host, async () => ({ ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }), () => {}, {
    startupMs: 50,
    load: async () => {
      slowLoadCalls++
      await new Promise(r => setTimeout(r, 90))
      return { detectForVideo() { slowDetects++; return faceDetection() }, close() {} } as unknown as FaceLandmarker
    }
  })
  await assert.rejects(() => slowFace.camera())
  assert.equal(tracks[0]!.stopped, 1, 'timed out attempt 1 must stop stream')
  assert.equal(stop.hidden, true)
  // Retry while load1 is still progressing -> must finish at ~90ms without restarting from 0s!
  await slowFace.camera()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(slowLoadCalls, 1, 'retry must reuse progressing slow load instead of restarting every time')
  assert(slowDetects > 0)
  ;(stop.dispatch as (name: string) => void)('click')

  // Case 2: Hung import() recovery via cache-busted specifier on retry, and abandoned import() never instantiates WASM!
  const savedFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = savedFetch })
  globalThis.fetch = (async () => ({ ok: true })) as unknown as typeof fetch

  const importedUrls: string[] = []
  let resolveHungImport!: (mod: typeof import('@mediapipe/tasks-vision')) => void
  let abandonedCreates = 0
  let activeDetects = 0
  const importFace = mountCamera(host, async () => ({ ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }), () => {}, {
    startupMs: 50,
    importBundle: async (url: string) => {
      importedUrls.push(url)
      if (importedUrls.length === 1) {
        return new Promise(resolve => { resolveHungImport = resolve })
      }
      return {
        FilesetResolver: { forVisionTasks: async () => ({}) },
        FaceLandmarker: {
          createFromOptions: async () => ({ detectForVideo() { activeDetects++; return faceDetection() }, close() {} })
        }
      } as unknown as typeof import('@mediapipe/tasks-vision')
    }
  })

  await assert.rejects(() => importFace.camera())
  assert.equal(importedUrls[0], '/mediapipe/vision_bundle.mjs')

  // Retry immediately after import() timeout -> must use distinct retry URL and succeed!
  await importFace.camera()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(importedUrls.length, 2)
  assert.notEqual(importedUrls[1], importedUrls[0], 'retry after hung import() must use a fresh module URL')
  assert.match(importedUrls[1]!, /^\/mediapipe\/vision_bundle\.mjs\?try=\d+$/)
  assert(activeDetects > 0)
  assert.equal(status.textContent, '顔を追跡しています。')

  // Late resolution of the abandoned hung import() must NOT call createFromOptions or resurrect attempt 1!
  resolveHungImport({
    FilesetResolver: { forVisionTasks: async () => ({}) },
    FaceLandmarker: {
      createFromOptions: async () => { abandonedCreates++; return { detectForVideo: () => faceDetection(), close() {} } }
    }
  } as unknown as typeof import('@mediapipe/tasks-vision'))
  await new Promise(r => setTimeout(r, 30))
  assert.equal(abandonedCreates, 0, 'abandoned hung import() must not allocate WASM on late resolution')
  ;(stop.dispatch as (name: string) => void)('click')

  // Case 3: Truly hung init load (never resolves) -> abandoned after reuse timeout, next retry starts fresh & late detector is closed!
  let hungInitResolve!: (d: FaceLandmarker) => void
  let hungInitClosed = 0
  let hungInitCalls = 0
  const hungInitFace = mountCamera(host, async () => ({ ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }), () => {}, {
    startupMs: 40,
    load: async () => {
      hungInitCalls++
      if (hungInitCalls === 1) return new Promise<FaceLandmarker>(r => { hungInitResolve = r })
      return { detectForVideo: () => faceDetection(), close() {} } as unknown as FaceLandmarker
    }
  })
  await assert.rejects(() => hungInitFace.camera())
  await assert.rejects(() => hungInitFace.camera())
  await hungInitFace.camera()
  assert.equal(hungInitCalls, 2)
  hungInitResolve({ detectForVideo: () => faceDetection(), close() { hungInitClosed++ } } as unknown as FaceLandmarker)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(hungInitClosed, 1, 'abandoned hung init detector must be closed when it resolves late')
  ;(stop.dispatch as (name: string) => void)('click')
})

test('調整送信の失敗・拒否時に現在値を再取得して復元し、成功で案内を消し、再起動後の版低下でも再同期する', async () => {
  const { host, sensitivity, sensitivityValue, boxes, neutralStatus } = makeFaceHost()
  let serverState = { sessionId: 'sess-1', sensitivity: 1.2, inverted: { yaw: true } as Record<string, boolean>, version: 5 }
  let failWrites = true
  const calls: { body: Record<string, unknown>, refused?: string }[] = []

  const face = mountCamera(host, async (_path, body, refused?: string) => {
    const parsed = JSON.parse(String(body)) as Record<string, unknown>
    calls.push({ body: parsed, refused })
    if (Object.keys(parsed).length === 0) {
      return { ok: true, json: async () => ({ ...serverState, inverted: { ...serverState.inverted } }) }
    }
    if (failWrites) throw Error(refused ?? '変更できません。')
    if (typeof parsed.sensitivity === 'number') serverState.sensitivity = parsed.sensitivity
    if (parsed.inverted && typeof parsed.inverted === 'object') {
      serverState.inverted = { ...serverState.inverted, ...(parsed.inverted as Record<string, boolean>) }
    }
    serverState.version++
    return { ok: true, json: async () => ({ ...serverState, inverted: { ...serverState.inverted } }) }
  }, () => {})

  // Case 1: Write fails BEFORE any WS event (latestRemote is undefined) -> must call syncTuning ({}) and revert UI!
  sensitivity.value = '2.4'
  ;(sensitivity.dispatch as (name: string) => void)('input')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(sensitivity.value, '1.2', `failed write must re-sync UI to server 1.2, got ${sensitivity.value}`)
  assert.equal(sensitivityValue.textContent, '1.2')
  assert.equal(boxes.get('yaw')!.checked, true)
  assert.match(String(neutralStatus.textContent), /感度|反転/)
  assert.equal(calls.some(c => Object.keys(c.body).length === 0), true, 'must re-fetch /track/tuning {} on failure')

  // Subsequent successful write clears the prior tuning error text in #neutral-status.
  failWrites = false
  sensitivity.value = '1.7'
  ;(sensitivity.dispatch as (name: string) => void)('input')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(sensitivity.value, '1.7')
  assert.equal(neutralStatus.textContent, '', 'successful tuning update must clear previous tuning error text')

  // Case 2: Service restart lowers version from 6 back to 0 with a new sessionId -> MUST re-sync!
  face.applyTuning({ sessionId: 'sess-2', sensitivity: 0.8, inverted: { mouth: true }, version: 0 })
  assert.equal(sensitivity.value, '0.8', 'new sessionId with version 0 must re-sync even after higher prior version')
  assert.equal(sensitivityValue.textContent, '0.8')
  assert.equal(boxes.get('mouth')!.checked, true)
  assert.equal(boxes.get('yaw')!.checked, false)

  // Within the same new session 'sess-2', an older version is still rejected.
  face.applyTuning({ sessionId: 'sess-2', sensitivity: 2.1, inverted: { yaw: true }, version: 2 })
  assert.equal(sensitivity.value, '2.1')
  face.applyTuning({ sessionId: 'sess-2', sensitivity: 0.5, inverted: {}, version: 1 })
  assert.equal(sensitivity.value, '2.1', 'stale version within same session must still be ignored')

  // A late answer of the service that was replaced is older than anything the new one says, whatever its version.
  face.applyTuning({ sessionId: 'sess-1', sensitivity: 2.4, inverted: { roll: true }, version: 9 })
  assert.equal(sensitivity.value, '2.1')
  assert.equal(boxes.get('roll')!.checked, false)
  face.applyTuning({ sessionId: 'sess-2', sensitivity: 1.1, inverted: {}, version: 3 })
  assert.equal(sensitivity.value, '1.1')
})

test('調整の応答を読めない時は現在値を問い直し、正面登録の結果は後の調整の成功で消さない', async () => {
  const { host, neutral, sensitivity, boxes, neutralStatus } = makeFaceHost()
  const serverState = { sessionId: 'sess-1', sensitivity: 1, inverted: {} as Record<string, boolean>, version: 1 }
  let mode: 'unreadable' | 'refused' | 'ok' = 'unreadable'
  let reads = 0
  const face = mountCamera(host, async (_path, body) => {
    const parsed = JSON.parse(String(body)) as { sensitivity?: number }
    if (parsed.sensitivity === undefined) {
      reads++
      return { ok: true, json: async () => ({ ...serverState }) }
    }
    if (mode === 'refused') throw Error('感度・反転を反映できませんでした。')
    // The service took the edit, limited it, and the body was cut off on the way.
    serverState.sensitivity = Math.min(parsed.sensitivity, 2)
    serverState.version++
    return { ok: true, json: async () => {
      if (mode === 'unreadable') throw Error('truncated')
      return { ...serverState }
    } }
  }, () => {})
  face.applyTuning({ ...serverState })
  const input = async (value: string) => {
    sensitivity.value = value
    ;(sensitivity.dispatch as (name: string) => void)('input')
    await new Promise(r => setTimeout(r, 30))
  }

  await input('2.3')
  assert.equal(reads, 1)
  assert.equal(sensitivity.value, '2', 'the value the service holds, not the one shown before the edit')

  // The line shows a tuning failure, then the result of the neutral button, which has to stay.
  mode = 'refused'
  await input('1.5')
  assert.match(String(neutralStatus.textContent), /感度/)
  ;(neutral.dispatch as (name: string) => void)('click')
  await new Promise(r => setTimeout(r, 10))
  assert.equal(neutralStatus.textContent, '顔が見つからないため、登録できません。')
  mode = 'ok'
  await input('1.5')
  assert.equal(sensitivity.value, '1.5')
  assert.equal(neutralStatus.textContent, '顔が見つからないため、登録できません。')
  assert.equal(boxes.get('yaw')!.checked, false)
})

test('実行中に detectForVideo が恒久失敗した検出器を破棄して閉じ、再開時に新しい検出器を取得する', async t => {
  const { host, stop, status } = makeFaceHost()
  t.after(() => (stop.dispatch as (name: string) => void)('click'))
  const events: ('ended' | 'off')[] = []
  let videoEl!: ReturnType<typeof fakeEl>
  let frame = 0
  setupBrowserEnv(t, {
    getUserMedia: async () => {
      const track = makeTrack()
      return { getVideoTracks: () => [track], getTracks: () => [track] }
    },
    onVideo: video => {
      videoEl = video
      video.currentTime = ++frame
      video.play = async () => {}
    }
  })

  let loadCalls = 0
  let brokenClosed = 0
  let failDetector = false
  let freshDetects = 0
  const face = mountCamera(host, async () => ({ ok: true, json: async () => ({ sensitivity: 1, inverted: {} }) }), ev => events.push(ev), {
    startupMs: 200,
    load: async () => {
      const idx = ++loadCalls
      if (idx === 1) {
        return {
          detectForVideo() {
            if (failDetector) throw Error('mediapipe graph failed')
            return faceDetection()
          },
          close() { brokenClosed++ }
        } as unknown as FaceLandmarker
      }
      return {
        detectForVideo() {
          freshDetects++
          return faceDetection()
        },
        close() {}
      } as unknown as FaceLandmarker
    }
  })

  await face.camera()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(status.textContent, '顔を追跡しています。')
  assert.equal(loadCalls, 1)

  // Trigger permanent detectForVideo failures across advancing frames -> must close & discard broken detector!
  failDetector = true
  for (let i = 0; i < 5; i++) {
    videoEl.currentTime = ++frame
    await new Promise(r => setTimeout(r, 45))
  }
  assert.equal(brokenClosed, 1, 'permanently failing cached detector must be closed and discarded')
  assert.equal(stop.hidden, true, 'camera must stop cleanly after permanent detector failure')
  // The camera was not disconnected, so the operator panel does not say that it was.
  assert.equal(events.at(-1), 'off')
  assert.match(String(status.textContent), /顔検出に連続して失敗したため、カメラを停止しました/)

  // Reopening camera must load a fresh detector (loadCalls === 2) and resume tracking cleanly.
  await face.camera()
  videoEl.currentTime = ++frame
  await new Promise(r => setTimeout(r, 50))
  assert.equal(loadCalls, 2, 'restart after detector failure must create a brand-new detector')
  assert(freshDetects > 0, 'fresh detector must resume tracking')
  assert.equal(status.textContent, '顔を追跡しています。')
  ;(stop.dispatch as (name: string) => void)('click')
})
