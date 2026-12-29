import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { crc32 } from 'node:zlib'
import { chromium } from 'playwright'
import { ikiMaxBytes, readIki } from '../../dist/src/model/iki.js'
import { maxBytes } from '../../dist/src/contract.js'
import { measure, composition } from './measure-iki.mjs'

if (!process.argv[2]) throw Error('node src/model/verify-iki.mjs /path/to/stella.iki')
const files = new Map([
  ['/', 'web/output.html'],
  ['/view.js', 'dist/src/view.js'],
  ['/style.css', 'web/style.css'],
  ['/model/iki-player.js', 'web/model/iki-player.js'],
  ['/model/iki.js', 'dist/src/model/iki.js'],
  ['/model/iki-format.js', 'dist/src/model/iki-format.js'],
  ['/model/iki-engine.js', 'dist/src/model/iki-engine.js']
])
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const stella = await readFile(process.argv[2])
assert.equal(ikiMaxBytes, maxBytes)
assert.equal(sha(stella), 'sha256:89769ffab847b86c6eeef1418980d465bc465976b95d65bb0466e9abc0edb917')
const iki = readIki(stella)
const original = JSON.parse(stella)
assert.equal(iki.axes.length, 37)
assert.equal(iki.model.textures.length, 3)
assert.equal(original.physics.length, 9)
let model, events
const server = createServer(async (req, res) => {
  if (req.headers.host !== host || req.method !== 'GET') return res.writeHead(403).end()
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
  // Only the local harness supplies this adapter. The shared format switch stays with integration.
  if (req.url === '/model/player.js') {
    res.setHeader('Content-Type', 'text/javascript')
    return res.end(`import { openIki } from './iki-player.js'
      export const readings = new WeakMap()
      export async function openPlayer(bytes, format, axis) {
        if (format !== 'iki') throw Error('expected iki')
        const player = await openIki(bytes, axis)
        readings.set(player.canvas, player.axes)
        return player
      }`)
  }
  if (req.url === '/events') {
    events = res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    events.write(': connected\n\n')
    return
  }
  if (model && req.url === '/model/' + model.id) return res.end(model.bytes)
  const path = files.get(req.url)
  if (!path) return res.writeHead(404).end()
  const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', wasm: 'application/wasm' }
  res.setHeader('Content-Type', mime[path.split('.').pop()])
  res.end(await readFile(path))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const host = '127.0.0.1:' + server.address().port
let browser
try {
  const args = process.env.SWIFTSHADER === '1' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []
  browser = await chromium.launch({ args })
  const page = await browser.newPage({ viewport: { width: 640, height: 640 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('http://' + host)
  assert.equal((await page.request.get('http://' + host + '/contract.js')).status(), 404)
  const id = sha(stella)
  model = { bytes: stella, id }
  const result = await page.evaluate(measure, { id, mouth: iki.mouth })
  assert.deepEqual(result.rig, original.parameters.map((p, i) => ({
    uuid: i + 1, name: p.id, label: p.name, component: 0, min: p.min, max: p.max,
    rest: p.default, value: p.default, internal: p.default
  })))
  console.log(JSON.stringify({ browser: browser.version(), id, ...result }))

  // Exercise the actual compiled view's swap-on-success path with a fresh model id per failure.
  let revision = 0
  function notify(bytes, mouth = 1) {
    const id = sha(bytes)
    model = { bytes, id }
    const actor = { model: { id, format: 'iki', mouth: iki.mouth }, mouth }
    events.write('data: ' + JSON.stringify({ revision: ++revision, actor }) + '\n\n')
  }
  notify(stella)
  const canvas = page.locator('#stage canvas')
  await canvas.waitFor({ timeout: 10000 })
  const capture = () => canvas.evaluate(async canvas => {
    const { readings } = await import('/model/player.js')
    const values = readings.get(canvas)().map(a => a.value)
    const gl = canvas.getContext('webgl2')
    const pixels = new Uint8Array(canvas.width * canvas.height * 4)
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    const hash = await crypto.subtle.digest('SHA-256', pixels)
    return { ...canvas.dataset, values, digest: [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join('') }
  })
  const open = await capture()
  assert.equal(open.model, sha(stella))
  assert.equal(open.internal, '1')
  assert.equal(open.values[iki.mouth.uuid - 1], 1)
  for (const background of [[16, 24, 32], [240, 232, 224]]) {
    await page.evaluate(rgb => { document.body.style.backgroundColor = 'rgb(' + rgb.join(',') + ')' }, background)
    const png = (await page.screenshot()).toString('base64')
    const colors = await page.evaluate(composition, { png, background })
    console.log(JSON.stringify(colors))
    assert(colors.premultiplied && colors.partial > 0 && colors.maxError <= 2)
  }
  const edit = changes => Buffer.from(JSON.stringify({ ...original, ...changes }))
  const texture = png => edit({ textures: [{ source: 'data:image/png;base64,' + png.toString('base64') },
    ...original.textures.slice(1)] })
  const png = Buffer.from(original.textures[0].source.split(',')[1], 'base64')
  const big = Buffer.from(png)
  big.writeUInt32BE(8193, 16)
  big.writeUInt32BE(crc32(big.subarray(12, 29)), 29)
  const data = png.indexOf('IDAT')
  const end = data + 4 + png.readUInt32BE(data - 4)
  png[data + 4] = 0
  const badCrc = texture(png)
  png.writeUInt32BE(crc32(png.subarray(data, end)), end)
  for (const [kind, bytes] of [
    ['truncated', stella.subarray(0, -100)], ['oversize', Buffer.alloc(maxBytes + 1)],
    ['version', edit({ version: 2 })], ['external', edit({ textures: [{ source: '/outside.png' }, ...original.textures.slice(1)] })],
    ['duplicate', edit({ parameters: [...original.parameters, original.parameters[0]] })],
    ['range', edit({ parameters: original.parameters.map(p => p.id === iki.mouth.name ? { ...p, default: 3 } : p) })],
    ['dimensions', texture(big)], ['crc', badCrc], ['decode', texture(png)]
  ]) {
    if (kind !== 'decode') assert.throws(() => readIki(bytes))
    else readIki(bytes)
    const failed = page.waitForEvent('console', { predicate: msg =>
      msg.type() === 'error' && msg.location().url.endsWith('/view.js'), timeout: 8000 })
    notify(bytes)
    await failed
    const retained = await capture()
    assert.deepEqual(retained, open)
    console.log(JSON.stringify({ kind, retained }))
  }
  notify(stella, 0)
  await page.waitForFunction(() => document.querySelector('canvas')?.dataset.internal === '0')
  const returned = await capture()
  assert.notEqual(returned.digest, open.digest)
  assert.equal(returned.digest, result.digest)
  assert.deepEqual(returned.values, iki.axes.map(a => a.rest))
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ returned }))
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
