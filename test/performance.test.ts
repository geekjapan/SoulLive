import assert from 'node:assert/strict'
import test from 'node:test'
import { createPerformance } from '../src/performance/index.js'

const calibration = { min: -4, rest: 2, max: 10 }
const yaw = {
  axis: { uuid: 1, name: 'Yaw', min: -8, rest: 2, max: 6 },
  tracking: { channel: 'rotationY', calibration }
}
const pitch = {
  axis: { uuid: 2, name: 'Pitch', min: -12, rest: 0, max: 4 },
  tracking: { channel: 'rotationX', calibration, sensitivity: 2, inverted: true }
}
const roll = {
  axis: { uuid: 3, name: 'Roll', min: -4, rest: 0, max: 8 },
  tracking: { channel: 'rotationZ', calibration, sensitivity: 0.5 }
}
const mouth = {
  axis: { uuid: 4, name: 'Mouth', min: 0, rest: 1, max: 5 },
  tracking: { channel: 'jaw', calibration: { min: 0, rest: 0, max: 1 } }
}
const leftEye = {
  axis: { uuid: 5, name: 'Left Eye', min: 0, rest: 0, max: 1 },
  tracking: { channel: 'leftOpen', calibration: { min: 0, rest: 1, max: 1 }, inverted: true }
}
const rightEye = {
  axis: { uuid: 6, name: 'Right Eye', min: 0, rest: 1, max: 1 },
  tracking: { channel: 'rightBlink', calibration: { min: 0, rest: 0, max: 1 }, inverted: true }
}

test('部位の割当、非対称な校正、感度と反転をモデルの実軸値に反映する', () => {
  const { update } = createPerformance({ yaw, pitch, roll, mouth, leftEye, rightEye }, { acquireMs: 0 })
  assert.deepEqual(update({
    atMs: 10,
    frame: { atMs: 10, channels: { rotationY: 2, rotationX: 2, rotationZ: 2, jaw: 0, leftOpen: 1, rightBlink: 0 } }
  }), {
    mouth: { uuid: 4, value: 1, source: 'tracking' },
    leftEye: { uuid: 5, value: 0, source: 'tracking' },
    rightEye: { uuid: 6, value: 1, source: 'tracking' },
    yaw: { uuid: 1, value: 2, source: 'tracking' },
    pitch: { uuid: 2, value: 0, source: 'tracking' },
    roll: { uuid: 3, value: 0, source: 'tracking' }
  })
  assert.deepEqual(update({
    atMs: 20,
    frame: { atMs: 19, channels: { rotationY: -1, rotationX: 4, rotationZ: 25, jaw: 0.5, leftOpen: 0, rightBlink: 0.5 } }
  }), {
    mouth: { uuid: 4, value: 3, source: 'tracking' },
    leftEye: { uuid: 5, value: 1, source: 'tracking' },
    rightEye: { uuid: 6, value: 0.5, source: 'tracking' },
    yaw: { uuid: 1, value: -3, source: 'tracking' },
    pitch: { uuid: 2, value: -6, source: 'tracking' },
    roll: { uuid: 3, value: 4, source: 'tracking' }
  })
  const bounded = update({
    atMs: 30, frame: { atMs: 30, channels: { rotationY: 6, rotationX: -20, jaw: 25 } }
  })
  assert.equal(bounded.yaw?.value, 4)
  assert.equal(bounded.pitch?.value, 4)
  assert.equal(bounded.mouth?.value, 5)
})

test('手動のゼロ、追跡、AI、待機、既定値を部位別に選び、発話占有を口だけに適用する', () => {
  const { update } = createPerformance({ yaw, pitch, roll, mouth, leftEye, rightEye }, { acquireMs: 0 })
  const inputs = {
    manual: { mouth: 0, yaw: 0 },
    ai: { leftEye: 0.25, rightEye: 0.5, yaw: 5 },
    idle: { rightEye: 0.75, pitch: -4 }
  }
  const ordinary = {
    mouth: { uuid: 4, value: 0, source: 'manual' },
    leftEye: { uuid: 5, value: 1, source: 'tracking' },
    rightEye: { uuid: 6, value: 0.5, source: 'ai' },
    yaw: { uuid: 1, value: 0, source: 'manual' },
    pitch: { uuid: 2, value: -4, source: 'idle' },
    roll: { uuid: 3, value: 0, source: null }
  }
  assert.deepEqual(update({
    atMs: 0, inputs, frame: { atMs: 0, channels: { jaw: 1, leftOpen: 0, rotationY: 10 } }
  }), ordinary)
  assert.deepEqual(update({ atMs: 1, inputs, speechMouth: 2 }), {
    ...ordinary, mouth: { uuid: 4, value: 2, source: 'speech' }
  })
  assert.deepEqual(update({ atMs: 2, inputs }), ordinary)
  assert.deepEqual(update({ atMs: 3, inputs, speechMouth: 0 }), {
    ...ordinary, mouth: { uuid: 4, value: 0, source: 'speech' }
  })
  assert.deepEqual(update({ atMs: 4, inputs }), ordinary)

  const released = update({ atMs: 5, inputs: { ...inputs, manual: {} } })
  assert.deepEqual(released.mouth, { uuid: 4, value: 5, source: 'tracking' })
  assert.deepEqual(released.yaw, { uuid: 1, value: 6, source: 'tracking' })
})

test('片側の追跡だけが途切れ、既定値へ戻る途中から急変せず再取得する', () => {
  const { update } = createPerformance({ yaw, leftEye }, { timeoutMs: 100, returnMs: 80, acquireMs: 40 })
  const first = update({ atMs: 0, frame: { atMs: 0, channels: { rotationY: 10, leftOpen: 0 } } })
  assert.equal(first.yaw?.value, 2)
  assert.equal(update({ atMs: 20 }).yaw?.value, 4)
  assert.equal(update({ atMs: 40 }).yaw?.value, 6)
  update({ atMs: 80, frame: { atMs: 80, channels: { leftOpen: 0, rotationY: NaN } } })
  assert.equal(update({ atMs: 100 }).yaw?.value, 6)
  assert.deepEqual(update({ atMs: 140 }), {
    yaw: { uuid: 1, value: 4, source: 'tracking' },
    leftEye: { uuid: 5, value: 1, source: 'tracking' }
  })
  const resumed = update({ atMs: 140, frame: { atMs: 140, channels: { rotationY: -4 } } })
  assert.deepEqual(resumed.yaw, { uuid: 1, value: 4, source: 'tracking' })
  assert.equal(update({ atMs: 160, inputs: { manual: { yaw: 0 } } }).yaw?.value, 0)
  assert.equal(update({ atMs: 160 }).yaw?.value, -2)
  assert.equal(update({ atMs: 180 }).yaw?.value, -8)
  assert.deepEqual(update({ atMs: 320 }).yaw, { uuid: 1, value: 2, source: null })
  assert.equal(update({ atMs: 400, frame: { atMs: 400, channels: { rotationY: 10 } } }).yaw?.value, 2)
  assert.equal(update({ atMs: 420 }).yaw?.value, 4)
})

test('喪失から現在の AI と待機へ戻り、それらも解除するとモデル既定値に戻る', () => {
  const { update } = createPerformance({ mouth }, { timeoutMs: 100, returnMs: 80, acquireMs: 0 })
  const inputs = { ai: { mouth: 3 }, idle: { mouth: 2 } }
  assert.equal(update({
    atMs: 25, inputs, frame: { atMs: 10, channels: { jaw: 1 } }
  }).mouth?.value, 5)
  assert.equal(update({ atMs: 110, inputs }).mouth?.value, 5)
  assert.equal(update({ atMs: 150, inputs }).mouth?.value, 4)
  assert.equal(update({ atMs: 150, inputs: { idle: { mouth: 1 } } }).mouth?.value, 3)
  assert.deepEqual(update({ atMs: 190, inputs }).mouth, { uuid: 4, value: 3, source: 'ai' })
  assert.deepEqual(update({ atMs: 191, inputs: { idle: inputs.idle } }).mouth, { uuid: 4, value: 2, source: 'idle' })
  assert.deepEqual(update({ atMs: 192 }).mouth, { uuid: 4, value: 1, source: null })
})

test('古い・重複・未来のフレームで追跡を更新せず、時刻を巻き戻せない', () => {
  const { update } = createPerformance({ yaw }, { timeoutMs: 50, returnMs: 0, acquireMs: 0 })
  const full = { uuid: 1, value: 6, source: 'tracking' }
  const rest = { uuid: 1, value: 2, source: null }
  assert.deepEqual(update({ atMs: 15, frame: { atMs: 10, channels: { rotationY: 10 } } }).yaw, full)
  for (const atMs of [9, 10, 25, -1, NaN, Infinity]) {
    assert.deepEqual(update({ atMs: 20, frame: { atMs, channels: { rotationY: -4 } } }).yaw, full)
  }
  assert.throws(() => update({ atMs: 19 }), RangeError)
  assert.deepEqual(update({ atMs: 59 }).yaw, full)
  assert.deepEqual(update({ atMs: 60 }).yaw, rest)
  assert.deepEqual(update({ atMs: 80, frame: { atMs: 30, channels: { rotationY: 10 } } }).yaw, rest)
  assert.deepEqual(update({ atMs: 80, frame: { atMs: 80, channels: { rotationY: -4 } } }).yaw, {
    uuid: 1, value: -8, source: 'tracking'
  })
})

test('再取得中に再度喪失した場合は、喪失時点の値から復帰する', () => {
  const { update } = createPerformance({ yaw }, { timeoutMs: 20, returnMs: 40, acquireMs: 40 })
  update({ atMs: 0, frame: { atMs: 0, channels: { rotationY: 10 } } })
  assert.equal(update({ atMs: 20 }).yaw?.value, 4)
  assert.equal(update({ atMs: 40 }).yaw?.value, 3)
  assert.deepEqual(update({ atMs: 60 }).yaw, { uuid: 1, value: 2, source: null })
})

test('未割当の部位を出力せず、無効な入力を飛ばし、有限の入力は軸範囲に収める', () => {
  const { update } = createPerformance({ mouth: { axis: mouth.axis }, yaw: { axis: yaw.axis } })
  const inputs = {
    manual: { mouth: NaN, yaw: -20 },
    ai: { mouth: Infinity, leftEye: 1 },
    idle: { mouth: 4 }
  }
  assert.deepEqual(update({ atMs: 0, inputs, speechMouth: NaN }), {
    mouth: { uuid: 4, value: 4, source: 'idle' },
    yaw: { uuid: 1, value: -8, source: 'manual' }
  })
  assert.deepEqual(update({ atMs: 1, inputs, speechMouth: 20 }).mouth, { uuid: 4, value: 5, source: 'speech' })
})

test('無効な軸、校正、感度と時刻設定を受け付けない', () => {
  assert.throws(() => createPerformance({ yaw: { ...yaw, axis: { ...yaw.axis, rest: 9 } } }), RangeError)
  assert.throws(() => createPerformance({
    yaw: { ...yaw, tracking: { ...yaw.tracking, calibration: { min: 1, rest: 1, max: 1 } } }
  }), RangeError)
  assert.throws(() => createPerformance({
    yaw: { ...yaw, tracking: { ...yaw.tracking, sensitivity: -1 } }
  }), RangeError)
  assert.throws(() => createPerformance({ yaw }, { timeoutMs: 0 }), RangeError)
  assert.throws(() => createPerformance({ yaw }, { returnMs: -1 }), RangeError)
  assert.throws(() => createPerformance({ yaw }, { acquireMs: Infinity }), RangeError)
})
