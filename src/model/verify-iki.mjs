// Plays the original Stella through the product: control page, service and read-only output.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import { ikiMaxBytes, readIki } from '../../dist/src/model/iki.js'
import { maxBytes } from '../../dist/src/contract.js'
import { inspectModel } from '../../dist/src/model/inspect.js'
import { choose, open, read, sha, until } from '../../tools/browser.mjs'
import { measure } from './measure-iki.mjs'

const [file] = process.argv.slice(2)
if (!file) throw Error('npm run verify:iki -- /path/to/stella.iki')
const stella = await readFile(file)
const id = 'sha256:' + sha(stella)
assert.equal(ikiMaxBytes, maxBytes)
assert.equal(id, 'sha256:89769ffab847b86c6eeef1418980d465bc465976b95d65bb0466e9abc0edb917')
const iki = readIki(stella)
const original = JSON.parse(stella)
assert.equal(iki.axes.length, 37)
assert.equal(iki.model.textures.length, 3)
assert.equal(original.physics.length, 9)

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
const refused = {
  truncated: stella.subarray(0, -100),
  version: edit({ version: 2 }),
  external: edit({ textures: [{ source: '/outside.png' }, ...original.textures.slice(1)] }),
  duplicate: edit({ parameters: [...original.parameters, original.parameters[0]] }),
  range: edit({ parameters: original.parameters.map(p => p.id === iki.mouth.name ? { ...p, default: 3 } : p) }),
  dimensions: texture(big),
  crc: badCrc,
  // Well formed as a file, but its pixels cannot be read.
  pixels: texture(png)
}

const session = await open()
const { live, post } = session
try {
  // Makes the driver itself refuse an image while window.fault is set.
  const init = () => {
    const gl = WebGL2RenderingContext.prototype
    const { texImage2D } = gl
    gl.texImage2D = function (...args) {
      if (!window.fault || args.length !== 6) return texImage2D.apply(this, args)
      return texImage2D.call(this, args[0], 0, args[2], -1, 1, 0, args[3], args[4], null)
    }
  }
  const output = await session.output({ init })
  const desk = await session.desk({ init })
  assert.equal(await choose(desk, file), '')
  const shown = (page, revision) =>
    until(page, r => Number(document.querySelector('canvas')?.dataset.revision) >= r, revision)
  await shown(output, 1)
  assert.equal((await fetch(live.output + 'contract.js')).status, 404)
  const { model } = live.snapshot().actor
  assert.deepEqual([model.id, model.format, Object.keys(model.rig).sort()],
    [id, 'iki', ['leftEye', 'mouth', 'pitch', 'rightEye', 'roll', 'yaw']])

  // The whole rig, physics and recovery, read back from the engine that the output page itself loads.
  const measured = await output.evaluate(measure, { id, mouth: iki.mouth })
  assert.deepEqual(measured.rig, original.parameters.map((p, i) => ({
    uuid: i + 1, name: p.id, label: p.name, component: 0, min: p.min, max: p.max,
    rest: p.default, value: p.default, internal: p.default
  })))
  console.log(JSON.stringify({ browser: session.browser.version(), id, ...measured, rig: measured.rig.length }))

  const rest = await read(output)
  assert.equal(await post('/manual', { modelId: id, part: 'mouth', value: 1 }), 204)
  await shown(output, 2)
  const opened = await read(output)
  assert.notEqual(opened.digest, rest.digest)
  async function kept(kind) {
    const now = await read(output)
    assert.equal(now.digest, opened.digest, kind)
    assert.equal(now.model, id)
    assert.equal(live.snapshot().revision, 2)
  }
  for (const [kind, buffer] of Object.entries(refused)) {
    await assert.rejects(inspectModel(buffer, 'iki'), undefined, kind)
    const notice = await choose(desk, { name: kind + '.iki', mimeType: 'application/json', buffer })
    assert(notice, kind)
    assert.equal(await post('/model/iki', buffer), 400, kind)
    await kept(kind)
    console.log(JSON.stringify({ kind, notice }))
  }
  // Only this GPU refuses it: first on the control page, which sends nothing, then on the output alone.
  const other = { name: 'other.iki', mimeType: 'application/json', buffer: edit({ name: 'other' }) }
  const fault = (page, on) => page.evaluate(on => { window.fault = on }, on)
  await fault(desk, true)
  assert.match(await choose(desk, other), /描画できません/)
  await kept('upload')
  await fault(desk, false)
  await fault(output, true)
  assert.equal(await choose(desk, other), '')
  await until(desk, () => !document.querySelector('#output-alert').hidden)
  assert.equal((await read(output)).digest, opened.digest)
  await desk.getByText('前のモデルに戻す').click()
  await until(desk, () => document.querySelector('#output-alert').hidden)
  await shown(output, 4)
  assert.equal((await read(output)).digest, rest.digest)

  // Real time instead of the test clock above: the head turns, and the hair keeps moving after the pose stands still.
  // A covered window may stop its animation frames.
  await output.bringToFront()
  assert.equal(await post('/physics', { enabled: true }), 204)
  // Physics starts at rest in the first pose it is given. That has to be the pose before the head turns.
  await shown(output, 5)
  assert.equal(await post('/manual', { modelId: id, part: 'yaw', value: 20 }), 204)
  await shown(output, 6)
  const early = await read(output)
  await output.waitForTimeout(400)
  const later = await read(output)
  assert.notEqual(early.digest, later.digest)
  assert.equal(early.revision, later.revision)
  assert.equal(await post('/manual', { modelId: id, part: 'yaw', value: null }), 204)
  assert.equal(await post('/physics', { enabled: false }), 204)
  await shown(output, 8)
  assert.equal((await read(output)).digest, rest.digest)
  assert.deepEqual(session.errors, [])
  console.log(JSON.stringify({ passed: true, rest: rest.digest, open: opened.digest }))
} finally {
  await session.close()
}
