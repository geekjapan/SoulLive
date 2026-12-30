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
