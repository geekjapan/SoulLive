import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptsSpeech, defaultScene, resolvePart, type Inputs, type SpeechEvent } from '../src/contract.js'
import { inspect } from '../src/model/inspect.js'
import { header } from './header.js'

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

test('モデル固有の範囲を読み、不正な範囲・画像寸法・切断を除外する', () => {
  assert.deepEqual(inspect(header()), { uuid: 5, name: 'ParamMouthOpenY', min: -1, max: 2, rest: 0.25 })
  assert.throws(() => inspect(header(0)))
  assert.throws(() => inspect(header(1, 8193)))
  assert.throws(() => inspect(header().subarray(0, -1)))
  assert.throws(() => inspect(Buffer.alloc(0)))
})
