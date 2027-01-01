import assert from 'node:assert/strict'
import test from 'node:test'
import { firstOutputPaint } from '../src/obs/start.js'

test('初回の出力だけ描画の機会を作り、済んでからモデルの初期化へ進める', async t => {
  let frame: FrameRequestCallback | undefined
  let removed = false
  const prime = { hidden: true, remove: () => { removed = true } }
  const saved = {
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame
  }
  Object.assign(globalThis, {
    document: { getElementById: () => removed ? null : prime },
    requestAnimationFrame: (callback: FrameRequestCallback) => { frame = callback; return 1 },
    cancelAnimationFrame: () => { frame = undefined }
  })
  t.after(() => Object.assign(globalThis, saved))

  const painted = firstOutputPaint()
  assert.ok(painted)
  assert.equal(prime.hidden, false)
  for (let i = 1; i <= 4; i++) {
    assert.equal(removed, false)
    assert.ok(frame)
    frame(i * 33)
  }
  assert.equal(removed, false)
  await painted
  assert.equal(removed, true)
  assert.equal(firstOutputPaint(), undefined)
})

test('非表示で描画コールバックがなくても初回読み込みを進める', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const saved = {
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame
  }
  let pending = 0, removed = false
  const prime = { hidden: true, remove: () => { removed = true } }
  Object.assign(globalThis, {
    document: { getElementById: () => prime },
    requestAnimationFrame: () => ++pending,
    cancelAnimationFrame: () => { pending-- }
  })
  t.after(() => Object.assign(globalThis, saved))
  const painted = firstOutputPaint()
  assert(painted)
  t.mock.timers.tick(499)
  assert.equal(removed, false)
  t.mock.timers.tick(1)
  await painted
  assert.equal(removed, true)
  assert.equal(pending, 0)
})
