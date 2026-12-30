// npm run verify:tracking -- MODEL FACE.webm RESULT_DIR
// Runs the real MediaPipe detector in the control page against a synthetic face recording and checks rendered pixels on
// the output page (calibration, sensitivity, inversion, manual hold priority, face-loss return to idle, camera stop/unplug).
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect } from '../../dist/src/live.js'
import { choose, open, read, until } from '../../tools/browser.mjs'

const [model, recording, folder] = process.argv.slice(2)
if (!folder) throw Error('npm run verify:tracking -- MODEL FACE.webm RESULT_DIR')
await mkdir(folder, { recursive: true })
const poses = {
  neutral: 0.4, yawA: 1.2, yawB: 1.8, pitchA: 2.4, pitchB: 3, roll: 3.6, left: 4.2, right: 4.8, mouth: 5.4, absent: 6.3, reacquired: 7.1
}

function camera() {
  navigator.mediaDevices.getUserMedia = async constraints => {
    if (constraints.audio) throw Error('Only the camera may be opened.')
    const canvas = Object.assign(document.createElement('canvas'), { width: 480, height: 480 })
    const context = canvas.getContext('2d')
    setInterval(() => { if (window.picture) context.drawImage(window.picture, 0, 0) }, 33)
    const stream = canvas.captureStream(30)
    window.unplug = () => stream.getVideoTracks()[0].dispatchEvent(new Event('ended'))
    return stream
  }
}
function recorder() {
  window.load = async base64 => {
    const video = document.createElement('video')
    video.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: 'video/webm' }))
    await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(video.error) })
    window.show = async at => {
      video.currentTime = at
      await new Promise(resolve => { video.onseeked = resolve })
      window.picture = await createImageBitmap(video)
    }
  }
}

const session = await open()
const { live, post } = session
const joined = connect(live, { runtime: '.', models: '.' })
const result = { passed: false, poses: {} }
try {
  const output = await session.output()
  const desk = await session.desk({ init: camera })
  assert.equal(await choose(desk, model), '')
  await until(output, () => document.querySelector('canvas'))
  const { id, rig } = live.snapshot().actor.model
  assert.deepEqual(Object.keys(rig).sort(), ['leftEye', 'mouth', 'pitch', 'rightEye', 'roll', 'yaw'])
  const pose = () => live.snapshot().actor.pose
  const shown = async () => {
    const { revision } = live.snapshot()
    await until(output, revision => Number(document.querySelector('canvas').dataset.revision) >= revision, revision)
    return read(output)
  }
  // Measure motionless baseline in manual mode.
  await desk.getByRole('button', { name: '手動', exact: true }).dispatchEvent('click')
  for (const end = Date.now() + 5000; Object.keys(pose()).length && Date.now() < end;) await sleep(15)
  const still = await shown()

  const player = await session.page('about:blank')
  const recorded = (await readFile(recording)).toString('base64')
  await player.evaluate(recorder)
  await player.evaluate(base64 => window.load(base64), recorded)
  const pictures = {}
  for (const [name, at] of Object.entries(poses)) {
    pictures[name] = await player.evaluate(async at => {
      await window.show(at)
      const canvas = new OffscreenCanvas(window.picture.width, window.picture.height)
      canvas.getContext('2d').drawImage(window.picture, 0, 0)
      const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768))
      return btoa(binary)
    }, at)
  }
  await player.context().close()
  const show = name => desk.evaluate(async base64 => {
    window.picture = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))]))
  }, pictures[name])
  const says = text => until(desk, text => document.querySelector('#face-status').textContent.includes(text), text, 30000)
  const panel = desk.locator('#camera')

  const seen = []
  desk.on('request', request => { if (request.method() === 'POST') seen.push([new URL(request.url()).pathname, request.postData()?.length ?? 0]) })
  await show('neutral')
  await desk.getByRole('button', { name: 'カメラを開始' }).dispatchEvent('click')
  await says('顔を追跡しています')
  assert.equal(live.snapshot().mode, 'tracking')
  await sleep(400)
  await desk.locator('#neutral').dispatchEvent('click')
  await until(desk, () => document.querySelector('#neutral-status').textContent.includes('登録しました'))

  async function reach(name, test, label = name) {
    await show(name)
    const from = performance.now()
    let since, breaks = 0
    while (since === undefined || performance.now() - since < 400) {
      if (test(pose())) since ??= performance.now()
      else {
        if (since !== undefined) breaks++
        since = undefined
      }
      assert(performance.now() - from < 10000, `${label}, ${breaks} breaks, ${JSON.stringify(pose())}`)
      await sleep(20)
    }
    const reachedMs = since - from
    const values = pose()
    const picture = await shown()
    const png = await output.locator('canvas').evaluate(canvas => canvas.toDataURL())
    await writeFile(`${folder}/${label}.png`, Buffer.from(png.split(',')[1], 'base64'))
    let changed = 0
    for (let i = 0; i < still.pixels.length; i += 4) if (still.pixels.compare(picture.pixels, i, i + 4, i, i + 4)) changed++
    result.poses[label] = {
      reachedMs: Math.round(reachedMs), breaks, changed,
      values: Object.fromEntries(Object.entries(values).map(([part, { source, value }]) => [part, [source, Number(value.toFixed(3))]]))
    }
    return { changed, digest: picture.digest }
  }
  const share = (values, part) => {
    const { min, rest, max } = rig[part], value = values[part]?.source === 'tracking' ? values[part].value : NaN
    return value < rest ? (value - rest) / (rest - min) : (value - rest) / (max - rest)
  }
  const openness = (values, part) => (values[part]?.source === 'tracking' ? values[part].value - rig[part].min : NaN) / (rig[part].max - rig[part].min)
  const calm = (values, ...some) => some.every(part => Math.abs(share(values, part)) < 0.25)

  await reach('neutral', v => calm(v, 'yaw', 'pitch', 'roll') && openness(v, 'mouth') < 0.1 && openness(v, 'leftEye') > 0.85)
  for (const [name, test] of Object.entries({
    yawA: v => share(v, 'yaw') < -0.4 && calm(v, 'pitch', 'roll'),
    yawB: v => share(v, 'yaw') > 0.4 && calm(v, 'pitch', 'roll'),
    pitchA: v => share(v, 'pitch') > 0.4 && calm(v, 'yaw', 'roll'),
    pitchB: v => share(v, 'pitch') < -0.4 && calm(v, 'yaw', 'roll'),
    roll: v => share(v, 'roll') < -0.4 && calm(v, 'yaw', 'pitch'),
    left: v => openness(v, 'leftEye') < 0.3 && openness(v, 'rightEye') > 0.8,
    right: v => openness(v, 'rightEye') < 0.6 && openness(v, 'leftEye') > 0.8,
    mouth: v => openness(v, 'mouth') > 0.8 && calm(v, 'yaw', 'pitch', 'roll')
  })) assert((await reach(name, test)).changed > 100, name)

  // Inversion & sensitivity tuning from the UI flips yaw, mouth, and eyes cleanly and syncs to another control tab.
  await desk.locator('input[data-invert="yaw"]').click()
  await reach('yawA', v => share(v, 'yaw') > 0.4, 'yawA-inverted')
  await desk.locator('input[data-invert="mouth"]').click()
  await reach('neutral', v => openness(v, 'mouth') > 0.85, 'mouth-inverted-neutral')
  await reach('mouth', v => openness(v, 'mouth') < 0.15, 'mouth-inverted-open')
  await desk.locator('input[data-invert="leftEye"]').click()
  await reach('neutral', v => openness(v, 'leftEye') < 0.15, 'leftEye-inverted-neutral')
  await reach('left', v => openness(v, 'leftEye') > 0.7, 'leftEye-inverted-blink')

  const secondDesk = await session.desk()
  await until(secondDesk, () =>
    document.querySelector('input[data-invert="yaw"]').checked &&
    document.querySelector('input[data-invert="mouth"]').checked &&
    document.querySelector('input[data-invert="leftEye"]').checked)
  await secondDesk.context().close()

  await desk.locator('input[data-invert="leftEye"]').click()
  await desk.locator('input[data-invert="mouth"]').click()
  await desk.locator('input[data-invert="yaw"]').click()

  // Manual mouth hold stays fixed while remaining parts keep tracking; releasing resumes tracking.
  await post('/manual', { modelId: id, part: 'mouth', value: rig.mouth.min })
  await reach('mouth', v => v.mouth.source === 'manual' && v.mouth.value === rig.mouth.min && v.yaw?.source === 'tracking', 'mouth-held')
  await post('/manual', { modelId: id, part: 'mouth', value: null })
  await reach('mouth', v => openness(v, 'mouth') > 0.8, 'mouth-released')

  // Face loss returns smoothly from tracking to idle (no tracking sources left, idle breathing active, mouth untouched).
  const noTracking = v => v.mouth === undefined && Object.values(v).every(({ source }) => source === 'idle')
  await reach('absent', noTracking)
  await says('顔が見つかりません')
  await reach('reacquired', v => share(v, 'yaw') > 0.2 && openness(v, 'mouth') > 0.8)

  await desk.locator('#camera-stop').dispatchEvent('click')
  await says('カメラを停止しました')
  assert.match(await panel.innerText(), /停止中/)
  await reach('neutral', noTracking, 'stopped')
  // Switching to manual mode produces motionless still.digest.
  await desk.getByRole('button', { name: '手動', exact: true }).dispatchEvent('click')
  for (const end = Date.now() + 5000; Object.keys(pose()).length && Date.now() < end;) await sleep(15)
  assert.equal((await shown()).digest, still.digest)

  // Reopen camera and simulate device unplug.
  await desk.getByRole('button', { name: 'カメラを開始' }).dispatchEvent('click')
  await reach('yawB', v => share(v, 'yaw') > 0.4, 'started-again')
  await desk.evaluate(() => window.unplug())
  await says('カメラの接続が切れました')
  assert.match(await panel.innerText(), /接続が切れました/)
  await reach('yawB', noTracking, 'unplugged')

  // Only numeric channels/settings/mode leave the page; no video frame leaves the browser.
  const sent = seen.filter(([path]) => path === '/track')
  assert(sent.length > 50 && sent.every(([, length]) => length > 0 && length < 300))
  assert.deepEqual([...new Set(seen.map(([path]) => path))].sort(), ['/mode', '/track', '/track/neutral', '/track/tuning'])
  result.requests = sent.length
  assert.deepEqual(session.errors, [])
  result.passed = true
} finally {
  joined.close()
  await session.close()
  await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
}
