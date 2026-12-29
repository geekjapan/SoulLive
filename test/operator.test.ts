import assert from 'node:assert/strict'
import test from 'node:test'
import { start } from '../src/server.js'
import {
  home, load, nextDevice, nextLink, outputUrl, percent, readPlacement, save, storageKey, type Link
} from '../src/operator/logic.js'

function memory(text?: string) {
  const data = new Map(text === undefined ? [] : [[storageKey, text]])
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) }
  }
}

test('位置と倍率は百分率で受け取り、範囲外と数値以外を項目ごとに拒否する', () => {
  assert.deepEqual(readPlacement({ x: '-100', y: '12.34', scale: '400' }),
    { placement: { x: -1, y: 0.1234, scale: 4 }, invalid: [] })
  assert.deepEqual(readPlacement({ x: '', y: '100.001', scale: '9.99' }).invalid, ['x', 'y', 'scale'])
  assert.deepEqual(readPlacement({ x: ' ', y: 'NaN', scale: 'Infinity' }).invalid, ['x', 'y', 'scale'])
  for (const value of [0, 0.07, -0.29, 0.1234, 1]) {
    assert.equal(readPlacement({ x: percent(value), y: '0', scale: '100' }).placement.x, value)
  }
})

test('保存した位置と倍率だけを読み戻す', () => {
  const store = memory()
  assert.deepEqual(load(() => store), { kind: 'none' })
  const placement = { x: 0.1, y: -0.2, scale: 1.5 }
  assert(save(() => store, { ...placement, key: 'secret' } as typeof placement))
  assert.deepEqual(JSON.parse(store.data.get(storageKey)!), { version: 1, placement })
  assert.deepEqual(load(() => store), { kind: 'saved', placement })
})

test('不正・別形式の保存内容は使わず、上書きもしない', () => {
  const broken = ['', '{', 'null', '[]', '{"x":0,"y":0,"scale":1}', '{"version":1}',
    '{"version":0,"placement":{"x":0,"y":0,"scale":1}}', '{"version":2,"placement":{"x":0,"y":0,"scale":1}}',
    '{"version":1,"placement":{"x":"0","y":0,"scale":1}}', '{"version":1,"placement":{"x":0,"y":0,"scale":5}}',
    '{"version":1,"placement":{"x":0,"y":null,"scale":1}}']
  for (const text of broken) {
    const store = memory(text)
    assert.deepEqual(load(() => store), { kind: 'unreadable' }, text)
    assert.equal(store.data.get(storageKey), text)
  }
})

test('保存領域の拒否や容量不足を例外にしない', () => {
  const denied = () => { throw new DOMException('denied', 'SecurityError') }
  assert.deepEqual(load(denied), { kind: 'unavailable' })
  assert.equal(save(denied, home), false)
  const full = { ...memory(), setItem() { throw new DOMException('full', 'QuotaExceededError') } }
  assert.equal(save(() => full, home), false)
})

test('出力 URL は配信側の素のアドレスだけを受け入れる', async t => {
  const live = await start(0, 0)
  t.after(live.close)
  const { origin, hash } = new URL(live.control)
  const text = await (await fetch(origin + '/output-url')).text()
  assert.equal(outputUrl(text, origin), live.output)
  const refused = [live.control, origin + '/', text + hash, text + '#', text + '?key=' + hash.slice(1), text + hash.slice(1),
    text.replace('//', '//' + hash.slice(1) + '@'), text.replace('127.0.0.1', 'example.com'),
    text.replace('http', 'https'), 'http://127.0.0.1:99999/', text + '\n', '']
  for (const value of refused) assert.equal(outputUrl(value, origin), undefined)
})

test('再接続と、キーが無効になるサービス再起動を区別する', () => {
  let link: Link = { phase: 'connecting', replaced: false }
  link = nextLink(link, 'lost')
  link = nextLink(link, { sessionId: 'a' })
  assert.deepEqual(link, { phase: 'open', sessionId: 'a', replaced: false })
  link = nextLink(nextLink(link, 'lost'), { sessionId: 'a' })
  assert.deepEqual(link, { phase: 'open', sessionId: 'a', replaced: false })
  link = nextLink(nextLink(link, 'lost'), { sessionId: 'b' })
  assert.deepEqual(link, { phase: 'open', sessionId: 'b', replaced: true })
  assert(nextLink(link, { sessionId: 'b' }).replaced)
})

test('機器なし・権限拒否・切断から再試行で復帰する', () => {
  const error = (name: string) => ({ error: new DOMException('', name) })
  assert.equal(nextDevice('waiting', error('NotFoundError')), 'missing')
  assert.equal(nextDevice('waiting', error('NotAllowedError')), 'denied')
  assert.equal(nextDevice('waiting', error('NotReadableError')), 'failed')
  assert.equal(nextDevice('waiting', { error: undefined }), 'failed')
  for (const state of ['missing', 'denied', 'failed', 'lost'] as const) {
    assert.equal(nextDevice(state, 'ended'), state)
    assert.equal(nextDevice(nextDevice(state, 'request'), 'ready'), 'ready')
  }
  assert.equal(nextDevice('ready', 'ended'), 'lost')
  assert.equal(nextDevice('off', 'ended'), 'off')
})
