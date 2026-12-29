import assert from 'node:assert/strict'
import test from 'node:test'
import type { Rig } from '../src/contract.js'
import { channelsOf, faceBindings, readChannels, type FaceResult } from '../src/tracking/face.js'
import { createTracker, type Bindings } from '../src/tracking/tracker.js'

const calibration = { min: -4, rest: 2, max: 10 }
const yaw = { axis: { uuid: 1, name: 'Yaw', min: -8, rest: 2, max: 6 }, channel: 'y', calibration }
const pitch = { axis: { uuid: 2, name: 'Pitch', min: -12, rest: 0, max: 4 }, channel: 'x', calibration, inverted: true }
const leftEye = {
  axis: { uuid: 5, name: 'Left Eye', min: 0, rest: 0, max: 1 }, channel: 'left', calibration: { min: 0, rest: 1, max: 1 }, inverted: true
}
const mouth = { axis: { uuid: 4, name: 'Mouth', min: 0, rest: 1, max: 5 }, channel: 'jaw', calibration: { min: 0, rest: 0, max: 1 } }

function tracker(bindings: Bindings, timing = {}) {
  const made = createTracker(timing)
  made.bind(bindings)
  return made
}

test('非対称な校正と反転を、正面の両側で別々にモデルの実軸へ反映する', () => {
  const { update } = tracker({ yaw, pitch, leftEye, mouth: { ...mouth, neutral: 0 } }, { acquireMs: 0 })
  const at = (atMs: number, y: number, x: number, left: number, jaw: number) => update(atMs, { atMs, channels: { y, x, left, jaw } })
  assert.deepEqual(at(10, 2, 2, 1, 0), { mouth: 0, leftEye: 0, yaw: 2, pitch: 0 })
  assert.deepEqual(at(20, -1, 6, 0, 0.5), { mouth: 2.5, leftEye: 1, yaw: -3, pitch: -6 })
  assert.deepEqual(at(30, 6, -20, 0.5, 25), { mouth: 5, leftEye: 0.5, yaw: 4, pitch: 4 })
})

test('片側だけが途切れ、戻る途中から急変せず再取得する。0 も値として扱う', () => {
  const { update } = tracker({ yaw, leftEye }, { timeoutMs: 100, returnMs: 80, acquireMs: 40 })
  assert.equal(update(0, { atMs: 0, channels: { y: 10, left: 0 } }).yaw, 2)
  assert.equal(update(20).yaw, 4)
  assert.equal(update(40).yaw, 6)
  update(80, { atMs: 80, channels: { left: 0, y: NaN } })
  assert.equal(update(100).yaw, 6)
  assert.deepEqual(update(140), { leftEye: 1, yaw: 4 })
  assert.equal(update(140, { atMs: 140, channels: { y: -4 } }).yaw, 4)
  assert.equal(update(160).yaw, -2)
  assert.equal(update(180).yaw, -8)
  assert.deepEqual(update(320), {})
  // Halfway back through 0 is not the same as nothing.
  const through = tracker({ yaw: { ...yaw, axis: { ...yaw.axis, rest: 0 } } }, { timeoutMs: 100, returnMs: 100, acquireMs: 100 })
  through.update(0, { atMs: 0, channels: { y: -4 } }, { yaw: 4 })
  assert.equal(through.update(150, { atMs: 150, channels: { y: 10 } }, { yaw: 8 }).yaw, 0)
})

test('喪失からは追跡なしで見える値へ戻り、なければモデルの既定値へ戻る', () => {
  const { update } = tracker({ mouth }, { timeoutMs: 100, returnMs: 80, acquireMs: 0 })
  assert.equal(update(25, { atMs: 10, channels: { jaw: 1 } }, { mouth: 3 }).mouth, 5)
  assert.equal(update(150, undefined, { mouth: 3 }).mouth, 4)
  assert.equal(update(150).mouth, 3)
  assert.deepEqual(update(190, undefined, { mouth: 3 }), {})
})

test('古い・重複・未来の値で更新せず、時刻を巻き戻せない', () => {
  const { update } = tracker({ yaw }, { timeoutMs: 50, returnMs: 0, acquireMs: 0 })
  assert.equal(update(15, { atMs: 10, channels: { y: 10 } }).yaw, 6)
  for (const atMs of [9, 10, 25, -1, NaN, Infinity]) assert.equal(update(20, { atMs, channels: { y: -4 } }).yaw, 6)
  assert.throws(() => update(19), RangeError)
  assert.deepEqual(update(60), {})
  assert.deepEqual(update(80, { atMs: 30, channels: { y: 10 } }), {})
  assert.equal(update(80, { atMs: 80, channels: { y: -4 } }).yaw, -8)
})

test('再取得の途中でまた失うと、その時点の値から戻る', () => {
  const { update } = tracker({ yaw }, { timeoutMs: 20, returnMs: 40, acquireMs: 40 })
  update(0, { atMs: 0, channels: { y: 10 } })
  assert.equal(update(20).yaw, 4)
  assert.equal(update(40).yaw, 3)
  assert.deepEqual(update(60), {})
})

test('割当の差し替えは履歴だけを捨て、壊れた範囲は受け付けず前の割当を保つ', () => {
  const made = tracker({ yaw }, { acquireMs: 0 })
  made.update(10, { atMs: 10, channels: { y: 10 } })
  assert.throws(() => made.bind({ yaw: { ...yaw, calibration: { min: 6, rest: 6, max: 6 } } }), RangeError)
  assert.throws(() => made.bind({ yaw: { ...yaw, axis: { ...yaw.axis, rest: 9 } } }), RangeError)
  assert.equal(made.update(11).yaw, 6)
  made.bind({ yaw: { ...yaw, calibration: { min: 0, rest: 6, max: 8 } } })
  assert.deepEqual(made.update(12), {})
  assert.deepEqual(made.update(13, { atMs: 10, channels: { y: 8 } }), {})
  assert.equal(made.update(14, { atMs: 14, channels: { y: 8 } }).yaw, 6)
})

const axis = (uuid: number, name: string, min: number, rest: number, max: number) => ({ uuid, name, min, rest, max })
const rig: Rig = {
  mouth: axis(1, 'ParamMouthOpenY', 0, 0.4, 1), leftEye: axis(2, 'ParamEyeLOpen', 0, 1, 1), rightEye: axis(3, 'ParamEyeROpen', 0, 1, 1),
  yaw: axis(4, 'ParamAngleX', -30, 0, 30), pitch: axis(5, 'ParamAngleY', -30, 0, 30)
}

test('顔の割当は yaw だけそのまま、pitch と両目は反転し、正面の登録で中心を移す', () => {
  const channels = { yaw: 15, pitch: 10, roll: 5, eyeBlinkLeft: 0.5, eyeBlinkRight: 0, jawOpen: 0 }
  const plain = tracker(faceBindings(rig), { acquireMs: 0 }).update(0, { atMs: 0, channels })
  // The model has no roll. A closed mouth is the closed end of its axis and not its rest value.
  assert.deepEqual(plain, { mouth: 0, leftEye: 0, rightEye: 1, yaw: 15, pitch: -15 })
  const centred = tracker(faceBindings(rig, channels), { acquireMs: 0 }).update(0, { atMs: 0, channels })
  assert.deepEqual(centred, { mouth: 0, leftEye: 1, rightEye: 1, yaw: 0, pitch: 0 })
  // Even a neutral pose at the end of the range leaves room to move.
  faceBindings(rig, { jawOpen: 1, eyeBlinkLeft: 1 })
  tracker(faceBindings(rig, { jawOpen: 1, eyeBlinkLeft: 1 }))
})

test('知らない名前と範囲外の値を受け付けない', () => {
  assert.deepEqual(readChannels({ yaw: -20, jawOpen: 1 }), { yaw: -20, jawOpen: 1 })
  assert.deepEqual(readChannels({}), {})
  for (const input of [null, 1, 'yaw', { mouth: 1 }, { yaw: '1' }, { yaw: 181 }, { jawOpen: -0.1 }, { jawOpen: null }, { constructor: 1 }]) {
    assert.equal(readChannels(input), undefined)
  }
})

function faceResult({ yaw = 0, pitch = 0, roll = 0, scale = 1 }, scores: Record<string, number> = {}): FaceResult {
  const [y, x, z] = [yaw, pitch, roll].map(degrees => degrees * Math.PI / 180) as [number, number, number]
  const [cy, sy, cx, sx, cz, sz] = [Math.cos(y), Math.sin(y), Math.cos(x), Math.sin(x), Math.cos(z), Math.sin(z)]
  const rotation = [
    cy * cz + sy * sx * sz, cx * sz, -sy * cz + cy * sx * sz, 0,
    -cy * sz + sy * sx * cz, cx * cz, sy * sz + cy * sx * cz, 0,
    sy * cx, -sx, cy * cx, 0
  ].map(value => value * scale)
  return {
    faceLandmarks: [[{ x: 0, y: 0, z: 0 }]],
    faceBlendshapes: [{ categories: Object.entries(scores).map(([categoryName, score]) => ({ categoryName, score })) }],
    facialTransformationMatrixes: [{ rows: 4, columns: 4, data: [...rotation, 1, 2, -30, 1] }]
  }
}

test('MediaPipe の行列とスコアを角度、左右のまばたき、開口に変え、壊れた値と顔なしを除く', () => {
  const { yaw, pitch, roll, ...scores } = channelsOf(faceResult(
    { yaw: -20, pitch: 15, roll: 10, scale: 1.5 }, { eyeBlinkLeft: 0.25, eyeBlinkRight: 0, jawOpen: 1, mouthSmileLeft: 0.5 }))!
  assert.deepEqual(scores, { eyeBlinkLeft: 0.25, eyeBlinkRight: 0, jawOpen: 1 })
  for (const [actual, expected] of [[yaw, -20], [pitch, 15], [roll, 10]] as const) assert(Math.abs(actual! - expected) < 1e-9)
  const vertical = channelsOf(faceResult({ yaw: 30, pitch: 90 }))!
  assert(Math.abs(vertical.pitch! - 90) < 1e-5 && Math.abs(vertical.yaw! - 30) < 1e-9)
  assert.equal(vertical.roll, 0)

  assert.equal(channelsOf({ faceLandmarks: [], faceBlendshapes: [], facialTransformationMatrixes: [] }), undefined)
  const face = faceResult({}, { eyeBlinkLeft: NaN, eyeBlinkRight: 1.5, jawOpen: 0.5 })
  const matrix = face.facialTransformationMatrixes[0]!
  for (const broken of [{ ...matrix, rows: 3 }, { ...matrix, data: matrix.data.slice(1) },
    { ...matrix, data: matrix.data.map((value, i) => i === 9 ? NaN : value) }, { ...matrix, data: matrix.data.map(() => 0) }]) {
    assert.deepEqual(channelsOf({ ...face, facialTransformationMatrixes: [broken] }), { jawOpen: 0.5 })
  }
})
