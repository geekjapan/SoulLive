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
  assert.deepEqual(readTuning({ sensitivity: 1.5, inverted: { yaw: true } }), { sensitivity: 1.5, inverted: { yaw: true } })
  for (const bad of [null, [], { sensitivity: 0.1 }, { sensitivity: 3 }, { extra: 1 }, { inverted: { nose: true } }, { inverted: { yaw: 1 } }]) {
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
