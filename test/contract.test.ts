import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptsSpeech, defaultScene, receiveSpeech, resolvePart, syncSpeech,
  type Inputs, type Snapshot, type SpeechEvent, type SpeechPacket
} from '../src/contract.js'
import { inspect, inspectModel } from '../src/model/inspect.js'
import { eye, header, yaw } from './header.js'

test('部位ごとにゼロと未指定を区別し、発話は口だけを一時使用する', () => {
  const input: Inputs = {
    manual: { mouth: 0 }, tracking: { mouth: 1, leftEye: 0.25 },
    ai: { leftEye: 0.5, rightEye: 1 }, idle: { rightEye: 0.1, yaw: -2 }
  }
  assert.deepEqual(resolvePart('mouth', input), { source: 'manual', value: 0 })
  assert.deepEqual(resolvePart('leftEye', input, 1), { source: 'tracking', value: 0.25 })
  assert.deepEqual(resolvePart('rightEye', input), { source: 'ai', value: 1 })
  assert.deepEqual(resolvePart('yaw', input), { source: 'idle', value: -2 })
  assert.equal(resolvePart('roll', input), null)
  assert.deepEqual(resolvePart('mouth', input, 0.6), { source: 'speech', value: 0.6 })
  assert.equal(resolvePart('mouth', input)?.value, 0)
  assert.deepEqual(defaultScene, { id: 'default', x: 0, y: 0, scale: 1 })
})

test('取消後の古い世代を識別できる', () => {
  const start: SpeechEvent = { kind: 'start', utteranceId: 'u1', epoch: 0, atMs: 10 }
  const cancel: SpeechEvent = { kind: 'cancelAll', epoch: 1, atMs: 12 }
  const late: SpeechEvent = { ...start, kind: 'end', atMs: 15 }
  assert(acceptsSpeech(0, start))
  assert(acceptsSpeech(0, cancel))
  assert(!acceptsSpeech(cancel.epoch, cancel))
  assert(!acceptsSpeech(cancel.epoch, late))
  assert(acceptsSpeech(cancel.epoch, { ...start, epoch: 1, utteranceId: 'u2', atMs: 16 }))
})

const snapshot = (epoch: number, seq: number, sessionId = 's1'): Snapshot => ({
  version: 2, sessionId, revision: 0, atMs: 0, sentAtMs: 0, scene: defaultScene, physics: false, mode: 'ai',
  speech: { epoch, seq }, actor: null
})
const say = (utteranceId: string, epoch: number, seq: number, kind: 'start' | 'end' = 'start', sessionId = 's1'): SpeechPacket =>
  ({ kind, utteranceId, epoch, seq, sessionId, atMs: seq })

test('取消後に再接続しても現世代の発話だけを受理し、過去の発話を復活させない', () => {
  const joined = syncSpeech(undefined, snapshot(3, 10))
  assert.equal(joined.active, null)
  for (const old of [say('old', 3, 10), say('old', 3, 9), say('old', 2, 11), say('other', 3, 11, 'start', 's0')]) {
    assert.equal(receiveSpeech(joined, old), joined)
  }
  const speaking = receiveSpeech(joined, say('u1', 3, 11))
  assert.equal(speaking.active?.utteranceId, 'u1')
  assert.equal(syncSpeech(speaking, snapshot(3, 11)), speaking)
  assert.equal(syncSpeech(speaking, snapshot(3, 12)).active, null)
  assert.deepEqual(syncSpeech(speaking, snapshot(0, 0, 's2')), { sessionId: 's2', epoch: 0, seq: 0, active: null })
})

test('順序が逆転した開始・終了・取消で古い発話を鳴らさない', () => {
  const state = syncSpeech(undefined, snapshot(0, 0))
  const ended = receiveSpeech(state, say('u1', 0, 2, 'end'))
  assert.equal(receiveSpeech(ended, say('u1', 0, 1)), ended)
  const speaking = receiveSpeech(state, say('u1', 0, 1))
  assert.equal(receiveSpeech(speaking, say('u0', 0, 2, 'end')).active?.utteranceId, 'u1')
  const cancelled = receiveSpeech(speaking, { kind: 'cancelAll', epoch: 1, seq: 2, sessionId: 's1', atMs: 2 })
  assert.equal(cancelled.active, null)
  assert.equal(receiveSpeech(cancelled, say('u1', 0, 3)), cancelled)
  assert.equal(receiveSpeech(cancelled, say('u2', 1, 3)).active?.utteranceId, 'u2')
  // The next utterance overtakes the cancellation that made room for it.
  const overtaken = receiveSpeech(speaking, say('u2', 1, 3))
  assert.equal(overtaken.active?.utteranceId, 'u2')
  assert.equal(receiveSpeech(overtaken, { kind: 'cancelAll', epoch: 1, seq: 2, sessionId: 's1', atMs: 2 }), overtaken)
})

test('モデル固有の範囲を読み、不正な範囲・画像寸法・切断を除外する', () => {
  assert.deepEqual(inspect(header()), { mouth: { uuid: 5, name: 'ParamMouthOpenY', min: -1, max: 2, rest: 0.25 } })
  assert.throws(() => inspect(header(0)))
  assert.throws(() => inspect(header(1, 8193)))
  assert.throws(() => inspect(header().subarray(0, -1)))
  assert.throws(() => inspect(Buffer.alloc(0)))
})

test('目と顔は使える軸だけを割り当て、欠けた部位を区別する', async () => {
  const { leftEye, yaw: turn, ...rest } = inspect(header(2, 16, [eye, yaw]))
  assert.deepEqual(leftEye, { uuid: 6, name: 'ParamEyeLOpen', min: 0, max: 1, rest: 1 })
  assert.equal(turn?.uuid, 7)
  assert.deepEqual(Object.keys(rest), ['mouth'])
  for (const unusable of [{ ...eye, bindings: [] }, { ...eye, is_vec2: true }, { ...eye, min: [1, 0] }]) {
    assert.deepEqual(Object.keys(inspect(header(2, 16, [unusable]))), ['mouth'])
  }
  assert.deepEqual(Object.keys(inspect(header(2, 16, [eye, eye]))), ['mouth'])
  assert.deepEqual(await inspectModel(header(), 'inp'), inspect(header()))
})
