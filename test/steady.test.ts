import assert from 'node:assert/strict'
import test from 'node:test'
import type { Chibi } from '../src/conversation/chibi.js'
import { steady } from '../src/conversation/steady.js'

/** Workers that open only when they are told to, and what each was asked. */
function workers() {
  const opened: { ready(): void, asked: string[], answer(text: string): void, die(): void }[] = []
  const engines = steady(() => new Promise<Chibi>(resolve => {
    let alive = true
    const asked: string[] = []
    let settle: { resolve(text: string): void, reject(error: Error): void }
    const chibi = {
      alive: () => alive,
      close: () => { alive = false },
      recognize: () => Promise.reject(Error('unused')),
      reply: (card: string) => {
        asked.push(card)
        return new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
      }
    } as unknown as Chibi
    opened.push({
      asked, ready: () => resolve(chibi), answer: text => settle.resolve(text),
      die() {
        alive = false
        settle.reject(Error('ended'))
      }
    })
  }))
  return { engines, opened, flush: () => new Promise(resolve => setImmediate(resolve)) }
}
/** A request that can be stopped. */
function request() {
  let wanted = true
  return { wanted: () => wanted, stop() { wanted = false } }
}

test('作り直している間に停止した依頼は、新しい worker で推論せず、次の依頼だけを渡す', async () => {
  const { engines, opened, flush } = workers()
  const early = request()
  const stopped = assert.rejects(engines.reply('止める', [], early.wanted))
  opened[0]!.ready()
  await flush()
  opened[0]!.die()
  await flush()
  assert.equal(opened.length, 2)
  early.stop()
  opened[1]!.ready()
  await stopped
  assert.deepEqual(opened.map(({ asked }) => asked), [['止める'], []])
  const next = engines.reply('次', [], request().wanted)
  await flush()
  opened[1]!.answer('返答')
  assert.equal(await next, '返答')
  assert.equal(opened.length, 2)
  engines.close()
})

test('最初の読込中に停止した依頼も推論せず、止めていない依頼は作り直した後に一度だけやり直す', async () => {
  const { engines, opened, flush } = workers()
  const first = request()
  const early = assert.rejects(engines.reply('早い停止', [], first.wanted))
  first.stop()
  opened[0]!.ready()
  await early
  const kept = engines.reply('続ける', [], request().wanted)
  await flush()
  opened[0]!.die()
  await flush()
  opened[1]!.ready()
  await flush()
  opened[1]!.answer('返答')
  assert.equal(await kept, '返答')
  assert.deepEqual(opened.map(({ asked }) => asked), [['続ける'], ['続ける']])
  // A second loss is not tried once more.
  const lost = assert.rejects(engines.reply('二度落ちる', [], request().wanted))
  await flush()
  opened[1]!.die()
  await flush()
  opened[2]!.ready()
  await flush()
  opened[2]!.die()
  await lost
  assert.equal(opened.length, 3)
  engines.close()
})
