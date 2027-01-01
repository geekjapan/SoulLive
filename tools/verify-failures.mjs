// Failure injection in a real browser. Each case starts its own service and leaves a working model on screen first.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { crc32 } from 'node:zlib'
import { start } from '../dist/src/server.js'
import { choose, open, read, sha, until } from './browser.mjs'

const [first, second, only] = process.argv.slice(2)
if (!first || !second) throw Error('npm run verify:failures -- MODEL OTHER.inx [CASE]')
const files = await Promise.all([first, second].map(path => readFile(path)))
const [firstId, secondId] = files.map(bytes => 'sha256:' + sha(bytes))
assert.notEqual(firstId, secondId)
const format = second.split('.').pop()
assert.equal(format, 'inx', 'The second model needs PNG images.')

// Runs in the page. The faults stay off until window.fault names one, so the first model always loads normally.
function faults() {
  // What reached the page. An output has no other way to hear speech.
  window.heard = []
  window.streams = 0
  window.EventSource = class extends EventSource {
    constructor(url) {
      super(url)
      window.streams++
      this.addEventListener('speech', event => window.heard.push(JSON.parse(event.data).seq))
    }
  }
  const gl = WebGL2RenderingContext.prototype
  const { getParameter, texImage2D, compileShader, drawElements, drawArrays } = gl
  gl.getParameter = function (name) {
    return name === this.MAX_TEXTURE_SIZE && window.fault === 'limit' ? 64 : getParameter.call(this, name)
  }
  gl.texImage2D = function (...args) {
    if (window.fault === 'gone' && args.length === 9 && args[8]?.length > 4096) {
      window.fault = ''
      this.getExtension('WEBGL_lose_context').loseContext()
    }
    // A negative width makes the driver itself report INVALID_VALUE for the image upload.
    if (window.fault === 'upload' && args.length === 9 && args[8]?.length > 4096) args[3] = -1
    return texImage2D.apply(this, args)
  }
  // The new picture loses its context while its renderer starts, or at its first drawing in the real size, after the
  // trial in 320 pixels. Each strikes once and then turns itself off.
  function strike(context, name) {
    if (window.fault !== name) return
    if (name === 'first' && (context.canvas.isConnected || context.canvas.width === 320)) return
    window.fault = ''
    context.getExtension('WEBGL_lose_context').loseContext()
  }
  gl.compileShader = function (shader) {
    strike(this, 'start')
    return compileShader.call(this, shader)
  }
  gl.drawElements = function (...args) {
    strike(this, 'first')
    return drawElements.apply(this, args)
  }
  gl.drawArrays = function (...args) {
    strike(this, 'first')
    return drawArrays.apply(this, args)
  }
}
const told = (message, hash, result) => message.url().includes('/report?') && message.url().includes(hash) &&
  message.url().endsWith('result=' + result)
const fault = (page, name) => page.evaluate(name => { window.fault = name }, name)
const model = (page, id) => until(page, id => document.querySelector('canvas')?.dataset.model === id, id, 20000)
const alert = desk => desk.locator('#output-alert')
const outputs = (desk, hidden) => until(desk, hidden => document.querySelector('#output-alert').hidden === hidden, hidden, 20000)

// Inspection accepts all of these files. Only the engine or the first drawing can refuse them.
function edited(bytes, edit) {
  const length = bytes.readUInt32BE(8)
  const doc = JSON.parse(bytes.subarray(12, 12 + length))
  edit(doc)
  const json = Buffer.from(JSON.stringify(doc))
  const head = Buffer.from(bytes.subarray(0, 12))
  head.writeUInt32BE(json.length, 8)
  return Buffer.concat([head, json, bytes.subarray(12 + length)])
}
function undecodable(bytes) {
  const copy = Buffer.from(bytes)
  const data = copy.indexOf('IDAT') + 4
  const end = data + copy.readUInt32BE(data - 8)
  copy.fill(0, data, end)
  copy.writeUInt32BE(crc32(copy.subarray(data - 4, end)), end)
  return copy
}
function withoutTextures(node) {
  if (node.textures) node.textures = node.textures.map(() => 0xffffffff)
  for (const child of node.children ?? []) withoutTextures(child)
}
const broken = {
  nodes: edited(files[1], doc => { doc.nodes = {} }),
  image: undecodable(files[1]),
  invisible: edited(files[1], doc => withoutTextures(doc.nodes))
}
const third = { name: 'third.inx', mimeType: 'application/octet-stream', buffer: edited(files[1], doc => { doc.meta.name = 'third' }) }
const thirdId = 'sha256:' + sha(third.buffer)

async function ready(session) {
  const output = await session.output({ init: faults })
  const desk = await session.desk({ init: faults })
  // Only a model that the service heard about can be the one to return to.
  const heard = output.waitForResponse(response => response.url().includes('/report?'))
  assert.equal(await choose(desk, first), '')
  await model(output, firstId)
  assert.equal((await heard).status(), 204)
  await desk.getByText('開く', { exact: true }).click()
  await until(output, () => document.querySelector('canvas').dataset.revision === '2')
  return { output, desk, before: await read(output), state: session.live.snapshot() }
}
/** Takes the WebGL context away, as a crashed or busy GPU would. */
const lose = page => page.evaluate(() =>
  document.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())
const back = page => until(page, () => document.querySelector('canvas')?.getContext('webgl2').isContextLost() === false, null, 15000)
/** Adds a second page of each kind that nothing happens to, and notes what the first output reports from now on. */
async function witnessed(session) {
  const page = await ready(session)
  const normal = await session.output({ init: faults })
  await model(normal, firstId)
  const normalDesk = await session.desk({ init: faults })
  await model(normalDesk, firstId)
  // normalDesk has the same size and can cover page.desk on displays without a window manager, pausing its frames.
  await page.desk.bringToFront()
  /** Waits until the page shows the current state in exactly the pixels of its undisturbed twin. */
  const alike = (target, timeout) => drawnLike(target, target === page.desk ? normalDesk : normal, timeout)
  for (const target of [page.output, page.desk]) await alike(target)
  const results = []
  page.output.on('request', request => {
    const result = request.url().match(/\/report\?.*result=(.*)$/)
    if (result) results.push(result[1])
  })
  await page.desk.evaluate(() => {
    window.failures = []
    window.addEventListener('outputs', ({ detail }) => {
      if (window.failures.at(-1) !== detail.failed) window.failures.push(detail.failed)
    })
  })
  // Reports of the same state follow every drawing, and only a change says something new.
  return { ...page, normal, alike, heard: () => results.filter((result, i) => result !== results[i - 1]) }
}
const failures = desk => desk.evaluate(() => window.failures)
const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms))
async function drawnLike(page, normal, timeout = 15000) {
  const until = performance.now() + timeout
  for (;;) {
    const [a, b] = await Promise.all([page, normal].map(async page => await page.locator('canvas').count() ? read(page) : {}))
    if (a.digest && !a.lost && a.revision === b.revision && a.width === b.width && a.digest === b.digest) return a.digest
    if (performance.now() > until) assert.fail(`${a.lost ? '透明のまま' : '画素が違う'} ${a.width}/${b.width} ${a.revision}/${b.revision}`)
    await page.waitForTimeout(100)
  }
}
async function kept({ output, before }) {
  const now = await read(output)
  assert.equal(now.lost, false)
  assert.equal(now.digest, before.digest)
  assert.equal(now.model, firstId)
}

async function rejected(session, page, expected, attempt) {
  let posts = 0
  page.desk.on('request', request => { if (request.method() === 'POST') posts++ })
  const notices = {}
  for (const [name, pattern] of expected) {
    notices[name] = await attempt(name)
    assert.match(notices[name], pattern)
  }
  assert.equal(posts, 0)
  const { sentAtMs: _, ...before } = page.state
  const { sentAtMs: __, ...after } = session.live.snapshot()
  assert.deepEqual(after, before)
  await kept(page)
  assert.equal(await choose(page.desk, second), '')
  await model(page.output, secondId)
  return notices
}

/** Goes back with one click. Pages that stayed open and a new one must then show and follow the first model alike. */
async function goBack(session, desk, open, from) {
  for (const page of open) await fault(page, '')
  assert.equal(session.live.snapshot().actor.model.id, from)
  await desk.getByText('前のモデルに戻す').click()
  const pages = [...open, await session.output({ init: faults })]
  for (const page of [...pages, desk]) await model(page, firstId)
  await outputs(desk, true)
  assert.deepEqual(session.live.snapshot().actor.manual, {})
  async function follow(path, body) {
    assert.equal(await session.post(path, body), 204)
    const { revision } = session.live.snapshot()
    const digests = await Promise.all(pages.map(async page => {
      await until(page, r => Number(document.querySelector('canvas').dataset.revision) >= r, revision)
      return (await read(page)).digest
    }))
    assert.equal(new Set(digests).size, 1)
    return digests[0]
  }
  const hold = value => follow('/manual', { modelId: firstId, part: 'mouth', value })
  const [closed, opened] = [await hold(0), await hold(1)]
  assert.notEqual(closed, opened)
  assert.notEqual(await follow('/scene', { x: 0, y: 0, scale: 0.5 }), opened)
  assert.equal(await follow('/scene', { x: 0, y: 0, scale: 1 }), opened)
  return { pages: pages.length, closed, opened }
}
/** Does something and waits until the service has answered the page's report about the model. */
async function reports(page, hash, result, act) {
  const response = page.waitForResponse(response => told(response, hash.slice(7), result))
  await act()
  return (await response).status()
}

/** Sends a model twelve times. The same notice has to come every time. Returns the time of each. */
async function repeat(desk, notice) {
  const times = []
  for (let i = 0; i < 12; i++) {
    const began = performance.now()
    assert.equal(await choose(desk, i % 2 ? first : second), notice, String(i))
    times.push(Math.round(performance.now() - began))
  }
  return times
}

async function outputFault(session, name) {
  const page = await ready(session)
  const { output, desk } = page
  const seen = []
  output.on('request', request => seen.push(request.method() + ' ' + request.url()))
  await fault(output, name)
  assert.equal(await choose(desk, second), '')
  await outputs(desk, false)
  await kept(page)
  const notice = await alert(desk).locator('p').innerText()
  // A later pose must not make the output read the whole failed model again.
  const reads = () => seen.filter(line => line.endsWith('/model/' + secondId)).length
  await desk.getByText('開く', { exact: true }).click()
  await output.waitForTimeout(500)
  assert.equal(reads(), 1)
  await kept(page)
  await fault(output, '')
  await desk.getByText('出力を読み直す').click()
  await model(output, secondId)
  await outputs(desk, true)
  assert.equal(reads(), 2)
  const key = new URL(session.live.control).hash.slice(1)
  assert(seen.every(line => line.startsWith('GET ') && !line.includes(key)))
  assert(!(await output.content()).includes(key))
  return notice
}

const cases = {
  async 'control rejects a GPU limit and a failed upload before the service changes'(session) {
    const page = await ready(session)
    return rejected(session, page, [['limit', /GPU の上限 64/], ['upload', /WebGL の描画に失敗/]], async name => {
      await fault(page.desk, name)
      const notice = await choose(page.desk, second)
      await fault(page.desk, '')
      return notice
    })
  },

  async 'control rejects files that pass inspection but cannot be shown'(session) {
    const page = await ready(session)
    const expected = [['nodes', /メッシュ|再生できません/], ['image', /画像を読み取れません/], ['invisible', /何も表示されません/]]
    return rejected(session, page, expected, name =>
      choose(page.desk, { name: name + '.inx', mimeType: 'application/octet-stream', buffer: broken[name] }))
  },

  'output keeps its picture over a GPU limit, reports it and reloads': session => outputFault(session, 'limit'),
  'output keeps its picture over a failed upload, reports it and reloads': session => outputFault(session, 'upload'),

  async 'a model that fails only in the output engine is kept out'(session) {
    const page = await ready(session)
    // A direct client can confirm without drawing. The picture still has to survive.
    for (const bytes of Object.values(broken)) {
      const failed = page.output.waitForRequest(request => told(request, sha(bytes), 'failed'))
      assert.equal(await session.post('/model/inx', bytes), 202)
      assert.equal(await session.post('/model/commit', { modelId: 'sha256:' + sha(bytes) }), 204)
      await failed
      await outputs(page.desk, false)
      await kept(page)
    }
    assert.equal(await choose(page.desk, second), '')
    await model(page.output, secondId)
    await outputs(page.desk, true)
  },

  async 'the new model stays when the old one cannot be released'(session) {
    const { output, desk } = await ready(session)
    for (const page of [output, desk]) {
      await page.evaluate(() => {
        document.querySelector('canvas').getContext('webgl2').deleteTexture = () => { throw Error('injected release failure') }
      })
    }
    assert.equal(await choose(desk, second), '')
    for (const page of [output, desk]) {
      await model(page, secondId)
      assert.equal((await read(page)).lost, false)
    }
    await desk.getByText('開く', { exact: true }).click()
    await until(output, () => document.querySelector('canvas').dataset.mouth === '1')
  },

  async 'the mouth control recovers after a failed send'(session) {
    const { output, desk } = await ready(session)
    let failures = 1
    await desk.route('**/manual', async route => {
      if (!failures) return route.continue()
      failures--
      await new Promise(resolve => setTimeout(resolve, 300))
      return route.fulfill({ status: 500 })
    })
    const slide = value => desk.locator('#mouth').evaluate((input, value) => {
      input.valueAsNumber = value
      input.dispatchEvent(new Event('input'))
    }, value)
    await slide(0.25)
    await slide(0.75)
    await until(desk, () => document.querySelector('#notice').textContent)
    assert.equal(await desk.locator('#mouth').inputValue(), '1')
    assert.equal(await desk.locator('#manual-mouth output').innerText(), '1.00')
    await slide(0.5)
    await until(output, () => document.querySelector('canvas').dataset.mouth === '0.5')
    await until(desk, () => !document.querySelector('#notice').textContent)
    await desk.locator('#manual-mouth [data-action=release]').click()
    const { rest } = session.live.snapshot().actor.model.rig.mouth
    await until(output, rest => Number(document.querySelector('canvas').dataset.mouth) === rest, rest)
    assert.deepEqual(session.live.snapshot().actor.manual, {})
  },

  async 'reload reaches the current model while the control page cannot draw it'(session) {
    const page = await ready(session)
    const id = 'sha256:' + sha(broken.nodes)
    assert.equal(await session.post('/model/inx', broken.nodes), 202)
    assert.equal(await session.post('/model/commit', { modelId: id }), 204)
    // One page still shows the old model and the other has nothing to show.
    const blank = await session.desk({ init: faults })
    for (const desk of [page.desk, blank]) {
      await outputs(desk, false)
      assert.equal(await desk.locator('canvas').count(), desk === blank ? 0 : 1)
      const { loadRevision } = session.live.snapshot().actor
      await desk.bringToFront()
      await desk.getByText('出力を読み直す').click()
      await desk.waitForTimeout(500)
      assert(session.live.snapshot().actor.loadRevision > loadRevision, await desk.locator('#notice').innerText())
      assert.equal(await desk.locator('#manual-mouth').evaluate(controls => controls.disabled), true)
    }
    await kept(page)
    await outputs(page.desk, false)
    await page.desk.bringToFront()
    await page.desk.getByText('前のモデルに戻す').click()
    for (const shown of [page.output, page.desk, blank]) await model(shown, firstId)
    await outputs(page.desk, true)
    await until(page.desk, () => !document.querySelector('fieldset').disabled)
  },

  async 'a still picture that is lost comes back by itself on both pages'(session) {
    const page = await witnessed(session)
    const { output, desk, heard, state } = page
    await fault(output, '')
    for (const target of [output, desk]) {
      await lose(target)
      await page.alike(target)
    }
    await outputs(desk, true)
    assert.deepEqual(await failures(desk), [1, 0])
    assert.deepEqual(heard(), ['failed', 'shown'])
    // Nobody operated anything, and the load is still the same attempt.
    assert.equal(session.live.snapshot().revision, state.revision)
    // The current model is still the one to report when the picture that stops belongs to an older one.
    await fault(output, 'upload')
    assert.equal(await choose(desk, second), '')
    await outputs(desk, false)
    await lose(output)
    await output.waitForTimeout(300)
    assert.equal(await alert(desk).isVisible(), true)
  },

  async 'speech reaches an output while it reports a failure'(session) {
    const { output, desk } = await ready(session)
    const { live } = session
    const sent = []
    // Whatever carries the report takes a while. Nothing may be missed in the meantime.
    await output.route(/result=failed/, async route => {
      await new Promise(resolve => setTimeout(resolve, 300))
      await route.continue()
    })
    const timer = setInterval(() => {
      const utteranceId = crypto.randomUUID()
      for (const kind of ['start', 'end']) sent.push(live.publishSpeech(live.sessionId, { kind, utteranceId, epoch: 0, atMs: live.now() }).seq)
    }, 100)
    try {
      await fault(output, 'upload')
      assert.equal(await choose(desk, second), '')
      await outputs(desk, false)
      await fault(output, '')
      await desk.getByText('出力を読み直す').click()
      await model(output, secondId)
      await outputs(desk, true)
    } finally {
      clearInterval(timer)
    }
    await until(output, last => window.heard.at(-1) === last, sent.at(-1))
    assert.deepEqual(await output.evaluate(() => window.heard), sent)
    assert.equal(await output.evaluate(() => window.streams), 1)
    return { packets: sent.length }
  },

  async 'page styles from OBS are blocked and the page is transparent without them'(session) {
    const { output } = await ready(session)
    const result = await output.evaluate(() => {
      const style = document.createElement('style')
      style.textContent = 'body { background-color: rgb(1, 2, 3); }'
      document.querySelector('head').appendChild(style)
      return ['html', 'body', '#stage'].map(name => getComputedStyle(document.querySelector(name)).backgroundColor)
    })
    assert.deepEqual(result, Array(3).fill('rgba(0, 0, 0, 0)'))
    return result
  },

  async 'updates faster than drawing do not hold up a model change'(session) {
    const { output, desk } = await ready(session)
    const { live } = session
    for (const page of [desk, output]) {
      await page.evaluate(() => {
        window.updates = 0
        window.addEventListener('snapshot', () => window.updates++)
        window.draws = 0
        window.addEventListener('pose', () => window.draws++)
      })
    }
    const timer = setInterval(() => {
      const utteranceId = crypto.randomUUID()
      for (const kind of ['start', 'end']) live.publishSpeech(live.sessionId, { kind, utteranceId, epoch: 0, atMs: live.now() })
    }, 10)
    const began = performance.now()
    let ms
    try {
      assert.equal(await choose(desk, second), '')
      await model(output, secondId)
      ms = Math.round(performance.now() - began)
    } finally {
      clearInterval(timer)
    }
    const { revision } = live.snapshot()
    const counts = []
    for (const page of [desk, output]) {
      await until(page, last => document.querySelector('canvas').dataset.revision === last, String(revision))
      counts.push(await page.evaluate(() => ({ updates: window.updates, draws: window.draws })))
    }
    assert(counts.every(({ updates, draws }) => draws && draws < updates), JSON.stringify(counts))
    return { ms, desk: counts[0], output: counts[1] }
  },

  async 'failed tries, the same file again and another failure still lead back to the model that was shown'(session) {
    const { output, desk } = await ready(session)
    await fault(output, 'upload')
    assert.equal(await reports(output, secondId, 'failed', () => choose(desk, second)), 204)
    await outputs(desk, false)
    assert.equal(await reports(output, secondId, 'failed', () => desk.getByText('出力を読み直す').click()), 204)
    for (const _ of [1, 2]) assert.equal(await reports(output, thirdId, 'failed', () => choose(desk, third)), 204)
    // This one never showed the good model, so nothing it draws can be a leftover.
    const fresh = await session.output({ init: `(${faults})(); window.fault = 'upload'` })
    await until(desk, () => /2 件のうち 2 件/.test(document.querySelector('#output-alert p').textContent))
    assert.equal(await fresh.locator('canvas').count(), 0)
    return goBack(session, desk, [output, fresh], thirdId)
  },

  async 'models chosen while no output is open do not replace the one that was shown'(session) {
    const { output, desk } = await ready(session)
    await output.close()
    for (const file of [second, third]) assert.equal(await choose(desk, file), '')
    const again = await session.output({ init: `(${faults})(); window.fault = 'upload'` })
    await outputs(desk, false)
    return goBack(session, desk, [again], thirdId)
  },

  async 'late results of an earlier load change nothing'(session) {
    const { output, desk } = await ready(session)
    const statuses = []
    output.on('response', response => {
      if (response.url().includes('/report?')) statuses.push(response.url().match(/model=(.*?)&/)[1] + response.status())
    })
    const hold = async pattern => {
      let release
      const gate = new Promise(resolve => { release = resolve })
      // The control page opens the file first, for which choose allows 30 s. The output has its own 15 s after that.
      const reached = output.waitForRequest(pattern, { timeout: 45000 })
      await output.route(pattern, async route => { await gate; await route.continue() }, { times: 1 })
      return { reached, release }
    }
    await fault(output, 'upload')
    // Second is still loading when third becomes current. Its failure is no news about third.
    const loading = await hold(new RegExp('/model/' + secondId))
    assert.equal(await choose(desk, second), '')
    await loading.reached
    assert.equal(await choose(desk, third), '')
    assert.equal(await reports(output, thirdId, 'failed', loading.release), 204)
    // Second fails on the output, but the news arrives when the first model is current again.
    const failure = await hold(/\/report\?.*result=failed/)
    assert.equal(await choose(desk, second), '')
    await failure.reached
    await fault(output, '')
    assert.equal(await choose(desk, first), '')
    await until(output, r => Number(document.querySelector('canvas').dataset.revision) >= r, session.live.snapshot().revision)
    assert.equal(await reports(output, firstId, 'shown', failure.release), 204)
    assert.equal(await alert(desk).isVisible(), false)
    // Second is shown, but the news arrives when third is current. Third fails.
    const success = await hold(/\/report\?.*result=shown/)
    assert.equal(await choose(desk, second), '')
    await success.reached
    await fault(output, 'upload')
    assert.equal(await choose(desk, third), '')
    assert.equal(await reports(output, thirdId, 'failed', success.release), 204)
    await outputs(desk, false)
    assert.deepEqual(statuses, [secondId + 409, thirdId + 204, secondId + 409, firstId + 204, secondId + 409, thirdId + 204])
    return goBack(session, desk, [output], thirdId)
  },

  async 'one failing output keeps the model back, also after it reconnects'(session) {
    const { output, desk } = await ready(session)
    const other = await session.output({ init: `(${faults})(); window.fault = 'upload'` })
    await outputs(desk, false)
    const results = [reports(output, secondId, 'shown', () => {}), reports(other, secondId, 'failed', () => {})]
    assert.equal(await choose(desk, second), '')
    assert.deepEqual(await Promise.all(results), [204, 204])
    assert.equal(await reports(other, secondId, 'failed', () => other.reload()), 204)
    await fault(output, 'upload')
    assert.equal(await reports(output, thirdId, 'failed', () => choose(desk, third)), 204)
    return goBack(session, desk, [output, other], thirdId)
  },

  async 'without a model that was shown there is nothing to go back to'(session) {
    const output = await session.output({ init: `(${faults})(); window.fault = 'upload'` })
    const desk = await session.desk({ init: faults })
    for (const [file, id] of [[first, firstId], [second, secondId]]) {
      assert.equal(await reports(output, id, 'failed', () => choose(desk, file)), 204)
      await outputs(desk, false)
      assert.equal(await desk.getByText('前のモデルに戻す').isVisible(), false)
      assert.equal(await session.post('/model/restore', { modelId: id }), 409)
      assert.equal(session.live.snapshot().actor.model.id, id)
    }
  },

  async 'a service that is away or goes away during a send is reported in Japanese until it returns'(session) {
    const { desk } = await ready(session)
    const text = () => desk.locator('#status').innerText()
    const lost = '切断しました。サービスへの再接続を待っています。'
    const down = 'サービスに接続できません。SoulLive が起動しているか確認し、もう一度操作してください。'
    session.live.close()
    await until(desk, lost => document.querySelector('#status').textContent === lost, lost)
    // Drawing again, here for a new size, is no reason to take the notice away.
    for (const width of [1000, 1080]) {
      await desk.setViewportSize({ width, height: 720 })
      await desk.waitForTimeout(700)
      assert.equal(await text(), lost)
    }
    const ms = { stopped: await repeat(desk, down) }
    // The service goes away in the middle of each upload. Everything else still arrives.
    const parts = await start(0, 0)
    let cut = 0
    const broken = createServer(async (req, res) => {
      let size = 0
      if (req.url === '/events') return req.destroy()
      if (req.method === 'POST') {
        return req.on('error', () => {}).on('data', data => { if ((size += data.length) > 100000 && !req.destroyed) cut++, req.destroy() })
      }
      const part = await fetch(new URL(req.url, parts.control))
      res.writeHead(part.status, { 'Content-Type': part.headers.get('content-type') }).end(Buffer.from(await part.arrayBuffer()))
    }).listen(new URL(session.live.control).port, '127.0.0.1')
    await once(broken, 'listening')
    ms.cut = await repeat(desk, down)
    assert(cut >= 12, String(cut))
    assert.equal(await text(), lost)
    broken.closeAllConnections()
    broken.close()
    await once(broken, 'close')
    parts.close()
    return ms
  },

  async 'the key of an earlier start is refused in Japanese until the new address is opened'(session) {
    const { output, desk } = await ready(session)
    session.live.close()
    const live = await start(...[session.live.control, session.live.output].map(url => Number(new URL(url).port)))
    try {
      await until(desk, () => document.querySelector('#status').textContent === 'モデルを選択してください。')
      const ms = await repeat(desk, '起動時の新しい操作用 URL を開いてください。')
      assert.equal(live.snapshot().actor, null)
      const big = { name: 'big.inx', mimeType: 'application/octet-stream', buffer: Buffer.alloc((32 << 20) + 1) }
      assert.equal(await choose(desk, big), 'ファイルの上限は 32 MiB です。')
      // The new address differs only behind the #. The page must not keep the old key.
      await desk.goto(live.control)
      await until(desk, () => !document.querySelector('#notice').textContent && document.querySelector('#status').textContent)
      assert.equal(await choose(desk, second), '')
      await model(output, secondId)
      assert.equal(live.snapshot().actor.model.id, secondId)
      return { ms }
    } finally {
      live.close()
    }
  },

  async 'a picture that is lost while its mouth moves comes back and follows'(session) {
    const page = await witnessed(session)
    const { live } = session
    const { model: { id, rig: { mouth } } } = live.snapshot().actor
    await session.post('/manual', { modelId: id, part: 'mouth', value: null })
    let phase = 0
    const at = share => mouth.min + (mouth.max - mouth.min) * share
    const timer = setInterval(() => live.perform(id, { ai: { mouth: at(Math.abs(Math.sin(phase++ / 9))) } }), 1000 / 60)
    try {
      await page.output.waitForTimeout(500)
      for (const target of [page.output, page.desk]) {
        await lose(target)
        await back(target)
      }
      await page.output.waitForTimeout(500)
    } finally {
      clearInterval(timer)
    }
    live.perform(id, { ai: { mouth: at(0.7) } })
    for (const target of [page.output, page.desk]) await page.alike(target)
    assert.deepEqual(page.heard(), ['failed', 'shown'])
  },

  async 'a picture that is lost while physics runs comes back and moves on'(session) {
    const page = await witnessed(session)
    const { live } = session
    const { model: { id, rig: { yaw } } } = live.snapshot().actor
    const turn = share => live.perform(id, { tracking: { yaw: yaw.max * share } })
    assert.equal(await session.post('/physics', { enabled: true }), 204)
    let share = 1
    turn(share)
    for (const target of [page.output, page.desk]) {
      // A covered window gets hardly any frames, and springs move only with them.
      await target.bringToFront()
      await target.waitForTimeout(300)
      await lose(target)
      await back(target)
      turn(share = -share)
      await until(target, rev => document.querySelector('canvas')?.dataset.revision === rev, String(live.snapshot().revision))
      const digests = new Set()
      for (let i = 0; i < 5; i++) digests.add((await read(target)).digest)
      // Only Iki brings springs to this browser so far. Any other model stays still.
      const swings = first.endsWith('.iki') && JSON.parse(files[0]).physics?.length > 0
      assert(swings ? digests.size > 2 : digests.size === 1, String(digests.size))
    }
    // Two pages never swing in step. Without time they must show the same.
    assert.equal(await session.post('/physics', { enabled: false }), 204)
    for (const target of [page.output, page.desk]) await page.alike(target)
    assert.deepEqual(page.heard(), ['failed', 'shown'])
  },

  async 'a picture that is lost twice in a row comes back twice'(session) {
    const page = await witnessed(session)
    for (const target of [page.output, page.desk]) {
      for (let i = 0; i < 2; i++) {
        await lose(target)
        await back(target)
      }
      await page.alike(target)
    }
    await outputs(page.desk, true)
    assert.deepEqual(page.heard(), ['failed', 'shown', 'failed', 'shown'])
  },

  async 'a picture that is lost while another model loads leaves that model on screen, in either order'(session) {
    const page = await witnessed(session)
    const { output, desk, normal } = page
    const shows = async id => {
      for (const each of [output, normal]) await model(each, id)
      await page.alike(output)
      await outputs(desk, true)
    }
    // The new model fails first, and only then the page hears that the old picture is gone.
    await fault(output, 'upload')
    assert.equal(await choose(desk, second), '')
    await outputs(desk, false)
    await fault(output, '')
    await lose(output)
    await shows(secondId)

    // The old picture goes first, while the new model is still on its way, and then the new one fails once too.
    let held
    const arrived = new Promise(resolve => { held = resolve })
    await output.route('**/model/' + firstId, async route => {
      held()
      await sleepFor(500)
      await route.continue()
    }, { times: 1 })
    assert.equal(await choose(desk, first), '')
    await arrived
    await fault(output, 'upload')
    await lose(output)
    await output.waitForTimeout(700)
    await fault(output, '')
    await shows(firstId)

    // The context of the new model itself goes while it opens.
    await fault(output, 'gone')
    assert.equal(await choose(desk, second), '')
    await shows(secondId)

    // Another model is chosen while the next try is waiting.
    await fault(output, 'limit')
    await lose(output)
    await outputs(desk, false)
    await output.waitForTimeout(300)
    await fault(output, '')
    assert.equal(await choose(desk, first), '')
    await shows(firstId)
    await output.waitForTimeout(5000)
    await shows(firstId)
  },

  async 'a picture that cannot come back is tried a few times and then left to the operator'(session) {
    const page = await witnessed(session)
    const { output, desk, normal, alike } = page
    // Another model takes the place of the first one, which becomes the one to return to.
    assert.equal(await choose(desk, second), '')
    for (const each of [output, normal]) await model(each, secondId)
    const before = page.heard().length
    const reads = []
    output.on('request', request => { if (request.url().endsWith('/model/' + secondId)) reads.push(performance.now()) })
    await fault(output, 'limit')
    await lose(output)
    await outputs(desk, false)
    await output.waitForTimeout(8000)
    const tried = reads.length
    assert(tried >= 2 && tried <= 4, String(tried))
    // States that arrive now do not make it try again.
    for (const text of ['閉じる', '開く']) await desk.getByText(text, { exact: true }).click()
    await output.waitForTimeout(1500)
    assert.equal(reads.length, tried)
    assert(page.heard().slice(before).every(result => result === 'failed'))
    assert.equal(await alert(desk).isVisible(), true)
    assert.equal(await desk.locator('#restore').isVisible(), true)
    // It is possible again, and one click is enough. The model to return to is still the first one.
    await fault(output, '')
    await desk.getByText('出力を読み直す').click()
    await outputs(desk, true)
    await alike(output)
    // Now each new picture is lost at once, so drawing works and nothing stays.
    const attempts = reads.length
    await output.evaluate(() => {
      const mount = document.querySelector('#stage')
      const lose = () => mount.querySelector('canvas')?.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()
      window.spoiler = new MutationObserver(lose)
      window.spoiler.observe(mount, { childList: true })
      lose()
    })
    await output.waitForTimeout(9000)
    const spoiled = reads.length - attempts
    assert(spoiled >= 2 && spoiled <= 4, String(spoiled))
    await output.waitForTimeout(1500)
    assert.equal(reads.length - attempts, spoiled)
    assert.equal(await alert(desk).isVisible(), true)
    await output.evaluate(() => window.spoiler.disconnect())
    await desk.getByText('前のモデルに戻す').click()
    for (const each of [output, normal]) await model(each, firstId)
    await outputs(desk, true)
    return { waits: reads.slice(1, tried).map((at, i) => Math.round(at - reads[i])), spoiled }
  },

  async 'a new picture that is lost while it starts, or at its first drawing, alone, is opened again'(session) {
    const page = await witnessed(session)
    const { output, desk, normal } = page
    for (const [name, file, id] of [['start', second, secondId], ['first', first, firstId]]) {
      await fault(output, name)
      assert.equal(await choose(desk, file), '')
      for (const each of [output, normal]) await model(each, id)
      await page.alike(output)
      await outputs(desk, true)
      // Without this the check could pass although nothing had failed.
      assert.equal(await output.evaluate(() => window.fault), '', name)
    }
  }
}

for (const [i, [name, run]] of Object.entries(cases).entries()) {
  if (only !== undefined && Number(only) !== i) continue
  const session = await open()
  try {
    const detail = await run(session)
    assert.deepEqual(session.errors, [])
    console.log(JSON.stringify({ case: i, name, passed: true, detail }))
  } finally {
    await session.close()
  }
}
