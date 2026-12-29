import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { inspectModel } from '../dist/src/model/inspect.js'
import { choose, composite, open, read, sha, until } from './browser.mjs'

const [file, dir, box] = process.argv.slice(2)
const roi = box?.split(',').map(Number)
if (roi) assert(roi.length === 4 && roi.every(x => Number.isInteger(x) && x >= 0 && x < 640))
if (!file || !dir) throw Error('npm run verify -- MODEL DIRECTORY')
await mkdir(dir, { recursive: true })
const bytes = await readFile(file)
const rig = await inspectModel(bytes, file.split('.').pop().toLowerCase())
const axis = rig.mouth
const id = 'sha256:' + sha(bytes)
const session = await open()
const { live, errors, browser, args, post } = session
try {
  const output = await session.output()
  const desk = await session.desk()
  // Only the address without the key is offered for OBS.
  await desk.getByText('URL をコピー').waitFor()
  assert.equal(await desk.locator('#url').inputValue(), live.output)
  assert.equal(await output.locator('button,input,a,script[src="/control.js"]').count(), 0)
  assert.equal(await choose(desk, file), '')
  await desk.screenshot({ path: dir + '/desk.png' })
  let baseline
  const frames = []
  async function measure(label, value) {
    const canvas = output.locator('canvas')
    for (const page of [output, desk]) {
      await until(page, v => Number(document.querySelector('canvas')?.dataset.mouth) === v,
        Math.fround(value))
    }
    const info = await canvas.evaluate(canvas => {
      const gl = canvas.getContext('webgl2')
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      const { width, height } = canvas
      const data = new Uint8Array(width * height * 4)
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data)
      let transparent = 0, opaque = 0
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] === 0) transparent++
        if (data[i] === 255) opaque++
      }
      return {
        ...canvas.dataset, width, height, dpr: devicePixelRatio, transparent, opaque,
        corners: [0, width - 1, width * (height - 1), width * height - 1].map(i => data[i * 4 + 3]),
        version: gl.getParameter(gl.VERSION), renderer: ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
        alpha: gl.getContextAttributes().alpha,
        maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE), error: gl.getError()
      }
    })
    assert.equal(info.model, id)
    assert.equal(Number(info.rig), axis.uuid)
    assert.equal(Number(info.internal), Math.fround(value))
    assert.equal(info.error, 0)
    assert.match(info.version, /^WebGL 2/)
    assert(info.alpha && info.transparent > 0 && info.opaque > 0)
    assert.deepEqual(info.corners, [0, 0, 0, 0])
    const { pixels } = await read(output)
    baseline ??= pixels
    let changed = 0, mouthPixels = 0
    let left = info.width, right = -1, top = info.height, bottom = -1
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels.readUInt32LE(i) === baseline.readUInt32LE(i)) continue
      const x = (i / 4) % info.width, y = info.height - 1 - Math.floor(i / 4 / info.width)
      changed++
      if (roi && x >= roi[0] && y >= roi[1] && x <= roi[2] && y <= roi[3]) mouthPixels++
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
    await output.screenshot({ path: dir + '/' + label + '.png',
      omitBackground: browser.browserType().name() === 'chromium' })
    const digest = sha(pixels)
    const frame = { label, value, ...info, changed, roi, mouthPixels: roi && mouthPixels,
      bounds: changed ? [left, top, right, bottom] : null, digest }
    console.log(JSON.stringify(frame))
    assert.equal(changed === 0, value === axis.min)
    if (roi) assert.equal(mouthPixels === 0, value === axis.min)
    frames.push(frame)
  }
  await desk.getByText('閉じる', { exact: true }).click()
  await measure('closed', axis.min)
  await desk.locator('#mouth').evaluate((input, half) => {
    input.valueAsNumber = half
    input.dispatchEvent(new Event('input'))
  }, (axis.max + axis.min) / 2)
  await measure('half', (axis.min + axis.max) / 2)
  await desk.getByText('開く', { exact: true }).click()
  await measure('open', axis.max)
  assert.notEqual(frames[1].digest, frames[2].digest)
  await output.reload()
  await measure('reconnected', axis.max)
  assert.equal(frames[2].digest, frames[3].digest)
  await desk.getByText('初期値に戻す').click()
  await measure('rest', axis.rest)
  assert.match(await choose(desk, { name: 'invalid.inp', mimeType: 'application/octet-stream', buffer: Buffer.from([0]) }), /確認/)
  await measure('retained', axis.rest)
  assert.equal(frames[4].digest, frames[5].digest)

  // Each part the model has must move the picture alone and give it back exactly when the hold is released.
  const at = async revision => {
    await until(output, r => Number(document.querySelector('canvas').dataset.revision) >= r, revision)
    return read(output)
  }
  let revision = Number(frames[5].revision)
  const still = await at(revision)
  const moved = {}
  for (const [part, { min, max, rest }] of Object.entries(rig)) {
    const value = max - rest > rest - min ? rest + (max - rest) * 0.7 : rest - (rest - min) * 0.7
    assert.equal(await post('/manual', { modelId: id, part, value }), 204)
    const { pixels } = await at(++revision)
    let changed = 0
    for (let i = 0; i < pixels.length; i += 4) changed += pixels.readUInt32LE(i) !== still.pixels.readUInt32LE(i)
    assert(changed > 0, part)
    assert.equal(await post('/manual', { modelId: id, part, value: null }), 204)
    assert.equal((await at(++revision)).digest, still.digest, part)
    moved[part] = { value, changed }
  }
  console.log(JSON.stringify({ moved }))

  assert.equal(await post('/scene', { x: 0.25, y: -0.125, scale: 0.5 }), 204)
  await at(++revision)
  const placed = await output.locator('canvas').boundingBox()
  assert.deepEqual(placed, { x: 320, y: 80, width: 320, height: 320 })
  assert.equal(await post('/scene', { x: 0, y: 0, scale: 1 }), 204)
  assert.equal((await at(++revision)).digest, still.digest)

  // Time passes only while physics is on. These models have no physics, so the picture must stay the same.
  const paints = page => page.evaluate(async () => {
    const canvas = document.querySelector('canvas')
    let count = 0
    const observer = new MutationObserver(() => count++)
    observer.observe(canvas, { attributeFilter: ['data-revision'] })
    await new Promise(resolve => setTimeout(resolve, 500))
    observer.disconnect()
    return count
  })
  const repaints = [await paints(output)]
  assert.equal(await post('/physics', { enabled: true }), 204)
  await at(++revision)
  repaints.push(await paints(output))
  assert.equal(await post('/physics', { enabled: false }), 204)
  assert.equal((await at(++revision)).digest, still.digest)
  repaints.push(await paints(output))
  assert(repaints[0] === 0 && repaints[1] > 1 && repaints[2] === 0, String(repaints))

  const colors = []
  for (const [name, page] of [['output', output], ['preview', desk]]) {
    for (const background of [[240, 232, 224], [16, 24, 32]]) {
      const result = { page: name, ...await composite(page, background) }
      console.log(JSON.stringify(result))
      colors.push(result)
    }
  }
  assert(colors.every(c => c.transparent > 0 && c.opaque > 0 && c.partial > 0 && c.wrong === 0))
  assert.deepEqual(errors, [])
  await writeFile(dir + '/result.json', JSON.stringify({
    time: new Date().toISOString(), browser: browser.version(), args, id, rig, frames, moved, colors
  }, null, 2) + '\n')
} finally {
  await session.close()
}
