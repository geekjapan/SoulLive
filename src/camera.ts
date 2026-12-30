import type { FaceLandmarker } from '@mediapipe/tasks-vision'
import type { Part } from './contract.js'
import { channelsOf } from './tracking/face.js'
import type { Channels } from './tracking/tracker.js'

const frameMs = 1000 / 30
/** The neutral pose is averaged over recent frames so one jittery sample does not skew calibration. */
const neutralFrames = 6
const neutralMs = 2000
/** Two frames of this length still arrive before the service treats the face as lost. */
const slowMs = 240
const missing = '顔追跡のファイルがありません。端末で npm run face を実行し、SoulLive を起動し直してください。'

async function load(): Promise<FaceLandmarker> {
  if (!(await fetch('/mediapipe/face_landmarker.task', { method: 'GET' })).ok) throw Error(missing)
  const bundle: string = '/mediapipe/vision_bundle.mjs'
  const { FaceLandmarker, FilesetResolver } = await import(bundle) as typeof import('@mediapipe/tasks-vision')
  return FaceLandmarker.createFromOptions(await FilesetResolver.forVisionTasks('/mediapipe/wasm'), {
    baseOptions: { modelAssetPath: '/mediapipe/face_landmarker.task', delegate: 'CPU' },
    runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true
  })
}

/**
 * Face tracking section of the control page. Video frames never leave the browser: only six numeric channels per frame
 * go to the local service. `closed` reports when the camera stops, either by the operator or by device loss.
 */
export function mountCamera(host: HTMLElement, ask: (path: string, body: BodyInit) => Promise<unknown>, closed: (event: 'ended' | 'off') => void) {
  const status = host.querySelector('#face-status')!
  const neutral = host.querySelector<HTMLButtonElement>('#neutral')!
  const stop = host.querySelector<HTMLButtonElement>('#camera-stop')!
  const sensitivity = host.querySelector<HTMLInputElement>('#track-sensitivity')
  const sensitivityValue = host.querySelector<HTMLElement>('#track-sensitivity-value')
  const invertBoxes = [...host.querySelectorAll<HTMLInputElement>('input[data-invert]')]
  let landmarker: Promise<FaceLandmarker> | undefined
  let close: ((event: 'ended' | 'off') => void) | undefined
  let recent: { at: number, channels: Channels }[] = []
  const say = (text: string) => { if (status.textContent !== text) status.textContent = text }

  async function sendTuning() {
    const inverted: Partial<Record<Part, boolean>> = {}
    for (const box of invertBoxes) {
      const part = box.dataset.invert as Part | undefined
      if (part) inverted[part] = box.checked
    }
    const value = sensitivity ? Number(sensitivity.value) : 1
    if (sensitivityValue) sensitivityValue.textContent = value.toFixed(1)
    try {
      await ask('/track/tuning', JSON.stringify({ sensitivity: value, inverted }))
    } catch (error) {
      const result = host.querySelector('#neutral-status')
      if (result) result.textContent = error instanceof Error ? error.message : '感度・反転を反映できませんでした。'
    }
  }
  if (sensitivity) sensitivity.oninput = () => void sendTuning()
  for (const box of invertBoxes) box.onchange = () => void sendTuning()

  async function camera() {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false })
    const [track] = stream.getVideoTracks()
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = stream
    let open = true
    function release() {
      open = false
      for (const item of stream.getTracks()) item.stop()
      video.srcObject = null
      neutral.disabled = stop.hidden = true
      recent = []
    }
    let detector: FaceLandmarker
    try {
      say('顔追跡を準備しています…')
      await video.play()
      landmarker ??= load()
      landmarker.catch(() => { landmarker = undefined })
      detector = await landmarker
      if (track!.readyState === 'ended') throw Error('カメラの接続が切れました。')
    } catch (error) {
      release()
      say(error instanceof Error && error.message === missing ? missing : '顔追跡を開始できません。')
      throw error
    }
    close = event => {
      if (!open) return
      release()
      say(event === 'off' ? 'カメラを停止しました。' : 'カメラの接続が切れました。')
      closed(event)
    }
    track!.onended = () => close!('ended')
    neutral.disabled = stop.hidden = false

    let last = -1
    let slow = 0
    async function follow() {
      const at = performance.now()
      if (!open) return
      try {
        // An unchanged video timestamp does not prove the face is still present.
        if (video.currentTime !== last) {
          last = video.currentTime
          const channels = channelsOf(detector.detectForVideo(video, at))
          recent = recent.filter(sample => at - sample.at < neutralMs).slice(1 - neutralFrames)
          if (channels) {
            recent.push({ at, channels })
            await ask('/track', JSON.stringify({ channels, ageMs: performance.now() - at }))
          }
          slow = performance.now() - at > slowMs ? slow + 1 : 0
          if (open) say(!channels ? '顔が見つかりません。' : slow > 2 ? '顔の検出が遅く、動きが途切れます。ほかの重い処理を減らしてください。'
            : '顔を追跡しています。')
        }
      } catch (error) {
        console.error('顔を追跡できません。', error)
        if (open) say('顔の動きを送れません。接続とモデルを確認してください。')
      }
      setTimeout(follow, Math.max(0, at + frameMs - performance.now()))
    }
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
  return { camera }
}
