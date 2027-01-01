import assert from 'node:assert/strict'
import test from 'node:test'
import type { Rig } from '../src/contract.js'
import { createActor } from '../src/performance/act.js'

const rig: Rig = {
  mouth: { uuid: 1, name: 'ParamMouthOpenY', min: 0, max: 1, rest: 0 },
  leftEye: { uuid: 2, name: 'ParamEyeLOpen', min: 0, max: 1, rest: 1 },
  rightEye: { uuid: 3, name: 'ParamEyeROpen', min: 0, max: 1, rest: 1 },
  yaw: { uuid: 4, name: 'ParamAngleX', min: -30, max: 30, rest: 0 },
  pitch: { uuid: 5, name: 'ParamAngleY', min: -30, max: 30, rest: 0 },
  roll: { uuid: 6, name: 'ParamAngleZ', min: -30, max: 30, rest: 0 }
}

test('会話演技は発話中に25 msで目標との差を減らし、発話がない間は90 msで静止へ戻る', () => {
  const actor = createActor()
  const expectNear = (got: number | undefined, expected: number) =>
    assert(got !== undefined && Math.abs(got - expected) < 1e-9, `roll ${got}, expected ${expected}`)
  const smile = { expression: 'smile', gaze: 'center', gesture: 'none' } as const
  const targetRoll = 4.5
  assert.deepEqual(actor.update(0, rig), {})
  const at25 = targetRoll * (1 - Math.exp(-1))
  expectNear(actor.update(25, rig, { performance: smile, positionMs: 0 }).roll, at25)
  expectNear(actor.update(115, rig).roll, at25 * Math.exp(-1))
  actor.update(1015, rig)
  assert.deepEqual(actor.update(1031, rig), {})
})

test('createActor は許可済み表情・視線・動作をモデル実軸へ変換し、口には触れず、終了・停止で残留しない', () => {
  const actor = createActor()
  // Rest produces empty values.
  assert.deepEqual(actor.update(0, rig), {})

  // Smile + left gaze + tilt move eyes, yaw, and roll smoothly without touching mouth.
  let out = {} as ReturnType<typeof actor.update>
  for (let t = 16; t <= 600; t += 16) {
    out = actor.update(t, rig, { performance: { expression: 'smile', gaze: 'left', gesture: 'tilt' }, positionMs: t })
  }
  assert.equal(out.mouth, undefined)
  assert(out.leftEye !== undefined && out.leftEye < 0.85)
  assert(out.rightEye !== undefined && out.rightEye < 0.85)
  assert(out.yaw !== undefined && out.yaw < -10)
  assert(out.roll !== undefined && out.roll > 10)

  // Ending the utterance eases smoothly back to empty (no residue).
  for (let t = 616; t <= 1600; t += 16) out = actor.update(t, rig, undefined)
  assert.deepEqual(out, {})

  // Nod and shake oscillate over beatMs and stop after 1000 ms.
  const actor2 = createActor()
  actor2.update(0, rig)
  const nodPeak = actor2.update(125, rig, { performance: { expression: 'neutral', gaze: 'center', gesture: 'nod' }, positionMs: 125 })
  assert(nodPeak.pitch !== undefined && nodPeak.pitch < -5)
  let afterBeat = nodPeak
  for (let t = 1000; t <= 2000; t += 16) {
    afterBeat = actor2.update(t, rig, { performance: { expression: 'neutral', gaze: 'center', gesture: 'nod' }, positionMs: t })
  }
  assert.deepEqual(afterBeat, {})

  // reset() clears immediately on emergency stop.
  actor2.update(2016, rig, { performance: { expression: 'sad', gaze: 'right', gesture: 'none' }, positionMs: 100 })
  actor2.reset()
  assert.deepEqual(actor2.update(2032, rig, undefined), {})

  // Missing axes on a minimal rig are omitted cleanly.
  const minimal: Rig = { mouth: rig.mouth }
  assert.deepEqual(actor2.update(2048, minimal, { performance: { expression: 'smile', gaze: 'left', gesture: 'tilt' }, positionMs: 100 }), {})
})

test('createActor の wave は実際に動き、left/right の画面視点と境界クランプ・非対称軸・時刻境界を正しく扱う', () => {
  // 1. wave gesture visibly animates roll and pitch during 0..1000ms and settles to {} after beatMs.
  const actor = createActor()
  actor.update(0, rig)
  const wavePeak = actor.update(125, rig, { performance: { expression: 'neutral', gaze: 'center', gesture: 'wave' }, positionMs: 125 })
  assert(wavePeak.roll !== undefined && Math.abs(wavePeak.roll) > 3, `wave must animate roll, got ${JSON.stringify(wavePeak)}`)
  assert(wavePeak.pitch !== undefined && wavePeak.pitch > 0.5, `wave must animate pitch, got ${JSON.stringify(wavePeak)}`)
  assert.equal(wavePeak.mouth, undefined)
  let waveAfter = wavePeak
  for (let t = 1000; t <= 2000; t += 16) {
    waveAfter = actor.update(t, rig, { performance: { expression: 'neutral', gaze: 'center', gesture: 'wave' }, positionMs: t })
  }
  assert.deepEqual(waveAfter, {})

  // 2. Gaze left/right uses screen/viewer perspective matching ParamAngleX: left -> yaw < rest, right -> yaw > rest.
  const gazeActor = createActor()
  let leftPose = {} as ReturnType<typeof gazeActor.update>
  for (let t = 0; t <= 600; t += 16) {
    leftPose = gazeActor.update(t, rig, { performance: { expression: 'neutral', gaze: 'left', gesture: 'none' }, positionMs: t })
  }
  assert(leftPose.yaw !== undefined && leftPose.yaw < rig.yaw!.rest, 'gaze left must turn yaw negative (screen left)')
  let rightPose = {} as ReturnType<typeof gazeActor.update>
  for (let t = 616; t <= 1400; t += 16) {
    rightPose = gazeActor.update(t, rig, { performance: { expression: 'neutral', gaze: 'right', gesture: 'none' }, positionMs: t - 616 })
  }
  assert(rightPose.yaw !== undefined && rightPose.yaw > rig.yaw!.rest, 'gaze right must turn yaw positive (screen right)')

  // 3. Combined shares exceeding [-1, 1] clamp strictly within asymmetric [min, max], and negative/backward times stay safe.
  const asymRig: Rig = {
    mouth: rig.mouth,
    leftEye: rig.leftEye,
    rightEye: rig.rightEye,
    yaw: { uuid: 4, name: 'ParamAngleX', min: -10, max: 30, rest: 0 },
    pitch: { uuid: 5, name: 'ParamAngleY', min: -10, max: 30, rest: 0 },
    roll: rig.roll
  }
  const clampActor = createActor()
  let clamped = {} as ReturnType<typeof clampActor.update>
  // sad (-0.4) + down (-0.4) + nod (-0.6) = -1.4 -> clamped to -1.0 -> min (-10).
  for (let t = 0; t <= 800; t += 16) {
    clamped = clampActor.update(t, asymRig, { performance: { expression: 'sad', gaze: 'down', gesture: 'nod' }, positionMs: 125 })
  }
  assert(clamped.pitch !== undefined && clamped.pitch >= asymRig.pitch!.min && Math.abs(clamped.pitch - asymRig.pitch!.min) < 0.1)
  // Negative positionMs and backward atMs must produce finite in-range values.
  const safe = clampActor.update(100, asymRig, { performance: { expression: 'surprised', gaze: 'up', gesture: 'wave' }, positionMs: -50 })
  for (const val of Object.values(safe)) assert(Number.isFinite(val))
})

test('演技の連続発話は直前の余韻を別に保ち、中立・演技付きの次発話に混ぜない', () => {
  const active = (utteranceId: string, gaze: 'left' | 'right' | 'center') => ({
    utteranceId, epoch: 1, positionMs: 0,
    performance: { expression: 'neutral', gesture: 'none', gaze } as const
  })
  for (const gaze of ['center', 'left'] as const) {
    const actor = createActor(), single = createActor()
    actor.updateSpeech(0, rig, active('a', 'right'))
    actor.updateSpeech(80, rig, active('a', 'right'))
    single.updateSpeech(80, rig)
    const b = actor.updateSpeech(100, rig, active('b', gaze))
    assert.equal(b.carry?.utteranceId, 'a')
    assert.deepEqual(b.carry?.own, single.updateSpeech(100, rig, active('b', gaze)).values)
    assert((b.carry?.prior.yaw ?? 0) > rig.yaw!.rest)
    const c = actor.updateSpeech(120, rig, active('c', 'center'))
    assert.equal(c.carry?.utteranceId, gaze === 'center' ? undefined : 'b')
    assert.equal(c.carry?.prior.yaw === undefined || c.carry.prior.yaw < rig.yaw!.rest, true)
    actor.reset()
    assert.deepEqual(actor.updateSpeech(140, rig), { values: {} })
  }
})
