import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { start } from '../src/server.js'
import type { Snapshot } from '../src/contract.js'
import { header } from './header.js'

test('配信用のポートには操作画面・変更経路・操作キーを渡さない', async t => {
  const live = await start(0, 0)
  t.after(live.close)
  const { origin, hash } = new URL(live.control)
  const key = hash.slice(1)
  const headers = { Origin: origin, 'X-Control-Key': key }
  const input = header()
  const post = (url: string, body: BodyInit, auth = headers) =>
    fetch(url, { method: 'POST', headers: auth, body })
  const html = await (await fetch(live.output)).text()
  assert.doesNotMatch(html, /control|button|input|fieldset|<a /)
  assert(!html.includes(key))
  for (const path of ['control.js', 'control.css', 'contract.js', 'model/inspect.js', 'output-url', '.env', 'server.js', 'model']) {
    assert.equal((await fetch(live.output + path)).status, 404)
  }
  assert.equal((await post(live.output + 'model/inx', input)).status, 405)
  assert.equal((await post(live.output + 'mouth', '{}')).status, 405)
  const upload = origin + '/model/inx'
  assert.equal((await post(upload, input, { ...headers, Origin: new URL(live.output).origin })).status, 403)
  assert.equal((await post(upload, input, { ...headers, 'X-Control-Key': '' })).status, 403)
  assert.equal((await post(upload, input)).status, 204)
  const response = await fetch(live.output + 'events')
  const reader = response.body!.getReader()
  t.after(() => reader.cancel())
  async function read(): Promise<Snapshot> {
    const data = new TextDecoder().decode((await reader.read()).value)
    assert(!data.includes(key))
    return JSON.parse(data.replace(/^data: /, ''))
  }
  const initial = await read()
  const modelId = 'sha256:' + createHash('sha256').update(input).digest('hex')
  assert.equal(initial.actor?.model.id, modelId)
  assert.equal(initial.actor?.mouth, 0.25)
  const change = (id: string, value: unknown) =>
    post(origin + '/mouth', JSON.stringify({ modelId: id, value }))
  assert.equal((await change('stale', 1)).status, 409)
  for (const value of ['1', null, -2, 3]) assert.equal((await change(modelId, value)).status, 400)
  assert.equal((await post(upload, 'broken')).status, 400)
  assert.equal((await change(modelId, -1)).status, 204)
  const updated = await read()
  assert.equal(updated.actor?.mouth, -1)
  assert.equal(updated.revision, initial.revision + 1)
  assert(updated.atMs >= initial.atMs)
  assert.deepEqual(Buffer.from(await (await fetch(live.output + 'model/' + modelId)).arrayBuffer()), input)
})
