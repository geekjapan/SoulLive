import { createHash } from 'node:crypto'
import { chromium, firefox } from 'playwright'
import { start } from '../dist/src/server.js'

export const sha = bytes => createHash('sha256').update(bytes).digest('hex')

/** Both browsers keep their own sandbox. BROWSER=firefox needs a display, because headless Firefox may lack WebGL 2. */
export async function open() {
  const args = process.env.SWIFTSHADER === '1' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []
  const browser = process.env.BROWSER === 'firefox'
    ? await firefox.launch({ headless: false })
    : await chromium.launch({ args, chromiumSandbox: true })
  const live = await start(0, 0)
  const { origin, hash } = new URL(live.control)
  const errors = []
  async function page(url, { init, width = 640, height = 640 } = {}) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    context.setDefaultTimeout(15000)
    const page = await context.newPage()
    if (init) await page.addInitScript(init)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', msg => {
      if (msg.type() === 'error') console.error(msg.text().replaceAll(live.control, '[control]').slice(0, 300))
    })
    await page.goto(url)
    return page
  }
  async function post(path, body) {
    const raw = body instanceof Uint8Array ? body : JSON.stringify(body)
    const headers = { Origin: origin, 'X-Control-Key': hash.slice(1) }
    return (await fetch(origin + path, { method: 'POST', headers, body: raw })).status
  }
  return {
    browser, args, live, errors, page, post,
    desk: options => page(live.control, { width: 1080, height: 720, ...options }),
    output: options => page(live.output, options),
    async close() {
      await browser.close()
      live.close()
    }
  }
}

/** Polls on a timer. A covered window may stop its animation frames, which is Playwright's default clock. */
export const until = (page, test, arg, timeout = 8000) => page.waitForFunction(test, arg, { timeout, polling: 50 })

/** Selects a file on the control page and returns the notice once the page has finished with it. */
export async function choose(desk, file) {
  await desk.locator('#file').setInputFiles(file)
  await until(desk, () => !document.querySelector('#file').disabled &&
    (document.querySelector('canvas') || document.querySelector('#notice').textContent), null, 30000)
  return desk.locator('#notice').innerText()
}

export const read = page => page.locator('canvas').evaluate(canvas => {
  const gl = canvas.getContext('webgl2')
  const { width, height } = canvas
  const data = new Uint8Array(width * height * 4)
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data)
  let binary = ''
  for (let i = 0; i < data.length; i += 32768) binary += String.fromCharCode(...data.subarray(i, i + 32768))
  return { ...canvas.dataset, width, height, lost: gl.isContextLost(), rgba: btoa(binary) }
}).then(({ rgba, ...info }) => {
  const pixels = Buffer.from(rgba, 'base64')
  return { ...info, pixels, digest: sha(pixels) }
})

/** Compares what the browser shows over an opaque color with premultiplied source-over of the canvas pixels. */
export async function composite(page, background) {
  await page.evaluate(rgb => {
    // Whole pixels at the corner keep the screenshot and the canvas aligned.
    Object.assign(document.querySelector('#stage').style, { position: 'fixed', left: 0, top: 0, border: 0, borderRadius: 0,
      width: '320px', height: '320px', minHeight: 0, zIndex: 9, background: `rgb(${rgb.join(',')})` })
  }, background)
  // A covered window skips layout callbacks. Bring the page forward so that it notices the new size.
  await page.bringToFront()
  await until(page, () => document.querySelector('canvas').width === 320 &&
    document.querySelector('canvas').height === 320)
  const png = (await page.screenshot({ clip: { x: 0, y: 0, width: 320, height: 320 } })).toString('base64')
  const { pixels } = await read(page)
  const shown = Buffer.from(await page.evaluate(async png => {
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { colorSpaceConversion: 'none' })
    const context = new OffscreenCanvas(320, 320).getContext('2d')
    context.drawImage(image, 0, 0)
    return Array.from(context.getImageData(0, 0, 320, 320).data)
  }, png))
  const result = { background, transparent: 0, opaque: 0, partial: 0, wrong: 0, maxError: 0, worst: null }
  for (let y = 0; y < 320; y++) {
    for (let x = 0; x < 320; x++) {
      const from = ((319 - y) * 320 + x) * 4, to = (y * 320 + x) * 4
      const alpha = pixels[from + 3]
      result[alpha === 0 ? 'transparent' : alpha === 255 ? 'opaque' : 'partial']++
      const error = Math.max(...background.map((color, i) =>
        Math.abs(shown[to + i] - pixels[from + i] - color * (1 - alpha / 255))))
      if (error > 2) result.wrong++
      if (error > result.maxError) {
        result.maxError = error
        result.worst = { x, y, canvas: [...pixels.subarray(from, from + 4)], shown: [...shown.subarray(to, to + 3)] }
      }
    }
  }
  return result
}
