import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createServer, request, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { firefox, type BrowserContext, type Page } from 'playwright'
import { start } from '../src/server.js'
import { Receiver, type Notice, type Packet, type Played, type Refusal, type Reserved } from '../src/obs/receiver.js'

type Event<T = Packet> = T extends unknown ? Omit<T, 'sessionId' | 'seq'> : never

/** A receiver with a hand-driven clock. The page's clock runs 1000 ms ahead of the session's. */
function setup(t: TestContext, played: Played | Refusal = { lagMs: 0, skippedMs: 0 }) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let nowMs = 1000, seq = 0
  const seen: {
    caption: string, sounding: null | { sound: string, atMs: number }, heard: string[], notices: Notice[]
    loads: Map<string, { signal: AbortSignal, done(): void, fail(): void }>
  } = { caption: '', sounding: null, heard: [], notices: [], loads: new Map() }
  const receiver = new Receiver<string>({
    now: () => nowMs,
    caption: text => { seen.caption = text },
    notify: notice => seen.notices.push(notice),
    load: (audioId, signal) => new Promise((resolve, reject) => {
      seen.loads.set(audioId, {
        signal, fail: () => reject(Error()),
        done: () => resolve(new TextEncoder().encode(audioId).buffer as ArrayBuffer)
      })
    }),
    voice: {
      decode: async data => new TextDecoder().decode(data),
      play(sound, atMs) {
        if (typeof played === 'string') return played
        seen.sounding = { sound, atMs }
        seen.heard.push(sound)
        return played
      },
      stop() { seen.sounding = null }
    }
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  return {
    receiver, seen, flush,
    get seq() { return seq },
    pass(ms: number) {
      nowMs += ms
      t.mock.timers.tick(ms)
    },
    sync: (epoch = 0, sessionId = 's', delayMs = 0) =>
      receiver.sync({ sessionId, sentAtMs: nowMs - 1000 - delayMs, speech: { epoch, seq } }),
    send: (event: Event, sessionId = 's') => receiver.receive({ ...event, sessionId, seq: ++seq } as Packet),
    async speak(id: string, { epoch = 0, atMs = nowMs - 1000 } = {}) {
      const said = { caption: '字幕 ' + id, audioId: id, sessionId: 's', seq: ++seq }
      receiver.receive({ kind: 'start', utteranceId: id, epoch, atMs, ...said })
      seen.loads.get(id)?.done()
      await flush()
    }
  }
}

test('発話をセッションの時計で鳴らし、字幕と一緒に終える', async t => {
  const { receiver, seen, sync, send, speak, pass } = setup(t)
  sync(0, 's', 40)
  sync(0, 's', 3)
  sync(0, 's', 25)
  pass(100)
  await speak('a')
  // The quickest delivery took 3 ms, so the page's clock is taken to be 1003 ms ahead.
  assert.deepEqual(seen.sounding, { sound: 'a', atMs: 1103 })
  pass(3)
  assert.equal(seen.caption, '字幕 a')
  assert.deepEqual(seen.notices, [{ kind: 'playing', utteranceId: 'a', epoch: 0, lagMs: 0, skippedMs: 0 }])
  // A Snapshot for another scene or pose changes nothing.
  sync()
  assert.equal(seen.heard.length, 1)
  send({ kind: 'end', utteranceId: 'other', epoch: 0, atMs: 103 })
  assert(seen.sounding)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 103 })
  pass(3)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  receiver.disconnect()
})

test('取消は再生・字幕・読込中・予約をすべて止め、次の世代だけを通す', async t => {
  const { receiver, seen, sync, send, speak, pass, flush } = setup(t)
  sync()
  await speak('playing')
  receiver.reserve({ sessionId: 's', epoch: 0, utteranceId: 'later', audioId: 'later' })
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 })
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  assert(seen.loads.get('later')!.signal.aborted)
  await speak('later')
  receiver.reserve({ sessionId: 's', epoch: 0, utteranceId: 'stale', audioId: 'stale' })
  assert(!seen.loads.has('stale'))
  assert.deepEqual(seen.heard, ['playing'])

  // Cancelled while its audio was still loading.
  send({ kind: 'start', utteranceId: 'loading', epoch: 1, atMs: 0, caption: 'x', audioId: 'loading' })
  send({ kind: 'cancelAll', epoch: 2, atMs: 0 })
  assert(seen.loads.get('loading')!.signal.aborted)
  seen.loads.get('loading')!.done()
  await flush()
  pass(50)
  assert.deepEqual(seen.heard, ['playing'])
  assert.equal(seen.caption, '')

  await speak('next', { epoch: 2 })
  assert.deepEqual(seen.sounding, { sound: 'next', atMs: 1050 })
  // The start of a newer generation and a Snapshot both prove a cancellation that was not seen.
  await speak('newer', { epoch: 3 })
  assert.deepEqual(seen.heard, ['playing', 'next', 'newer'])
  sync(4)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
})

test('再接続・別セッション・取りこぼし・重複では過去の発話を戻さない', async t => {
  const page = setup(t)
  const { receiver, seen, sync, send, speak, pass } = page
  await speak('unsynced')
  sync()
  pass(100)
  await speak('a')
  receiver.disconnect()
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  await speak('offline')
  pass(100)
  sync()
  await speak('a')
  await speak('before', { atMs: 150 })
  assert.deepEqual(seen.heard, ['a'])
  await speak('b')
  receiver.receive({ kind: 'cancelAll', epoch: 1, atMs: 0, sessionId: 's', seq: page.seq })
  send({ kind: 'cancelAll', epoch: 1, atMs: 0 }, 'old')
  assert.deepEqual(seen.sounding, { sound: 'b', atMs: 1200 })

  // The Snapshot counts an event that did not arrive. It may have been the end.
  receiver.sync({ sessionId: 's', sentAtMs: 200, speech: { epoch: 0, seq: page.seq + 1 } })
  assert.equal(seen.sounding, null)
  sync(0, 'restarted')
  await speak('c')
  assert.deepEqual(seen.heard, ['a', 'b'])
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 300, caption: '新しいセッション' }, 'restarted')
  pass(100)
  assert.equal(seen.caption, '新しいセッション')
})

test('画面から外れている間の発話は、戻った後も出さない', async t => {
  const { receiver, seen, sync, speak, pass } = setup(t)
  sync()
  await speak('a')
  receiver.show(false)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')
  pass(100)
  await speak('hidden')
  pass(100)
  receiver.show(true)
  await speak('hidden')
  await speak('during', { atMs: 150 })
  assert.deepEqual(seen.heard, ['a'])
  assert.equal(seen.caption, '')
  await speak('b')
  assert.deepEqual(seen.heard, ['a', 'b'])
})

test('先読みは一度だけ読み込み、始まるまで音も字幕も出さない', async t => {
  const { receiver, seen, sync, speak, flush } = setup(t)
  sync()
  const reserved: Reserved = { sessionId: 's', epoch: 0, utteranceId: 'a', audioId: 'a' }
  receiver.reserve(reserved)
  const first = seen.loads.get('a')!
  first.done()
  receiver.reserve(reserved)
  await flush()
  assert.deepEqual(seen.heard, [])
  assert.equal(seen.caption, '')
  await speak('a')
  receiver.reserve(reserved)
  assert.equal(seen.loads.get('a'), first)
  assert.deepEqual(seen.heard, ['a'])
})

test('音が出せない時も字幕は出し、理由だけを知らせる', async t => {
  for (const reason of ['blocked', 'elsewhere', 'late', 'failed'] as const) {
    await t.test(reason, async t => {
      const { seen, sync, send, flush } = setup(t, reason === 'failed' ? undefined : reason)
      sync()
      send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 0, caption: '読める', audioId: 'a' })
      if (reason === 'failed') seen.loads.get('a')!.fail()
      else seen.loads.get('a')!.done()
      await flush()
      assert.deepEqual(seen.notices, [{ kind: 'silent', utteranceId: 'a', epoch: 0, reason }])
      assert.equal(seen.caption, '読める')
    })
  }
})

test('文ごとの字幕を切り替え、遅れて鳴り始めた声は最後まで鳴らす', async t => {
  const { seen, sync, send, pass, flush } = setup(t, { lagMs: 30, skippedMs: 0 })
  sync()
  const captions = [{ atMs: 0, text: '一つ目。' }, { atMs: 500, text: '二つ目。' }]
  send({ kind: 'start', utteranceId: 'a', epoch: 0, atMs: 0, caption: '全文', captions, audioId: 'a' })
  seen.loads.get('a')!.done()
  await flush()
  assert.equal(seen.caption, '一つ目。')
  pass(500)
  assert.equal(seen.caption, '二つ目。')
  pass(500)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 1000 })
  pass(29)
  assert(seen.sounding)
  pass(1)
  assert.equal(seen.sounding, null)
  assert.equal(seen.caption, '')

  send({ kind: 'start', utteranceId: 'b', epoch: 0, atMs: 1030, captions })
  assert.equal(seen.caption, '一つ目。')
  send({ kind: 'cancelAll', epoch: 1, atMs: 1030 })
  pass(1000)
  assert.equal(seen.caption, '')
})

test('時計の見積もりが途中で良くなっても、鳴っている発話の終わりを早めない', async t => {
  const { seen, sync, send, speak, pass } = setup(t)
  sync(0, 's', 40)
  await speak('a')
  sync(0, 's', 0)
  send({ kind: 'end', utteranceId: 'a', epoch: 0, atMs: 0 })
  pass(39)
  assert.deepEqual(seen.sounding, { sound: 'a', atMs: 1040 })
  pass(1)
  assert.equal(seen.sounding, null)
})

// The rest needs a browser and a display, so it runs only on request:
// SOULLIVE_OBS_EVIDENCE=<new directory> SOULLIVE_OBS_MODEL=<INP or INX> node --test dist/test/obs.test.js
const { SOULLIVE_OBS_EVIDENCE: evidence, SOULLIVE_OBS_MODEL: modelFile } = process.env
const skip = evidence && modelFile ? false : 'SOULLIVE_OBS_EVIDENCE と SOULLIVE_OBS_MODEL がない'

function tone(ms: number, rate = 48000) {
  const count = Math.round(rate * ms / 1000)
  const wav = Buffer.alloc(44 + count * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(36 + count * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(count * 2, 40)
  // It starts at its peak, so the first sample marks the start.
  const step = 2 * Math.PI * 440 / rate
  for (let i = 0; i < count; i++) wav.writeInt16LE(Math.round(9000 * Math.cos(step * i)), 44 + i * 2)
  return wav
}

// The page of an output with the voice and the caption connected the way the entry is asked to do it.
const entry = `
import { openOutput } from '/obs/page.js'
const receiver = openOutput({
  parent: document.body,
  load: async (id, signal) => {
    const response = await fetch('/audio/' + encodeURIComponent(id), { signal })
    if (!response.ok) throw Error()
    return response.arrayBuffer()
  },
  notify: notice => probe.notices.push(notice)
})
const events = new EventSource('/speech')
events.onmessage = event => { receiver.sync(JSON.parse(event.data)); probe.synced++ }
events.addEventListener('speech', event => receiver.receive(JSON.parse(event.data)))
events.addEventListener('reserved', event => receiver.reserve(JSON.parse(event.data)))
events.onerror = () => { receiver.disconnect(); probe.lost++ }
`
// Listens to what reaches the destination. Each block keeps its peak and its first and last sound in context time.
const tap = `registerProcessor('tap', class extends AudioWorkletProcessor {
  process([[samples = []]]) {
    let first = -1, last = -1, peak = 0
    samples.forEach((x, i) => {
      if (Math.abs(x) < 1e-4) return
      if (first < 0) first = i
      last = i
      peak = Math.max(peak, Math.abs(x))
    })
    if (peak) this.port.postMessage([currentTime + first / sampleRate, currentTime + (last + 1) / sampleRate, peak])
    return true
  }
})`
/** What one page did, in wall time. */
interface Probe {
  notices: Notice[]
  synced: number
  lost: number
  /** First sound, last sound and peak of each audio block. Then the first two again, in the context's own time. */
  sounds: number[][]
  captions: [number, string][]
  mouths: [number, number][]
  frames: number[]
  state(): string
}
function observe() {
  const probe: Probe = {
    notices: [], synced: 0, lost: 0, sounds: [], captions: [], mouths: [], frames: [], state: () => ''
  }
  Object.assign(window, { probe })
  const Context = AudioContext
  window.AudioContext = class extends Context {
    constructor() {
      super()
      probe.state = () => this.state
      const connect = AudioNode.prototype.connect as (...args: unknown[]) => AudioNode
      let node: AudioWorkletNode | undefined
      AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
        if (args[0] instanceof AudioDestinationNode && node) connect.call(this, node)
        return connect.apply(this, args)
      } as typeof AudioNode.prototype.connect
      void this.audioWorklet.addModule('/tap.js').then(() => {
        node = new AudioWorkletNode(this, 'tap')
        node.port.onmessage = ({ data: [first, last, peak] }) => {
          const wall = performance.timeOrigin + performance.now() + (this.outputLatency - this.currentTime) * 1000
          probe.sounds.push([wall + first * 1000, wall + last * 1000, peak, first * 1000, last * 1000])
        }
        document.documentElement.dataset.tap = 'ready'
      })
    }
  }
  let caption = '', mouth: number | undefined
  requestAnimationFrame(function frame() {
    const wall = performance.timeOrigin + performance.now()
    probe.frames.push(wall)
    const line = document.querySelector<HTMLElement>('.caption')
    const text = line?.checkVisibility() ? line.textContent! : ''
    if (text !== caption) probe.captions.push([wall, caption = text])
    const value = Number(document.querySelector('canvas')?.dataset.mouth)
    if (value !== mouth && !Number.isNaN(value)) probe.mouths.push([wall, mouth = value])
    requestAnimationFrame(frame)
  })
}
declare const probe: Probe

/** The real output service with speech beside it, under the same host rule and policy. */
async function stage(t: TestContext) {
  const live = await start(0, 0)
  const control = new URL(live.control)
  const post = async (path: string, body: string | Uint8Array<ArrayBuffer>) => {
    const headers = { Origin: control.origin, 'X-Control-Key': control.hash.slice(1) }
    assert.equal((await fetch(control.origin + path, { method: 'POST', headers, body })).status, 204)
  }
  const model = new Uint8Array(await readFile(modelFile!))
  await post('/model/' + modelFile!.split('.').pop(), model)
  const snapshot = JSON.parse((await firstEvent(live.output + 'events')).replace(/^data: /, ''))
  const { id: modelId, mouth } = snapshot.actor.model
  const policy = (await fetch(live.output)).headers.get('content-security-policy')!

  const wall = () => performance.timeOrigin + performance.now()
  const startedAt = wall()
  const sessionId = 'browser-test'
  const speech = { epoch: 0, seq: 0 }
  const clients = new Set<ServerResponse>()
  const requested: string[] = []
  const now = () => wall() - startedAt
  const write = (client: ServerResponse, data: object, name = '') =>
    client.write((name && `event: ${name}\n`) + `data: ${JSON.stringify(data)}\n\n`)
  const sync = (client: ServerResponse) => write(client, { sessionId, sentAtMs: now(), speech })
  const html = `<!doctype html><html lang="ja"><meta charset="utf-8"><title>SoulLive</title>
    <link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/obs/caption.css"><main id="stage"></main>
    <script type="module" src="/view.js"></script><script type="module" src="/entry.js"></script></html>`
  const files: Record<string, [string, () => string | Buffer | Promise<Buffer>]> = {
    '/': ['text/html', () => html],
    '/entry.js': ['text/javascript', () => entry],
    '/tap.js': ['text/javascript', () => tap],
    '/obs/caption.css': ['text/css', () => readFile('web/obs/caption.css')],
    ...Object.fromEntries(['page', 'receiver', 'voice'].map(name =>
      [`/obs/${name}.js`, ['text/javascript', () => readFile(`dist/src/obs/${name}.js`)]]))
  }
  const server = createServer(async (req, res) => {
    const url = req.url!
    requested.push(req.method + ' ' + url)
    res.setHeader('Content-Security-Policy', policy)
    res.setHeader('Cache-Control', 'no-store')
    if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end()
    if (url === '/speech') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('retry: 200\n\n')
      sync(res)
      clients.add(res)
      res.on('close', () => clients.delete(res))
    } else if (url.startsWith('/audio/')) {
      res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(tone(Number(url.split('-').pop())))
    } else if (files[url]) {
      const [type, read] = files[url]
      res.writeHead(200, { 'Content-Type': type }).end(await read())
    } else {
      const { host } = new URL(live.output)
      request(live.output.slice(0, -1) + url, { headers: { host } }, reply => {
        res.writeHead(reply.statusCode!, reply.headers)
        reply.pipe(res)
        res.on('close', () => reply.destroy())
      }).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  t.after(() => {
    server.close()
    server.closeAllConnections()
    live.close()
  })

  let count = 0
  function send(event: Event) {
    speech.seq++
    if (event.kind === 'cancelAll') speech.epoch = event.epoch
    for (const client of clients) {
      write(client, { ...event, sessionId, seq: speech.seq }, 'speech')
      sync(client)
    }
    return startedAt + event.atMs
  }
  const setMouth = (value: number) => post('/mouth', JSON.stringify({ modelId, value }))
  return {
    origin, requested, mouth, startedAt,
    drop: () => clients.forEach(client => client.destroy()),
    /** Starts an utterance and returns what it was and when it was due, in wall time. */
    async say(text: string, ms: number,
      { leadMs = 0, epoch = speech.epoch, atMs }: { leadMs?: number, epoch?: number, atMs?: number } = {}) {
      const utteranceId = 'u' + ++count, audioId = `${utteranceId}-${ms}`
      if (leadMs) {
        for (const client of clients) write(client, { sessionId, epoch, utteranceId, audioId }, 'reserved')
        await sleep(leadMs)
      }
      void setMouth(mouth.max)
      const at = send({ kind: 'start', utteranceId, epoch, atMs: atMs ?? now(), caption: text, audioId })
      return { utteranceId, text, at }
    },
    async finish(utteranceId: string, atMs = now()) {
      await setMouth(mouth.min)
      return send({ kind: 'end', utteranceId, epoch: speech.epoch, atMs })
    },
    async cancel() {
      const at = send({ kind: 'cancelAll', epoch: speech.epoch + 1, atMs: now() })
      await setMouth(mouth.min)
      return at
    }
  }
}
async function firstEvent(url: string) {
  const reader = (await fetch(url)).body!.getReader()
  const { value } = await reader.read()
  await reader.cancel()
  return new TextDecoder().decode(value)
}

/** With `allowed` the page may sound without a gesture, as in OBS. */
async function browse(t: TestContext, allowed: boolean) {
  const firefoxUserPrefs = { 'media.autoplay.default': allowed ? 0 : 1, 'media.autoplay.blocking_policy': 0 }
  const browser = await firefox.launch({ headless: false, firefoxUserPrefs })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 640, height: 640 }, deviceScaleFactor: 1 })
  await context.addInitScript(observe)
  return { version: browser.version(), context }
}
async function open(context: BrowserContext, origin: string, errors: string[]) {
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.goto(origin)
  await page.waitForFunction(() => probe.synced && document.querySelector('canvas') &&
    document.documentElement.dataset.tap, null, { polling: 50 })
  return page
}
const read = (page: Page) => page.evaluate(() => {
  const { notices, sounds, captions, mouths, frames } = probe
  return { notices, sounds, captions, mouths, frames, wall: performance.timeOrigin + performance.now() }
})
const running = (page: Page) => page.waitForFunction(async () => probe.state() === 'running' &&
  (await navigator.locks.query()).held!.length > 0, null, { polling: 50 })
const hide = (page: Page, hidden: boolean) => page.evaluate(hidden => {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}, hidden)
const activate = (page: Page, active: boolean) => page.evaluate(active => {
  window.dispatchEvent(new CustomEvent('obsSourceActiveChanged', { detail: { active } }))
}, active)
/** Sound heard after a wall time. */
const after = (sounds: number[][], from: number, to = Infinity) =>
  sounds.filter(([first]) => first! >= from && first! < to)

/** Two screenshots over a dark and a light color tell how opaque each pixel is. */
async function opacity(page: Page, name: string) {
  const colors = [[16, 24, 32], [240, 232, 224]]
  const shots = []
  for (const [i, rgb] of colors.entries()) {
    await page.evaluate(rgb => { document.documentElement.style.background = `rgb(${rgb})` }, rgb)
    const png = await page.screenshot({ path: `${evidence}/${name}-${['dark', 'light'][i]}.png` })
    shots.push(png.toString('base64'))
  }
  await page.evaluate(() => { document.documentElement.style.background = '' })
  return page.evaluate(async ({ shots, colors }) => {
    const [dark, light] = await Promise.all(shots.map(async shot => {
      const bytes = Uint8Array.from(atob(shot), c => c.charCodeAt(0))
      const image = await createImageBitmap(new Blob([bytes]), { colorSpaceConversion: 'none' })
      const context = new OffscreenCanvas(image.width, image.height).getContext('2d')!
      context.drawImage(image, 0, 0)
      return context.getImageData(0, 0, image.width, image.height)
    }))
    const { width, height } = dark!
    const box = document.querySelector('.caption')!.getBoundingClientRect()
    const corners: number[] = []
    const result = { clear: 0, solid: 0, partial: 0, uneven: 0, corners, captionBox: -1, caption: box.toJSON() }
    const at = (x: number, y: number) => {
      const i = (y * width + x) * 4
      return [0, 1, 2].map(c => 1 - (light!.data[i + c]! - dark!.data[i + c]!) / (colors[1]![c]! - colors[0]![c]!))
    }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const alphas = at(x, y), alpha = alphas[0]!
      result[alpha === 0 ? 'clear' : alpha === 1 ? 'solid' : 'partial']++
      // The three channels must agree on one opacity, up to rounding.
      if (Math.max(...alphas) - Math.min(...alphas) > 2.5 / 192) result.uneven++
    }
    result.corners = [at(0, 0), at(width - 1, 0), at(0, height - 1), at(width - 1, height - 1)].map(a => a[0]!)
    if (box.width) result.captionBox = at(Math.round(box.left + 8), Math.round(box.top + box.height / 2))[1]!
    return result
  }, { shots, colors })
}
const spread = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return { n: sorted.length, min: sorted[0], median: sorted[sorted.length >> 1], max: sorted.at(-1), values }
}

test('ブラウザで声・字幕・口を測り、透過・取消・再接続・切替・一系統を確かめる', { skip, timeout: 90000 }, async t => {
  await mkdir(evidence!, { recursive: true })
  const service = await stage(t)
  const { version, context } = await browse(t, true)
  const errors: string[] = []
  const page = await open(context, service.origin, errors)
  await running(page)
  const result: Record<string, unknown> = { time: new Date().toISOString(), browser: version, model: modelFile }
  // Kept when an assertion fails too.
  t.after(() => writeFile(evidence + '/browser.json', JSON.stringify(result, null, 2) + '\n'))

  // Voice, caption and mouth against the due time, with and without loading ahead.
  for (const leadMs of [250, 0]) {
    const said = []
    for (let i = 0; i < 6; i++) {
      const one = await service.say(`${leadMs ? '先読み' : '直接'} ${i}`, 400, { leadMs })
      await sleep(400)
      await service.finish(one.utteranceId)
      await sleep(350)
      said.push(one)
    }
    const { sounds, captions, mouths, notices } = await read(page)
    const rows = said.map(({ utteranceId, text, at }) => {
      const heard = after(sounds, at - 100, at + 600)
      return {
        at, notice: notices.find(notice => notice.utteranceId === utteranceId),
        voice: heard[0]![0]! - at, length: heard.at(-1)![4]! - heard[0]![3]!,
        caption: captions.find(([, shown]) => shown === text)![0] - at,
        mouth: mouths.find(([when, value]) => when >= at && value === Math.fround(service.mouth.max))![0] - at
      }
    })
    result[leadMs ? 'reserved' : 'direct'] = {
      voiceMs: spread(rows.map(row => row.voice)), captionMs: spread(rows.map(row => row.caption)),
      mouthMs: spread(rows.map(row => row.mouth)),
      captionMinusVoiceMs: spread(rows.map(row => row.caption - row.voice)),
      lengthMs: spread(rows.map(row => row.length)), rows
    }
    for (const { notice, length } of rows) {
      assert(notice?.kind === 'playing')
      assert(Math.abs(length + notice.skippedMs - 400) < 8, `400 ms の音が ${length} ms`)
    }
  }

  // The caption floats over the model and leaves the rest of the page open.
  const before = await opacity(page, 'model')
  const shown = await service.say('明るい背景でも暗い背景でも読める字幕です。', 3000)
  await page.waitForFunction(() => document.querySelector('.caption')!.checkVisibility(), null, { polling: 20 })
  const during = await opacity(page, 'caption')
  await service.cancel()
  await sleep(100)
  const cleared = await opacity(page, 'cancelled')
  result.opacity = { before, during, cleared }
  assert(before.clear > 0 && before.solid > 0)
  assert.deepEqual(during.corners, [0, 0, 0, 0])
  assert(Math.abs(during.captionBox - 0.75) < 0.02)
  assert.equal(during.uneven, 0)
  assert.deepEqual(cleared, before)

  // Cancel while sounding. The old generation stays silent and the next one starts on time.
  const cancels = []
  for (let i = 0; i < 5; i++) {
    const old = await service.say('取消前', 2000)
    await sleep(400)
    const at = await service.cancel()
    await sleep(250)
    await service.say('旧世代', 300, { epoch: i })
    await sleep(50)
    const next = await service.say('次の発話', 300)
    await sleep(300)
    await service.finish(next.utteranceId)
    await sleep(250)
    cancels.push({ old, at, next })
  }
  const { sounds, captions, frames, notices } = await read(page)
  const rows = cancels.map(({ old, at, next }) => {
    const tail = after(sounds, at - 50, next.at)
    return {
      oldAt: old.at, at, nextAt: next.at,
      soundAfterCancelMs: tail.at(-1)![1]! - at,
      captionAfterCancelMs: captions.find(([when, text]) => when >= at && text === '')![0] - at,
      silentPeak: Math.max(0, ...after(sounds, tail.at(-1)![1]! + 1, next.at).map(sound => sound[2]!)),
      nextVoiceMs: after(sounds, next.at)[0]![0]! - next.at
    }
  })
  const gaps = (from: number, to: number) => {
    const inside = frames.filter(when => when >= from && when <= to)
    const { values, ...stats } = spread(inside.slice(1).map((when, i) => when - inside[i]!))
    return stats
  }
  result.cancel = {
    soundAfterCancelMs: spread(rows.map(row => row.soundAfterCancelMs)),
    captionAfterCancelMs: spread(rows.map(row => row.captionAfterCancelMs)),
    nextVoiceMs: spread(rows.map(row => row.nextVoiceMs)), rows,
    pageFrameGapMs: cancels.map(({ old, at }) => ({ steady: gaps(old.at + 100, at), after: gaps(at, at + 250) }))
  }
  assert(rows.every(row => row.silentPeak === 0 && row.soundAfterCancelMs < 200))
  assert(!captions.some(([, text]) => text === '旧世代'))
  assert(!notices.some(notice => notice.kind === 'silent'), JSON.stringify(notices))

  // Nothing comes back after a reload, a lost connection or a scene change, and the next utterance does.
  const recovered: Record<string, unknown> = {}
  async function recovers(name: string, leave: () => Promise<unknown>, back: () => Promise<unknown>) {
    const old = await service.say('途中の発話', 4000)
    await sleep(300)
    await leave()
    await sleep(200)
    await back()
    const from = (await read(page)).wall + 50
    // The service would never repeat a start. A page must not trust that.
    await service.say('過去の発話', 4000, { atMs: old.at - service.startedAt })
    await sleep(300)
    const quiet = await read(page)
    assert.equal(after(quiet.sounds, from).length, 0, name + ' の後に音が残る')
    assert.equal(await page.locator('.caption').isVisible(), false, name + ' の後に字幕が残る')
    const next = await service.say('新しい発話', 300)
    await sleep(500)
    const { sounds, captions } = await read(page)
    assert(after(sounds, next.at).length > 0, name)
    assert(captions.some(([when, text]) => when > next.at && text === next.text), name)
    recovered[name] = { silentForMs: next.at - from, nextVoiceMs: after(sounds, next.at)[0]![0]! - next.at }
    await service.finish(next.utteranceId)
    await sleep(100)
  }
  await recovers('再読込', () => page.reload(), async () => {
    await page.waitForFunction(() => probe.synced && document.documentElement.dataset.tap, null, { polling: 50 })
    await running(page)
  })
  await recovers('切断', async () => service.drop(),
    () => page.waitForFunction(() => probe.lost && probe.synced > 1, null, { polling: 50 }))
  await recovers('非表示', () => hide(page, true), async () => { await hide(page, false); await running(page) })
  await recovers('番組から外す', () => activate(page, false), async () => { await activate(page, true); await running(page) })
  result.recovered = recovered

  // Two sources of one browser: one voice, and the other page takes it when the first leaves the program.
  const other = await open(context, service.origin, errors)
  const turns = []
  for (const speaker of [page, other]) {
    if (speaker === other) await hide(page, true)
    await running(speaker)
    await sleep(100)
    const one = await service.say('一系統', 300)
    await sleep(600)
    await service.finish(one.utteranceId)
    const heard = []
    for (const each of [page, other]) {
      const { sounds, notices } = await read(each)
      heard.push({ blocks: after(sounds, one.at).length, notice: notices.find(n => n.utteranceId === one.utteranceId) })
    }
    turns.push(heard)
  }
  result.oneVoice = turns
  assert(turns[0]![0]!.blocks > 0 && turns[1]![1]!.blocks > 0)
  assert.equal(turns[0]![1]!.blocks, 0)
  assert.equal(turns[1]![0]!.blocks, 0)

  assert(service.requested.every(line => line.startsWith('GET ') && !line.includes('#')))
  assert.deepEqual(errors, [])
})

test('自動再生が禁止された画面は字幕だけを出し、許可された後も過去の声を鳴らさない', { skip, timeout: 60000 }, async t => {
  await mkdir(evidence!, { recursive: true })
  const service = await stage(t)
  const { context } = await browse(t, false)
  const errors: string[] = []
  const page = await open(context, service.origin, errors)
  const text = '<b>音は出せません</b> &amp;'
  const first = await service.say(text, 5000)
  await page.waitForFunction(() => probe.notices.length > 0, null, { polling: 50 })
  assert.equal(await page.locator('.caption').innerText(), text)
  await page.mouse.click(10, 10)
  await page.waitForFunction(() => probe.state() === 'running', null, { polling: 50 })
  await sleep(500)
  const quiet = await read(page)
  assert.deepEqual(quiet.notices, [{ kind: 'silent', utteranceId: first.utteranceId, epoch: 0, reason: 'blocked' }])
  assert.equal(quiet.sounds.length, 0)
  const next = await service.say('次から鳴る', 300)
  await sleep(600)
  const { sounds, notices } = await read(page)
  assert(sounds.length > 0)
  assert.deepEqual(errors, [])
  const result = { first, next, notices, blocks: sounds.length }
  await writeFile(evidence + '/blocked.json', JSON.stringify(result, null, 2) + '\n')
})
