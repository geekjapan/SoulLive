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
