import type { FaceLandmarker } from '@mediapipe/tasks-vision'
import type { Part } from './contract.js'
import { channelsOf, type FaceTuning } from './tracking/face.js'
import type { Channels } from './tracking/tracker.js'

const frameMs = 1000 / 30
/** The neutral pose is averaged over recent frames so one jittery sample does not skew calibration. */
const neutralFrames = 6
const neutralMs = 2000
/** Two frames of this length still arrive before the service treats the face as lost. */
const slowMs = 240
/** Startup operations after camera permission (video.play and model/WASM load) must settle within this limit. */
const defaultStartupMs = 15000
/** An unchanged video timestamp past this limit indicates a stalled video feed rather than active tracking. */
const defaultStallMs = 600
/** Background tabs throttle timers beyond the tracker timeout (500 ms). */
const backgroundGapMs = 500
const missing = '顔追跡のファイルがありません。端末で npm run face を実行し、SoulLive を起動し直してください。'
const timedOut = '顔追跡の準備が時間内に終わりませんでした。もう一度お試しください。'
const stalledText = 'カメラの映像が止まっています。映像が再開すると追跡を再開します。'
const hiddenText = '操作画面が背面にあり、顔追跡が途切れる場合があります。前面に戻すと再開します。'

async function loadDefault(): Promise<FaceLandmarker> {
  if (!(await fetch('/mediapipe/face_landmarker.task', { method: 'GET' })).ok) throw Error(missing)
  const bundle: string = '/mediapipe/vision_bundle.mjs'
  const { FaceLandmarker, FilesetResolver } = await import(bundle) as typeof import('@mediapipe/tasks-vision')
  return FaceLandmarker.createFromOptions(await FilesetResolver.forVisionTasks('/mediapipe/wasm'), {
    baseOptions: { modelAssetPath: '/mediapipe/face_landmarker.task', delegate: 'CPU' },
    runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true
  })
}

export interface CameraOptions {
  startupMs?: number
  stallMs?: number
  load?: () => Promise<FaceLandmarker>
}

function closeDetector(detector: FaceLandmarker | undefined) {
  try {
    detector?.close?.()
  } catch {}
}

/**
 * Face tracking section of the control page. Video frames never leave the browser: only six numeric channels per frame
 * go to the local service. `closed` reports when the camera stops, either by the operator or by device loss.
 */
export function mountCamera(
  host: HTMLElement,
  ask: (path: string, body: BodyInit) => Promise<unknown>,
  closed: (event: 'ended' | 'off') => void,
  options: CameraOptions = {}
) {
  const startupMs = options.startupMs ?? defaultStartupMs
  const stallMs = options.stallMs ?? defaultStallMs
  const loadDetector = options.load ?? loadDefault
  const status = host.querySelector('#face-status')!
  const neutral = host.querySelector<HTMLButtonElement>('#neutral')!
  const stop = host.querySelector<HTMLButtonElement>('#camera-stop')!
  const sensitivity = host.querySelector<HTMLInputElement>('#track-sensitivity')
  const sensitivityValue = host.querySelector<HTMLElement>('#track-sensitivity-value')
  const invertBoxes = [...host.querySelectorAll<HTMLInputElement>('input[data-invert]')]
  const clientId = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  let cachedDetector: FaceLandmarker | undefined
  let loadingDetector: Promise<FaceLandmarker> | undefined
  let close: ((event: 'ended' | 'off') => void) | undefined
  let currentAttempt = 0
  let recent: { at: number, channels: Channels }[] = []
  const say = (text: string) => { if (status.textContent !== text) status.textContent = text }

  let tuningSeq = 0
  let pendingSensitivity: number | undefined
  let pendingInverted: Partial<Record<Part, boolean>> = {}
  let sendingTuning = false
  let inFlightSensitivity = false
  const inFlightInverted = new Set<Part>()

  function applyTuning(remote: Partial<FaceTuning> | undefined) {
    if (!remote) return
    if (typeof remote.sensitivity === 'number' && pendingSensitivity === undefined && !inFlightSensitivity) {
      if (sensitivity) sensitivity.value = String(remote.sensitivity)
      if (sensitivityValue) sensitivityValue.textContent = remote.sensitivity.toFixed(1)
    }
    if (remote.inverted) {
      for (const box of invertBoxes) {
        const part = box.dataset.invert as Part | undefined
        if (!part || pendingInverted[part] !== undefined || inFlightInverted.has(part)) continue
        box.checked = Boolean(remote.inverted[part])
      }
    }
  }

  async function readTuningResponse(res: unknown) {
    if (res && typeof (res as Response).json === 'function') {
      try {
        const data = await (res as Response).json()
        if (data && typeof data === 'object') applyTuning(data as Partial<FaceTuning>)
      } catch {}
    }
  }

  async function flushTuning() {
    if (sendingTuning) return
    sendingTuning = true
    try {
      while (pendingSensitivity !== undefined || Object.keys(pendingInverted).length > 0) {
        const patch: { client: string, seq: number, sensitivity?: number, inverted?: Partial<Record<Part, boolean>> } = {
          client: clientId,
          seq: ++tuningSeq
        }
        if (pendingSensitivity !== undefined) {
          patch.sensitivity = pendingSensitivity
          pendingSensitivity = undefined
          inFlightSensitivity = true
        }
        const entries = Object.entries(pendingInverted) as [Part, boolean][]
        if (entries.length > 0) {
          patch.inverted = Object.fromEntries(entries)
          pendingInverted = {}
          for (const [part] of entries) inFlightInverted.add(part)
        }
        try {
          const res = await ask('/track/tuning', JSON.stringify(patch))
          inFlightSensitivity = false
          inFlightInverted.clear()
          await readTuningResponse(res)
        } catch (error) {
          inFlightSensitivity = false
          inFlightInverted.clear()
          const result = host.querySelector('#neutral-status')
          if (result) result.textContent = error instanceof Error ? error.message : '感度・反転を反映できませんでした。'
        }
      }
    } finally {
      sendingTuning = false
    }
  }

  async function syncTuning() {
    const res = await ask('/track/tuning', '{}')
    await readTuningResponse(res)
  }

  if (sensitivity) {
    sensitivity.oninput = () => {
      const value = Number(sensitivity.value)
      if (sensitivityValue) sensitivityValue.textContent = value.toFixed(1)
      pendingSensitivity = value
      void flushTuning()
    }
  }
  for (const box of invertBoxes) {
    box.onchange = () => {
      const part = box.dataset.invert as Part | undefined
      if (!part) return
      pendingInverted[part] = box.checked
      void flushTuning()
    }
  }

  async function camera() {
    const attempt = ++currentAttempt
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false })
    if (attempt !== currentAttempt) {
      for (const item of stream.getTracks()) item.stop()
      throw Error('顔追跡を開始できません。')
    }
    const [track] = stream.getVideoTracks()
    if (!track) {
      for (const item of stream.getTracks()) item.stop()
      throw Error('カメラの映像を取得できません。')
    }
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = stream

    let open = true
    let ready = false
    let followTimer: ReturnType<typeof setTimeout> | undefined
    let startupTimer: ReturnType<typeof setTimeout> | undefined
    let abortStartup: ((error: Error) => void) | undefined
    let running = false
    let last = -1
    let lastFrameAt = performance.now()
    let lastTickAt = lastFrameAt
    let slow = 0
    let onVisibility = () => {}

    function release() {
      open = false
      clearTimeout(followTimer)
      followTimer = undefined
      clearTimeout(startupTimer)
      startupTimer = undefined
      if (track!.onended === onTrackEnded) track!.onended = null
      track!.removeEventListener('ended', onTrackEnded)
      document.removeEventListener?.('visibilitychange', onVisibility)
      for (const item of stream.getTracks()) item.stop()
      video.srcObject = null
      neutral.disabled = stop.hidden = true
      recent = []
      if (close === stopThis) close = undefined
    }

    const stopThis = (event: 'ended' | 'off') => {
      if (!open) return
      release()
      const reason = event === 'off' ? 'カメラを停止しました。' : 'カメラの接続が切れました。'
      say(reason)
      closed(event)
      if (!ready) abortStartup?.(Error(reason))
    }
    const onTrackEnded = () => stopThis('ended')
    close = stopThis
    track.onended = onTrackEnded
    track.addEventListener('ended', onTrackEnded)
    stop.hidden = false
    neutral.disabled = true

    if (track.readyState === 'ended') {
      stopThis('ended')
      throw Error('カメラの接続が切れました。')
    }

    const startupGuard = new Promise<never>((_, reject) => {
      abortStartup = reject
      startupTimer = setTimeout(() => reject(Error(timedOut)), startupMs)
    })

    let detector: FaceLandmarker
    let myLoad: Promise<FaceLandmarker> | undefined
    try {
      say('顔追跡を準備しています…')
      await Promise.race([video.play(), startupGuard])
      if (!open || attempt !== currentAttempt) throw Error('カメラを停止しました。')
      if (cachedDetector) {
        detector = cachedDetector
      } else {
        myLoad = loadingDetector ??= loadDetector()
        const currentLoad = myLoad
        currentLoad.then(loaded => {
          if (loadingDetector === currentLoad) {
            cachedDetector = loaded
            loadingDetector = undefined
          } else if (loaded !== cachedDetector) {
            closeDetector(loaded)
          }
        }, () => {
          if (loadingDetector === currentLoad) loadingDetector = undefined
        })
        detector = await Promise.race([currentLoad, startupGuard])
      }
      if (!open || attempt !== currentAttempt) throw Error('カメラを停止しました。')
      if ((track.readyState as MediaStreamTrackState) === 'ended') {
        stopThis('ended')
        throw Error('カメラの接続が切れました。')
      }
    } catch (error) {
      clearTimeout(startupTimer)
      startupTimer = undefined
      if (myLoad && loadingDetector === myLoad) loadingDetector = undefined
      if (open) {
        release()
        say(error instanceof Error && (error.message === missing || error.message === timedOut) ? error.message : '顔追跡を開始できません。')
      }
      throw error
    }

    clearTimeout(startupTimer)
    startupTimer = undefined
    ready = true
    neutral.disabled = false
    lastFrameAt = lastTickAt = performance.now()

    async function follow() {
      if (!open || running || attempt !== currentAttempt) return
      running = true
      const at = performance.now()
      const gap = at - lastTickAt
      lastTickAt = at
      try {
        const hidden = Boolean(document.hidden)
        if (hidden && gap >= backgroundGapMs) {
          recent = []
          say(hiddenText)
        }
        // An unchanged video timestamp does not prove the face is still present.
        if (video.currentTime !== last) {
          last = video.currentTime
          lastFrameAt = at
          const channels = channelsOf(detector.detectForVideo(video, at))
          recent = recent.filter(sample => at - sample.at < neutralMs).slice(1 - neutralFrames)
          if (channels) {
            recent.push({ at, channels })
            await ask('/track', JSON.stringify({ channels, ageMs: performance.now() - at }))
          }
          slow = performance.now() - at > slowMs ? slow + 1 : 0
          if (open && attempt === currentAttempt) {
            say(hidden ? hiddenText : !channels ? '顔が見つかりません。'
              : slow > 2 ? '顔の検出が遅く、動きが途切れます。ほかの重い処理を減らしてください。'
              : '顔を追跡しています。')
          }
        } else if (!hidden && at - lastFrameAt >= stallMs) {
          recent = []
          slow = 0
          if (open && attempt === currentAttempt) say(stalledText)
        }
      } catch (error) {
        console.error('顔を追跡できません。', error)
        if (open && attempt === currentAttempt) say('顔の動きを送れません。接続とモデルを確認してください。')
      } finally {
        running = false
        if (open && attempt === currentAttempt) {
          followTimer = setTimeout(follow, Math.max(0, at + frameMs - performance.now()))
        }
      }
    }

    onVisibility = () => {
      if (!open || attempt !== currentAttempt) return
      if (document.hidden) {
        recent = []
        say(hiddenText)
      } else {
        clearTimeout(followTimer)
        followTimer = undefined
        lastFrameAt = lastTickAt = performance.now()
        void follow()
      }
    }
    document.addEventListener?.('visibilitychange', onVisibility)
    void follow()
  }

  neutral.onclick = async () => {
    const sums: Record<string, number[]> = {}
    for (const { channels } of recent) for (const [name, value] of Object.entries(channels)) (sums[name] ??= []).push(value!)
    const mean = Object.fromEntries(Object.entries(sums).map(([name, all]) => [name, all.reduce((a, b) => a + b, 0) / all.length]))
    const result = host.querySelector('#neutral-status')!
    if (recent.length < 3) {
      result.textContent = '顔が見つからないため、登録できません。'
      return
    }
    try {
      await ask('/track/neutral', JSON.stringify({ channels: mean }))
      result.textContent = '今の顔を正面として登録しました。'
    } catch (error) {
      result.textContent = error instanceof Error ? error.message : '登録できませんでした。'
    }
  }
  stop.onclick = () => close?.('off')
  return { camera, applyTuning, syncTuning }
}
