import assert from 'node:assert/strict'
import test from 'node:test'
import { createPerformance } from '../src/performance/index.js'
import { fromMediaPipe, type MediaPipeFaceResult } from '../src/performance/mediapipe.js'

const sessionId = 'current-session'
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
  const { update } = createPerformance(sessionId, { yaw, pitch, roll, mouth, leftEye, rightEye }, { acquireMs: 0 })
  assert.deepEqual(update({
    atMs: 10,
    frame: { sessionId, atMs: 10, channels: { rotationY: 2, rotationX: 2, rotationZ: 2, jaw: 0, leftOpen: 1, rightBlink: 0 } }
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
    frame: { sessionId, atMs: 19, channels: { rotationY: -1, rotationX: 4, rotationZ: 25, jaw: 0.5, leftOpen: 0, rightBlink: 0.5 } }
  }), {
    mouth: { uuid: 4, value: 3, source: 'tracking' },
    leftEye: { uuid: 5, value: 1, source: 'tracking' },
    rightEye: { uuid: 6, value: 0.5, source: 'tracking' },
    yaw: { uuid: 1, value: -3, source: 'tracking' },
    pitch: { uuid: 2, value: -6, source: 'tracking' },
    roll: { uuid: 3, value: 4, source: 'tracking' }
  })
  const bounded = update({
    atMs: 30, frame: { sessionId, atMs: 30, channels: { rotationY: 6, rotationX: -20, jaw: 25 } }
  })
  assert.equal(bounded.yaw?.value, 4)
  assert.equal(bounded.pitch?.value, 4)
  assert.equal(bounded.mouth?.value, 5)
})

test('手動のゼロ、追跡、AI、待機、既定値を部位別に選び、発話占有を口だけに適用する', () => {
  const { update } = createPerformance(sessionId, { yaw, pitch, roll, mouth, leftEye, rightEye }, { acquireMs: 0 })
  const first = { sessionId, utteranceId: 'first', epoch: 0 }
  const second = { ...first, utteranceId: 'second' }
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
    atMs: 0, inputs, frame: { sessionId, atMs: 0, channels: { jaw: 1, leftOpen: 0, rotationY: 10 } }
  }), ordinary)
  assert.deepEqual(update({
    atMs: 1, inputs, speechEvent: { ...first, kind: 'start', atMs: 1 }, speechMouth: { ...first, atMs: 1, value: 2 }
  }), {
    ...ordinary, mouth: { uuid: 4, value: 2, source: 'speech' }
  })
  assert.deepEqual(update({
    atMs: 2, inputs, speechEvent: { ...first, kind: 'end', atMs: 2 }, speechMouth: { ...first, atMs: 2, value: 2 }
  }), ordinary)
  assert.deepEqual(update({
    atMs: 3, inputs, speechEvent: { ...second, kind: 'start', atMs: 3 }, speechMouth: { ...second, atMs: 3, value: 0 }
  }), {
    ...ordinary, mouth: { uuid: 4, value: 0, source: 'speech' }
  })
  assert.deepEqual(update({
    atMs: 4, inputs, speechEvent: { sessionId, kind: 'cancelAll', epoch: 1, atMs: 4 },
    speechMouth: { ...second, atMs: 4, value: 3 }
  }), ordinary)

  const released = update({ atMs: 5, inputs: { ...inputs, manual: { mouth: 0 } } })
  assert.deepEqual(released.mouth, { uuid: 4, value: 0, source: 'manual' })
  assert.deepEqual(released.yaw, { uuid: 1, value: 6, source: 'tracking' })
  assert.deepEqual(update({ atMs: 6, inputs: { ...inputs, manual: {} } }).mouth, {
    uuid: 4, value: 5, source: 'tracking'
  })
})

test('現在のセッション・世代・発話に一致する口同期だけを適用する', () => {
  const { update } = createPerformance(sessionId, { mouth })
  const rest = { uuid: 4, value: 1, source: null }
  const voiced = { uuid: 4, value: 3, source: 'speech' }
  const first = { sessionId, utteranceId: 'first', epoch: 0 }
  const previousSession = { ...first, sessionId: 'previous-session' }
  const second = { sessionId, utteranceId: 'second', epoch: 1 }

  assert.deepEqual(update({
    atMs: 10, speechEvent: { ...previousSession, kind: 'start', atMs: 10 }, speechMouth: { ...first, atMs: 10, value: 3 }
  }).mouth, rest)
  assert.deepEqual(update({
    atMs: 11, speechEvent: { ...first, kind: 'start', atMs: 11 }, speechMouth: { ...previousSession, atMs: 11, value: 3 }
  }).mouth, rest)
  assert.deepEqual(update({ atMs: 11, speechMouth: { ...first, atMs: 10, value: 3 } }).mouth, rest)
  assert.deepEqual(update({
    atMs: 12, speechEvent: { ...previousSession, kind: 'cancelAll', epoch: 1, atMs: 12 },
    speechMouth: { ...first, atMs: 12, value: 3 }
  }).mouth, voiced)
  assert.deepEqual(update({
    atMs: 13, speechEvent: { sessionId, kind: 'cancelAll', epoch: 1, atMs: 13 }
  }).mouth, rest)
  assert.deepEqual(update({
    atMs: 14, speechEvent: { ...first, kind: 'start', atMs: 14 }, speechMouth: { ...first, atMs: 14, value: 3 }
  }).mouth, rest)
  assert.deepEqual(update({
    atMs: 15, speechEvent: { ...second, kind: 'start', atMs: 15 }, speechMouth: { ...second, epoch: 0, atMs: 15, value: 3 }
  }).mouth, rest)
  assert.deepEqual(update({ atMs: 15, speechMouth: { ...second, utteranceId: first.utteranceId, atMs: 15, value: 3 } }).mouth, rest)
  assert.deepEqual(update({
    atMs: 16, speechEvent: { ...first, kind: 'end', epoch: 1, atMs: 16 }, speechMouth: { ...second, atMs: 16, value: 3 }
  }).mouth, voiced)
  assert.deepEqual(update({
    atMs: 17, speechEvent: { ...second, kind: 'end', epoch: 0, atMs: 17 }, speechMouth: { ...second, atMs: 17, value: 3 }
  }).mouth, voiced)
  assert.deepEqual(update({
    atMs: 18, speechEvent: { ...second, kind: 'end', atMs: 18 }, speechMouth: { ...second, atMs: 18, value: 3 }
  }).mouth, rest)
  assert.deepEqual(update({
    atMs: 19, speechEvent: { ...second, kind: 'start', atMs: 15 }, speechMouth: { ...second, atMs: 19, value: 3 }
  }).mouth, rest)
})

test('同時刻の開始と終了の後で、開始通知の重複が口を取り戻さない', () => {
  const { update } = createPerformance(sessionId, { mouth })
  const utterance = { sessionId, utteranceId: 'same-tick', epoch: 0, atMs: 20 }
  const start = { ...utterance, kind: 'start' as const }
  const sample = { ...utterance, value: 3 }
  assert.equal(update({ atMs: 20, speechEvent: start, speechMouth: sample }).mouth?.value, 3)
  assert.equal(update({ atMs: 20, speechEvent: { ...utterance, kind: 'end' }, speechMouth: sample }).mouth?.value, 1)
  assert.deepEqual(update({ atMs: 20, speechEvent: start, speechMouth: sample }).mouth, {
    uuid: 4, value: 1, source: null
  })
})

test('片側の追跡だけが途切れ、既定値へ戻る途中から急変せず再取得する', () => {
  const { update } = createPerformance(sessionId, { yaw, leftEye }, { timeoutMs: 100, returnMs: 80, acquireMs: 40 })
  const first = update({ atMs: 0, frame: { sessionId, atMs: 0, channels: { rotationY: 10, leftOpen: 0 } } })
  assert.equal(first.yaw?.value, 2)
  assert.equal(update({ atMs: 20 }).yaw?.value, 4)
  assert.equal(update({ atMs: 40 }).yaw?.value, 6)
  update({ atMs: 80, frame: { sessionId, atMs: 80, channels: { leftOpen: 0, rotationY: NaN } } })
  assert.equal(update({ atMs: 100 }).yaw?.value, 6)
  assert.deepEqual(update({ atMs: 140 }), {
    yaw: { uuid: 1, value: 4, source: 'tracking' },
    leftEye: { uuid: 5, value: 1, source: 'tracking' }
  })
  const resumed = update({ atMs: 140, frame: { sessionId, atMs: 140, channels: { rotationY: -4 } } })
  assert.deepEqual(resumed.yaw, { uuid: 1, value: 4, source: 'tracking' })
  assert.equal(update({ atMs: 160, inputs: { manual: { yaw: 0 } } }).yaw?.value, 0)
  assert.equal(update({ atMs: 160 }).yaw?.value, -2)
  assert.equal(update({ atMs: 180 }).yaw?.value, -8)
  assert.deepEqual(update({ atMs: 320 }).yaw, { uuid: 1, value: 2, source: null })
  assert.equal(update({ atMs: 400, frame: { sessionId, atMs: 400, channels: { rotationY: 10 } } }).yaw?.value, 2)
  assert.equal(update({ atMs: 420 }).yaw?.value, 4)
})

test('喪失から現在の AI と待機へ戻り、それらも解除するとモデル既定値に戻る', () => {
  const { update } = createPerformance(sessionId, { mouth }, { timeoutMs: 100, returnMs: 80, acquireMs: 0 })
  const inputs = { ai: { mouth: 3 }, idle: { mouth: 2 } }
  assert.equal(update({
    atMs: 25, inputs, frame: { sessionId, atMs: 10, channels: { jaw: 1 } }
  }).mouth?.value, 5)
  assert.equal(update({ atMs: 110, inputs }).mouth?.value, 5)
  assert.equal(update({ atMs: 150, inputs }).mouth?.value, 4)
  assert.equal(update({ atMs: 150, inputs: { idle: { mouth: 1 } } }).mouth?.value, 3)
  assert.deepEqual(update({ atMs: 190, inputs }).mouth, { uuid: 4, value: 3, source: 'ai' })
  assert.deepEqual(update({ atMs: 191, inputs: { idle: inputs.idle } }).mouth, { uuid: 4, value: 2, source: 'idle' })
  assert.deepEqual(update({ atMs: 192 }).mouth, { uuid: 4, value: 1, source: null })
})

test('古い・重複・未来のフレームで追跡を更新せず、時刻を巻き戻せない', () => {
  const { update } = createPerformance(sessionId, { yaw }, { timeoutMs: 50, returnMs: 0, acquireMs: 0 })
  const full = { uuid: 1, value: 6, source: 'tracking' }
  const rest = { uuid: 1, value: 2, source: null }
  assert.deepEqual(update({ atMs: 15, frame: { sessionId, atMs: 10, channels: { rotationY: 10 } } }).yaw, full)
  for (const atMs of [9, 10, 25, -1, NaN, Infinity]) {
    assert.deepEqual(update({ atMs: 20, frame: { sessionId, atMs, channels: { rotationY: -4 } } }).yaw, full)
  }
  assert.throws(() => update({ atMs: 19 }), RangeError)
  assert.deepEqual(update({ atMs: 59 }).yaw, full)
  assert.deepEqual(update({ atMs: 60 }).yaw, rest)
  assert.deepEqual(update({ atMs: 80, frame: { sessionId, atMs: 30, channels: { rotationY: 10 } } }).yaw, rest)
  assert.deepEqual(update({
    atMs: 80, frame: { sessionId: 'previous-session', atMs: 80, channels: { rotationY: 10 } }
  }).yaw, rest)
  assert.deepEqual(update({ atMs: 80, frame: { sessionId, atMs: 80, channels: { rotationY: -4 } } }).yaw, {
    uuid: 1, value: -8, source: 'tracking'
  })
})

test('再取得中に再度喪失した場合は、喪失時点の値から復帰する', () => {
  const { update } = createPerformance(sessionId, { yaw }, { timeoutMs: 20, returnMs: 40, acquireMs: 40 })
  update({ atMs: 0, frame: { sessionId, atMs: 0, channels: { rotationY: 10 } } })
  assert.equal(update({ atMs: 20 }).yaw?.value, 4)
  assert.equal(update({ atMs: 40 }).yaw?.value, 3)
  assert.deepEqual(update({ atMs: 60 }).yaw, { uuid: 1, value: 2, source: null })
})

test('未割当の部位を出力せず、無効な入力を飛ばし、有限の入力は軸範囲に収める', () => {
  const { update } = createPerformance(sessionId, { mouth: { axis: mouth.axis }, yaw: { axis: yaw.axis } })
  const inputs = {
    manual: { mouth: NaN, yaw: -20 },
    ai: { mouth: Infinity, leftEye: 1 },
    idle: { mouth: 4 }
  }
  const utterance = { sessionId, utteranceId: 'sample', epoch: 0 }
  assert.deepEqual(update({
    atMs: 0, inputs, speechEvent: { ...utterance, kind: 'start', atMs: 0 },
    speechMouth: { ...utterance, atMs: 0, value: NaN }
  }), {
    mouth: { uuid: 4, value: 4, source: 'idle' },
    yaw: { uuid: 1, value: -8, source: 'manual' }
  })
  assert.deepEqual(update({ atMs: 1, inputs, speechMouth: { ...utterance, atMs: 1, value: 20 } }).mouth, {
    uuid: 4, value: 5, source: 'speech'
  })
})

test('無効な軸、校正、感度と時刻設定を受け付けない', () => {
  assert.throws(() => createPerformance(sessionId, { yaw: { ...yaw, axis: { ...yaw.axis, rest: 9 } } }), RangeError)
  assert.throws(() => createPerformance(sessionId, {
    yaw: { ...yaw, tracking: { ...yaw.tracking, calibration: { min: 1, rest: 1, max: 1 } } }
  }), RangeError)
  assert.throws(() => createPerformance(sessionId, {
    yaw: { ...yaw, tracking: { ...yaw.tracking, sensitivity: -1 } }
  }), RangeError)
  assert.throws(() => createPerformance(sessionId, { yaw }, { timeoutMs: 0 }), RangeError)
  assert.throws(() => createPerformance(sessionId, { yaw }, { returnMs: -1 }), RangeError)
  assert.throws(() => createPerformance(sessionId, { yaw }, { acquireMs: Infinity }), RangeError)
})

test('校正の差し替えで追跡履歴だけを捨て、時刻と発話の世代を引き継ぐ', () => {
  const performer = createPerformance(sessionId, { yaw, mouth }, { acquireMs: 40 })
  const { update } = performer
  const cancelled = { sessionId, utteranceId: 'cancelled', epoch: 0 }
  const current = { sessionId, utteranceId: 'current', epoch: 1 }
  update({ atMs: 0, frame: { sessionId, atMs: 0, channels: { rotationY: 6 } } })
  update({ atMs: 40, speechEvent: { sessionId, kind: 'cancelAll', epoch: 1, atMs: 40 } })
  assert.equal(update({ atMs: 41, speechEvent: { ...current, kind: 'start', atMs: 41 } }).yaw?.value, 4)

  assert.throws(() => performer.setBindings({
    yaw: { ...yaw, tracking: { ...yaw.tracking, calibration: { min: 6, rest: 6, max: 6 } } }
  }), RangeError)
  assert.equal(update({ atMs: 42 }).yaw?.value, 4)

  const replacement = {
    axis: { ...yaw.axis, uuid: 11 }, tracking: { ...yaw.tracking, calibration: { min: 0, rest: 6, max: 8 } }
  }
  performer.setBindings({ yaw: replacement, mouth })
  replacement.axis.max = 100
  assert.deepEqual(update({ atMs: 43 }).yaw, { uuid: 11, value: 2, source: null })
  assert.deepEqual(update({
    atMs: 44, frame: { sessionId, atMs: 0, channels: { rotationY: 8 } }
  }).yaw, { uuid: 11, value: 2, source: null })
  assert.throws(() => update({ atMs: 43 }), RangeError)
  update({ atMs: 50, frame: { sessionId, atMs: 50, channels: { rotationY: 8 } } })
  assert.equal(update({ atMs: 70 }).yaw?.value, 4)
  assert.equal(update({ atMs: 90, frame: { sessionId, atMs: 90, channels: { rotationY: 6 } } }).yaw?.value, 2)

  assert.equal(update({
    atMs: 91, speechEvent: { ...cancelled, kind: 'start', atMs: 91 }, speechMouth: { ...cancelled, atMs: 91, value: 3 }
  }).mouth?.source, null)
  assert.deepEqual(update({ atMs: 92, speechMouth: { ...current, atMs: 92, value: 3 } }).mouth, {
    uuid: 4, value: 3, source: 'speech'
  })
})

function faceResult(
  { yaw = 0, pitch = 0, roll = 0, scale = 1 }, scores: Record<string, number> = {}
): MediaPipeFaceResult {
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

test('MediaPipe の行列とスコアを顔角度、左右のまばたき、開口のチャンネルに変換する', () => {
  const frame = fromMediaPipe(sessionId, 20, faceResult(
    { yaw: -20, pitch: 15, roll: 10, scale: 1.5 },
    { eyeBlinkLeft: 0.25, eyeBlinkRight: 0, jawOpen: 1, mouthSmileLeft: 0.5 }
  ))
  assert.equal(frame?.sessionId, sessionId)
  assert.equal(frame.atMs, 20)
  const { yaw, pitch, roll, ...scores } = frame.channels
  assert.deepEqual(scores, { eyeBlinkLeft: 0.25, eyeBlinkRight: 0, jawOpen: 1 })
  for (const [actual, expected] of [[yaw, -20], [pitch, 15], [roll, 10]] as const) {
    assert.ok(Math.abs(actual! - expected) < 1e-9)
  }

  const vertical = fromMediaPipe(sessionId, 21, faceResult({ yaw: 30, pitch: 90 }))!.channels
  assert.ok(Math.abs(vertical.pitch! - 90) < 1e-5)
  assert.ok(Math.abs(vertical.yaw! - 30) < 1e-9)
  assert.equal(vertical.roll, 0)
})

test('MediaPipe の顔なしと壊れた値から追跡フレームを作らず、喪失から復帰する', () => {
  const face = faceResult({ yaw: 10 })
  const none = { faceLandmarks: [], faceBlendshapes: [], facialTransformationMatrixes: [] }
  const matrix = face.facialTransformationMatrixes[0]!
  assert.equal(fromMediaPipe(sessionId, 0, none), undefined)
  for (const broken of [
    { ...matrix, rows: 3 }, { ...matrix, data: matrix.data.slice(1) },
    { ...matrix, data: matrix.data.map((value, i) => i === 9 ? NaN : value) }, { ...matrix, data: matrix.data.map(() => 0) }
  ]) {
    assert.equal(fromMediaPipe(sessionId, 0, { ...face, facialTransformationMatrixes: [broken] }), undefined)
    assert.deepEqual(fromMediaPipe(sessionId, 0, {
      ...faceResult({}, { eyeBlinkLeft: NaN, eyeBlinkRight: 1.5, jawOpen: 0.5 }), facialTransformationMatrixes: [broken]
    })?.channels, { jawOpen: 0.5 })
  }

  const { update } = createPerformance(sessionId, {
    yaw: { ...yaw, tracking: { channel: 'yaw', calibration: { min: -10, rest: 0, max: 10 } } }
  }, { timeoutMs: 100, returnMs: 80, acquireMs: 0 })
  const tick = (atMs: number, result: MediaPipeFaceResult) => update({ atMs, frame: fromMediaPipe(sessionId, atMs, result) }).yaw
  const near = (actual: ReturnType<typeof tick>, value: number, source: string | null) => {
    assert.equal(actual?.source, source)
    assert.ok(Math.abs(actual!.value - value) < 1e-9)
  }
  near(tick(0, face), 6, 'tracking')
  near(tick(100, none), 6, 'tracking')
  near(tick(140, none), 4, 'tracking')
  near(tick(180, none), 2, null)
  near(tick(300, faceResult({ yaw: -10 })), -8, 'tracking')
})
