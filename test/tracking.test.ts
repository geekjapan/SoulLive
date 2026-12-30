import assert from 'node:assert/strict'
import test from 'node:test'
import type { Rig } from '../src/contract.js'
import { createIdle } from '../src/performance/idle.js'
import { channelsOf, defaultTuning, faceBindings, readChannels, readTuning } from '../src/tracking/face.js'
import { createTracker } from '../src/tracking/tracker.js'

const rig: Rig = {
  mouth: { uuid: 1, name: 'ParamMouthOpenY', min: 0, max: 1, rest: 0 },
  leftEye: { uuid: 2, name: 'ParamEyeLOpen', min: 0, max: 1, rest: 1 },
  rightEye: { uuid: 3, name: 'ParamEyeROpen', min: 0, max: 1, rest: 1 },
  yaw: { uuid: 4, name: 'ParamAngleX', min: -30, max: 30, rest: 0 },
  pitch: { uuid: 5, name: 'ParamAngleY', min: -30, max: 30, rest: 0 },
  roll: { uuid: 6, name: 'ParamAngleZ', min: -30, max: 30, rest: 0 }
}

test('faceBindings はモデル固有の軸だけを割り当て、校正・感度・反転を部位別に適用する', () => {
  const minimal = faceBindings({ mouth: rig.mouth })
  assert.deepEqual(Object.keys(minimal), ['mouth'])

  const tracker = createTracker({ timeoutMs: 200, returnMs: 100, acquireMs: 0 })
  tracker.bind(faceBindings(rig, { yaw: 10, jawOpen: 0.1 }, { sensitivity: 2, inverted: { yaw: true } }))
  // At calibrated neutral (yaw=10, jawOpen=0.1), output is rest/closed.
  const atRest = tracker.update(10, { atMs: 10, channels: { yaw: 10, jawOpen: 0.1 } })
  assert.equal(atRest.yaw, 0)
  assert.equal(atRest.mouth, 0)
  // +15 deg from neutral=10 -> share=+0.5, sensitivity=2 -> +1.0, inverted yaw -> -30.
  const turned = tracker.update(20, { atMs: 20, channels: { yaw: 25, jawOpen: 0.4 } })
  assert.equal(turned.yaw, -30)
  assert(turned.mouth! > 0.8 && turned.mouth! <= 1)
})

test('createTracker は喪失時に timeoutMs 保持した後 returnMs かけて fallback へ自然復帰し、再取得も滑らかにつなぐ', () => {
  const tracker = createTracker({ timeoutMs: 200, returnMs: 100, acquireMs: 100 })
  tracker.bind(faceBindings(rig, {}, defaultTuning))
  // Acquire smoothly toward yaw=+30 from fallback yaw=0.
  const a0 = tracker.update(0, { atMs: 0, channels: { yaw: 30 } }, { yaw: 0 })
  assert.equal(a0.yaw, 0)
  const a50 = tracker.update(50, { atMs: 50, channels: { yaw: 30 } }, { yaw: 0 })
  assert(Math.abs(a50.yaw! - 15) < 0.01)
  const a100 = tracker.update(100, { atMs: 100, channels: { yaw: 30 } }, { yaw: 0 })
  assert(Math.abs(a100.yaw! - 30) < 0.01)
  // Still held up to sampleAtMs (100) + timeoutMs (200) = 300.
  assert(Math.abs(tracker.update(250, undefined, { yaw: 10 }).yaw! - 30) < 0.01)
  // Halfway through returnMs (at 350ms -> sinceLoss=50 -> 50% back to fallback=10 -> 20).
  assert(Math.abs(tracker.update(350, undefined, { yaw: 10 }).yaw! - 20) < 0.01)
  // After timeoutMs + returnMs (400ms), tracking clears completely.
  assert.equal(tracker.update(400, undefined, { yaw: 10 }).yaw, undefined)
})

test('readChannels と readTuning は不正な項目や範囲外の値を拒否する', () => {
  assert.deepEqual(readChannels({ yaw: 15, jawOpen: 0.5 }), { yaw: 15, jawOpen: 0.5 })
  for (const bad of [null, [], { unknown: 1 }, { jawOpen: 1.5 }, { jawOpen: -0.1 }, { yaw: 200 }, { yaw: Number.NaN }]) {
    assert.equal(readChannels(bad), undefined)
  }
  assert.deepEqual(readTuning({ sensitivity: 1.5, inverted: { yaw: true }, seq: 2, client: 'tab-1' }),
    { sensitivity: 1.5, inverted: { yaw: true }, seq: 2, client: 'tab-1' })
  assert.deepEqual(readTuning({}), {})
  for (const bad of [null, [], { sensitivity: 0.1 }, { sensitivity: 3 }, { extra: 1 }, { inverted: { nose: true } }, { inverted: { yaw: 1 } },
    { seq: 0 }, { seq: -1 }, { seq: 1.5 }, { seq: '1' }, { client: '' }, { client: 'a'.repeat(65) }, { client: 123 }]) {
    assert.equal(readTuning(bad), undefined)
  }
})

test('channelsOf は MediaPipe の顔検出結果から角度とまばたき・口を取り出し、顔なしを undefined にする', () => {
  assert.equal(channelsOf({ faceLandmarks: [], faceBlendshapes: [], facialTransformationMatrixes: [] }), undefined)
  // 30 deg yaw around Y in column-major 4x4 matrix.
  const rad = 30 * Math.PI / 180
  const c = Math.cos(rad), s = Math.sin(rad)
  const matrix = [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]
  const out = channelsOf({
    faceLandmarks: [[{ x: 0.5, y: 0.5 }]],
    faceBlendshapes: [{ categories: [{ categoryName: 'jawOpen', score: 0.4 }, { categoryName: 'eyeBlinkLeft', score: 0.8 }, { categoryName: 'other', score: 0.9 }] }],
    facialTransformationMatrixes: [{ rows: 4, columns: 4, data: matrix }]
  })
  assert(out)
  assert.equal(out.jawOpen, 0.4)
  assert.equal(out.eyeBlinkLeft, 0.8)
  assert(Math.abs(out.yaw! - 30) < 0.01)
  assert(Math.abs(out.pitch!) < 0.01)
  assert(Math.abs(out.roll!) < 0.01)
})

test('createIdle は呼吸と周期的な瞬きを生成し、口やモデルにない軸には触れない', () => {
  const idle = createIdle()
  const atBreath = idle.update(1000, rig)
  assert.equal(atBreath.mouth, undefined)
  assert(atBreath.pitch !== undefined && atBreath.pitch > 0)
  assert.equal(atBreath.leftEye, undefined)
  // At 3280 ms (peak of blink window 3200..3360 ms), both eyes close naturally.
  const atBlink = idle.update(3280, rig)
  assert.equal(atBlink.mouth, undefined)
  assert(atBlink.leftEye !== undefined && atBlink.leftEye < 0.2)
  assert(atBlink.rightEye !== undefined && atBlink.rightEye < 0.2)
  // After blink window (3500 ms), eyes return to unspecified (rest).
  const afterBlink = idle.update(3500, rig)
  assert.equal(afterBlink.leftEye, undefined)
  assert.equal(afterBlink.rightEye, undefined)
  // Minimal rig with only mouth receives empty idle output.
  assert.deepEqual(idle.update(3280, { mouth: rig.mouth }), {})
})

test('目と口を含む全6部位で通常・反転とも校正・感度・可動域の端点と中間値が正しく動く', () => {
  // Neutral calibration with non-zero rest scores and sensitivity checks across all 6 parts.
  const neutral = { yaw: 10, pitch: -5, roll: 5, jawOpen: 0.1, eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1 }
  // Normal (non-inverted)
  const normal = createTracker({ timeoutMs: 200, returnMs: 100, acquireMs: 0 })
  normal.bind(faceBindings(rig, neutral, { sensitivity: 1, inverted: {} }))
  const nLow = normal.update(10, { atMs: 10, channels: { yaw: 10, pitch: -5, roll: 5, jawOpen: 0.1, eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1 } })
  assert.equal(nLow.mouth, 0)
  assert.equal(nLow.leftEye, 1)
  assert.equal(nLow.rightEye, 1)
  // Midpoints: mouth max=0.7, rest=0.1 -> mid=0.4; eye max=0.5, rest=0.1 -> mid=0.3
  const nMid = normal.update(20, { atMs: 20, channels: { yaw: 25, pitch: 5, roll: 17.5, jawOpen: 0.4, eyeBlinkLeft: 0.3, eyeBlinkRight: 0.3 } })
  assert(Math.abs(nMid.yaw! - 15) < 0.01)
  assert(Math.abs(nMid.pitch! - (-15)) < 0.01)
  assert(Math.abs(nMid.roll! - (-15)) < 0.01)
  assert(Math.abs(nMid.mouth! - 0.5) < 0.01)
  assert(Math.abs(nMid.leftEye! - 0.5) < 0.01)
  assert(Math.abs(nMid.rightEye! - 0.5) < 0.01)
  const nHigh = normal.update(30, { atMs: 30, channels: { yaw: 40, pitch: 15, roll: 30, jawOpen: 0.7, eyeBlinkLeft: 0.5, eyeBlinkRight: 0.5 } })
  assert.equal(nHigh.mouth, 1)
  assert.equal(nHigh.leftEye, 0)
  assert.equal(nHigh.rightEye, 0)

  // Inverted on ALL 6 parts: mouth must traverse 1 -> 0.5 -> 0, both eyes 0 -> 0.5 -> 1 (not stuck at 0 / 1!).
  const inv = createTracker({ timeoutMs: 200, returnMs: 100, acquireMs: 0 })
  inv.bind(faceBindings(rig, neutral, {
    sensitivity: 1,
    inverted: { yaw: true, pitch: true, roll: true, mouth: true, leftEye: true, rightEye: true }
  }))
  const iLow = inv.update(10, { atMs: 10, channels: { yaw: 10, pitch: -5, roll: 5, jawOpen: 0.1, eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1 } })
  assert.equal(iLow.yaw, 0)
  assert.equal(iLow.pitch, 0)
  assert.equal(iLow.roll, 0)
  assert.equal(iLow.mouth, 1, 'inverted mouth at neutral must be open (1), not stuck closed (0)')
  assert.equal(iLow.leftEye, 0, 'inverted leftEye at neutral must be closed (0), not stuck open (1)')
  assert.equal(iLow.rightEye, 0, 'inverted rightEye at neutral must be closed (0), not stuck open (1)')

  const iMid = inv.update(20, { atMs: 20, channels: { yaw: 25, pitch: 5, roll: 17.5, jawOpen: 0.4, eyeBlinkLeft: 0.3, eyeBlinkRight: 0.3 } })
  assert(Math.abs(iMid.yaw! - (-15)) < 0.01)
  assert(Math.abs(iMid.pitch! - 15) < 0.01)
  assert(Math.abs(iMid.roll! - 15) < 0.01)
  assert(Math.abs(iMid.mouth! - 0.5) < 0.01, `inverted mouth midpoint expected 0.5, got ${iMid.mouth}`)
  assert(Math.abs(iMid.leftEye! - 0.5) < 0.01, `inverted leftEye midpoint expected 0.5, got ${iMid.leftEye}`)
  assert(Math.abs(iMid.rightEye! - 0.5) < 0.01, `inverted rightEye midpoint expected 0.5, got ${iMid.rightEye}`)

  const iHigh = inv.update(30, { atMs: 30, channels: { yaw: 40, pitch: 15, roll: 30, jawOpen: 0.7, eyeBlinkLeft: 0.5, eyeBlinkRight: 0.5 } })
  assert.equal(iHigh.yaw, -30)
  assert.equal(iHigh.pitch, 30)
  assert.equal(iHigh.roll, 30)
  assert.equal(iHigh.mouth, 0, `inverted mouth high endpoint expected 0, got ${iHigh.mouth}`)
  assert.equal(iHigh.leftEye, 1, `inverted leftEye high endpoint expected 1, got ${iHigh.leftEye}`)
  assert.equal(iHigh.rightEye, 1, `inverted rightEye high endpoint expected 1, got ${iHigh.rightEye}`)

  // Sensitivity scaling with inverted eyes and mouth (0.5 and 2.0) + raw below calibrated rest clamps cleanly.
  const scaled = createTracker({ timeoutMs: 200, returnMs: 100, acquireMs: 0 })
  scaled.bind(faceBindings(rig, neutral, { sensitivity: 2, inverted: { mouth: true, leftEye: true, rightEye: true } }))
  const sBelow = scaled.update(10, { atMs: 10, channels: { jawOpen: 0, eyeBlinkLeft: 0, eyeBlinkRight: 0 } })
  assert.equal(sBelow.mouth, 1)
  assert.equal(sBelow.leftEye, 0)
  assert.equal(sBelow.rightEye, 0)
  const sHalf = scaled.update(20, { atMs: 20, channels: { jawOpen: 0.4, eyeBlinkLeft: 0.3, eyeBlinkRight: 0.3 } })
  assert(Math.abs(sHalf.mouth! - 0) < 1e-9)
  assert(Math.abs(sHalf.leftEye! - 1) < 1e-9)
  assert(Math.abs(sHalf.rightEye! - 1) < 1e-9)
})

test('tracker.bind(..., true) は既存追跡を保ったまま再評価し、clear() は即座に追跡姿勢を消す', () => {
  const tracker = createTracker({ timeoutMs: 500, returnMs: 250, acquireMs: 0 })
  tracker.bind(faceBindings(rig, {}, defaultTuning))
  const first = tracker.update(10, { atMs: 10, channels: { yaw: 15, jawOpen: 0.7 } })
  assert.equal(first.yaw, 15)
  assert.equal(first.mouth, 1)
  // Rebind with keepTracks=true (calibration/tuning change) must NOT drop active tracking before next frame.
  tracker.bind(faceBindings(rig, {}, { sensitivity: 1, inverted: { yaw: true, mouth: true } }), true)
  const kept = tracker.update(20)
  assert.equal(kept.yaw, -15, `expected kept inverted yaw -15, got ${kept.yaw}`)
  assert.equal(kept.mouth, 0, `expected kept inverted mouth 0, got ${kept.mouth}`)
  // clear() drops active tracking immediately without waiting timeoutMs + returnMs.
  tracker.clear()
  assert.deepEqual(tracker.update(30), {})
})
