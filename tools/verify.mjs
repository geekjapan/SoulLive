import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { start } from '../dist/src/server.js'
import { inspect } from '../dist/src/model/inspect.js'

const [file, dir, box] = process.argv.slice(2)
const roi = box?.split(',').map(Number)
if (roi) assert(roi.length === 4 && roi.every(x => Number.isInteger(x) && x >= 0 && x < 640))
if (!file || !dir) throw Error('npm run verify -- MODEL DIRECTORY')
await mkdir(dir, { recursive: true })
const bytes = await readFile(file)
const axis = inspect(bytes)
const id = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const live = await start(0, 0)
const args = process.env.SWIFTSHADER === '1' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []
const browser = await chromium.launch({ args })
try {
  const desk = await browser.newPage({ viewport: { width: 1080, height: 720 } })
  const output = await browser.newPage({ viewport: { width: 640, height: 640 } })
  const errors = []
  for (const page of [desk, output]) {
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', msg => {
      if (msg.type() === 'error') console.error(msg.text().replaceAll(live.control, '[control]'))
    })
  }
  await output.goto(live.output)
  await desk.goto(live.control)
  assert.equal(await desk.locator('a').getAttribute('href'), live.output)
  assert.equal(await output.locator('button,input,a,script[src="/control.js"]').count(), 0)
  await desk.locator('#file').setInputFiles(file)
  await desk.waitForFunction(() => document.querySelector('canvas') ||
    document.querySelector('#notice').innerText && !document.querySelector('#file').disabled)
  assert.equal(await desk.locator('#notice').innerText(), '')
  await desk.screenshot({ path: dir + '/desk.png' })
  let baseline
  const frames = []
  async function measure(label, value) {
    const canvas = output.locator('canvas')
    for (const page of [output, desk]) {
      await page.waitForFunction(v => Number(document.querySelector('canvas')?.dataset.mouth) === v,
        Math.fround(value), { timeout: 8000 })
    }
    const { rgba, ...info } = await canvas.evaluate(canvas => {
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
        alpha: gl.getContextAttributes().alpha, error: gl.getError(), rgba: data.toBase64()
      }
    })
    assert.equal(info.model, id)
    assert.equal(Number(info.rig), axis.uuid)
    assert.equal(Number(info.internal), Math.fround(value))
    assert.equal(info.error, 0)
    assert.match(info.version, /^WebGL 2/)
    assert(info.alpha && info.transparent > 0 && info.opaque > 0)
    assert.deepEqual(info.corners, [0, 0, 0, 0])
    const pixels = Buffer.from(rgba, 'base64')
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
    await output.screenshot({ path: dir + '/' + label + '.png', omitBackground: true })
    const digest = createHash('sha256').update(pixels).digest('hex')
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
  await desk.locator('#file').setInputFiles({ name: 'invalid.inp', mimeType: 'application/octet-stream', buffer: Buffer.from([0]) })
  await desk.waitForFunction(() => document.querySelector('#notice').innerText.includes('確認'))
  await measure('retained', axis.rest)
  assert.equal(frames[4].digest, frames[5].digest)
  assert.deepEqual(errors, [])
  await writeFile(dir + '/result.json', JSON.stringify({
    time: new Date().toISOString(), browser: browser.version(), args, id, axis, frames
  }, null, 2) + '\n')
} finally {
  await browser.close()
  live.close()
}
