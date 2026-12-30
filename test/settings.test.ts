import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileSettings, readSettings, type SavedSettings } from '../src/settings.js'

test('保存した設定は形式と範囲を確かめ、欠けた項目は既定値にする', () => {
  assert.deepEqual(readSettings({ version: 1 }), { version: 1, mode: 'ai', tuning: { sensitivity: 1, inverted: {} }, neutral: {} })
  const full = {
    version: 1, mode: 'tracking', tuning: { sensitivity: 2.5, inverted: { yaw: true, mouth: false } },
    neutral: { yaw: -3, jawOpen: 0.1 }
  }
  assert.deepEqual(readSettings(full), full)
  for (const bad of [
    null, [], 'text', {}, { version: 2 }, { version: 1, extra: true }, { version: 1, mode: 'auto' },
    { version: 1, tuning: { sensitivity: 2.6 } }, { version: 1, tuning: { sensitivity: '1' } },
    { version: 1, tuning: { inverted: { tail: true } } }, { version: 1, tuning: { seq: 1 } },
    { version: 1, neutral: { yaw: 400 } }, { version: 1, neutral: { other: 0 } }
  ]) assert.equal(readSettings(bad), undefined, JSON.stringify(bad))
})

test('設定ファイルは無ければ何も返さず、置き換えて書き、読めない内容は使わない', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'soullive-settings-'))
  t.after(() => rm(dir, { recursive: true }))
  const file = join(dir, 'runtime', 'settings.json')
  const store = fileSettings(file)
  const said = t.mock.method(console, 'error', () => {})
  assert.equal(store.load(), undefined)
  assert.equal(said.mock.callCount(), 0)
  const settings: SavedSettings = { version: 1, mode: 'manual', tuning: { sensitivity: 0.5, inverted: { roll: true } }, neutral: { roll: 4 } }
  store.save(settings)
  assert.deepEqual(store.load(), settings)
  // Written beside and then renamed, so a reader never sees half a file and nothing is left over.
  assert.deepEqual(await readdir(join(dir, 'runtime')), ['settings.json'])
  for (const text of ['', '{', '{"version":1,"mode":"auto"}']) {
    await writeFile(file, text)
    assert.equal(store.load(), undefined, text)
  }
  assert.equal(said.mock.callCount(), 3)
})
