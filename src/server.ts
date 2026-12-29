import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import {
  acceptsSpeech, defaultScene, maxBytes, parts, receiveSpeech, resolvePart, sceneLimits, syncSpeech,
  type Format, type Inputs, type Model, type ModelId, type OutputStatus, type Pose, type Snapshot,
  type SpeechEvent, type SpeechPacket, type SpeechState, type Values
} from './contract.js'
import { inspectModel, UnsupportedFormat } from './model/inspect.js'

const shared = new Map([
  ['/view.js', 'dist/src/view.js'],
  ['/model/player.js', 'web/model/player.js'],
  // These four files belong to the Iki module and answer 404 until it is installed.
  ['/model/iki-player.js', 'web/model/iki-player.js'],
  ['/model/iki.js', 'dist/src/model/iki.js'],
  ['/model/iki-engine.js', 'dist/src/model/iki-engine.js'],
  ['/model/iki-format.js', 'dist/src/model/iki-format.js'],
  ['/runtime/nicxlive.js', '.runtime/nicxlive.js'],
  ['/runtime/nicxlive.wasm', '.runtime/nicxlive.wasm'],
  ['/runtime/webgl_backend.js', '.runtime/webgl_backend.js'],
  ['/runtime/LICENSE', '.runtime/LICENSE'],
  ['/style.css', 'web/style.css']
])
const contentTypes: Record<string, string> = {
  html: 'text/html', js: 'text/javascript', css: 'text/css', wasm: 'application/wasm'
}
const uploads: Record<string, Format> = { '/model/inx': 'inx', '/model/inp': 'inp', '/model/iki': 'iki' }

class Refusal extends Error {
  constructor(readonly status: number) { super() }
}

async function body(req: IncomingMessage, limit: number) {
  const length = Number(req.headers['content-length'])
  if (!Number.isInteger(length) || length <= 0) throw new Refusal(400)
  if (length > limit) throw new Refusal(413)
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

export async function start(controlPort = 17615, outputPort = 17616) {
  const key = randomBytes(32).toString('hex')
  const started = performance.now()
  const now = () => performance.now() - started
  const state: Omit<Snapshot, 'sentAtMs'> = {
    version: 2, sessionId: randomUUID(), revision: 0, atMs: 0,
    scene: defaultScene, physics: false, speech: { epoch: 0, seq: 0 }, actor: null
  }
  let bytes: Buffer | undefined
  // The last model before the current one that the outputs could show. It is kept until it is restored or replaced.
  let previous: { model: Model, bytes: Buffer } | undefined
  // Whether an output could not show the current model. Closing that output does not make the model good.
  let reported = false
  // An uploaded model waits here until the control page confirms that it could draw it.
  let candidate: { model: Model, bytes: Buffer } | undefined
  let inputs: Omit<Inputs, 'manual'> = {}
  let speech: SpeechState = syncSpeech(undefined, { ...state, sentAtMs: 0 })
  let speechMouth: number | undefined
  const utterances = new Set<string>()
  const clients = new Map<ServerResponse, { control: boolean, id: string, failed?: string }>()

  function send(client: ServerResponse, data: object, event?: string) {
    const name = event ? 'event: ' + event + '\n' : ''
    if (!client.write(name + 'data: ' + JSON.stringify(data) + '\n\n')) client.destroy()
  }
  const snapshot = (): Snapshot => ({ ...state, sentAtMs: now() })
  function outputStatus(): OutputStatus {
    const outputs = [...clients.values()].filter(client => !client.control)
    const id = state.actor?.model.id
    return {
      connected: outputs.length,
      failed: outputs.filter(client => id && client.failed === id).length,
      restorable: !!previous
    }
  }
  function reportOutputs() {
    for (const [client, { control }] of clients) if (control) send(client, outputStatus(), 'outputs')
  }

  function commit() {
    state.revision++
    state.atMs = now()
    for (const client of clients.keys()) send(client, snapshot())
  }
  function resolvePose() {
    const { actor } = state
    if (!actor) return
    const pose: Pose = {}
    for (const part of parts) {
      const value = resolvePart(part, { ...inputs, manual: actor.manual }, speechMouth)
      if (actor.model.rig[part] && value) pose[part] = value
    }
    actor.pose = pose
  }

  /**
   * One tick from tracking, AI and idle. Values are in model axis units and replace the previous tick.
   * mouth applies only while its utterance is active. Returns false for a model that is no longer current.
   */
  function perform(modelId: ModelId, next: Omit<Inputs, 'manual'>,
    mouth?: { utteranceId: string, epoch: number, value: number }) {
    const { actor } = state
    if (actor?.model.id !== modelId) return false
    const { rig } = actor.model
    function clean(values: Values = {}) {
      const result: Values = {}
      for (const part of parts) {
        const axis = rig[part], value = values[part]
        if (axis && Number.isFinite(value)) result[part] = Math.max(axis.min, Math.min(axis.max, value!))
      }
      return result
    }
    inputs = { tracking: clean(next.tracking), ai: clean(next.ai), idle: clean(next.idle) }
    const speaking = mouth && mouth.epoch === speech.epoch && mouth.utteranceId === speech.active?.utteranceId
    speechMouth = speaking ? clean({ mouth: mouth.value }).mouth : undefined
    const before = JSON.stringify(actor.pose)
    resolvePose()
    if (JSON.stringify(actor.pose) !== before) commit()
    return true
  }

  type Listener = (packet: SpeechPacket) => void
  const listeners = new Set<Listener>()
  const outbox: { packet: SpeechPacket, to: Listener[] }[] = []
  let telling = false
  // A listener may publish. Everyone gets the packet at hand before anyone gets the next one.
  function tell(packets: SpeechPacket[]) {
    outbox.push(...packets.map(packet => ({ packet, to: [...listeners] })))
    if (telling) return
    telling = true
    for (let next = outbox.shift(); next; next = outbox.shift()) {
      for (const listener of next.to) {
        if (!listeners.has(listener)) continue
        try {
          listener(next.packet)
        } catch (error) {
          // The event is already issued, so neither the publisher nor the other listeners may miss it.
          console.error('発話の通知先で失敗しました。', error)
        }
      }
    }
    telling = false
  }
  function issue(event: SpeechEvent) {
    const packet: SpeechPacket = { ...event, sessionId: state.sessionId, seq: speech.seq + 1 }
    speech = receiveSpeech(speech, packet)
    return packet
  }
  /**
   * The only place that orders speech. Returns null for another session, an old epoch, a repeated utterance or an
   * end without its start. Every start is closed by one end or cancelAll, also when the next start comes first.
   */
  function publishSpeech(sessionId: string, event: SpeechEvent): SpeechPacket | null {
    if (sessionId !== state.sessionId || !Number.isSafeInteger(event.epoch) || !Number.isFinite(event.atMs) ||
        !acceptsSpeech(speech.epoch, event)) return null
    const { active } = speech
    if (event.kind === 'start' && utterances.has(event.utteranceId)) return null
    if (event.kind === 'end' && event.utteranceId !== active?.utteranceId) return null
    const packets: SpeechPacket[] = []
    if (event.kind === 'start') {
      if (active) {
        packets.push(issue({ kind: 'end', utteranceId: active.utteranceId, epoch: active.epoch, atMs: event.atMs }))
      }
      utterances.add(event.utteranceId)
    }
    if (event.kind === 'cancelAll') utterances.clear()
    const packet = issue(event)
    packets.push(packet)
    state.speech = { epoch: speech.epoch, seq: speech.seq }
    speechMouth = undefined
    resolvePose()
    // Receivers take the events before the Snapshot that already counts them.
    for (const client of clients.keys()) for (const item of packets) send(client, item, 'speech')
    commit()
    tell(packets)
    return packet
  }
  /**
   * For modules in this process. They see the same packets as the pages, in the same order. What a listener throws
   * is logged. Returns the function that stops it.
   */
  function onSpeech(listener: Listener) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function show(next: { model: Model, bytes: Buffer }) {
    state.actor = { model: next.model, loadRevision: state.revision + 1, manual: {}, pose: {} }
    bytes = next.bytes
    reported = false
    inputs = {}
    speechMouth = undefined
  }
  async function change(url: string, req: IncomingMessage) {
    const { modelId, part, value, x, y, scale, enabled } = JSON.parse((await body(req, 256)).toString())
    const { actor } = state
    if (url === '/model/commit') {
      if (!candidate || modelId !== candidate.model.id) throw new Refusal(409)
      if (actor && !reported && actor.model.id !== modelId) previous = { model: actor.model, bytes: bytes! }
      if (previous?.model.id === modelId) previous = undefined
      show(candidate)
      candidate = undefined
    } else if (url === '/model/restore') {
      // modelId is the model to leave, so a repeated or late request cannot undo anything newer.
      if (!previous || modelId !== actor?.model.id) throw new Refusal(409)
      show(previous)
      previous = undefined
    } else if (url === '/scene') {
      const { offset, minScale, maxScale } = sceneLimits
      if (![x, y, scale].every(Number.isFinite) || Math.max(Math.abs(x), Math.abs(y)) > offset ||
          scale < minScale || scale > maxScale) throw new Refusal(400)
      state.scene = { ...state.scene, x, y, scale }
    } else if (url === '/physics') {
      if (typeof enabled !== 'boolean') throw new Refusal(400)
      state.physics = enabled
    } else {
      if (!actor || modelId !== actor.model.id) throw new Refusal(409)
      if (url === '/output/reload') {
        actor.loadRevision = state.revision + 1
        reported = false
      } else {
        const name = parts.find(known => known === part)
        const axis = name && actor.model.rig[name]
        if (!axis) throw new Refusal(400)
        if (value === null) delete actor.manual[name]
        else if (Number.isFinite(value) && value >= axis.min && value <= axis.max) actor.manual[name] = value
        else throw new Refusal(400)
      }
    }
    resolvePose()
    commit()
    if (url.startsWith('/model/')) reportOutputs()
  }
  const changes = ['/model/commit', '/model/restore', '/manual', '/scene', '/physics', '/output/reload']

  async function listen(port: number, control: boolean) {
    const routes = new Map(shared)
    routes.set('/', control ? 'web/control.html' : 'web/output.html')
    if (control) {
      routes.set('/control.js', 'dist/src/control.js')
      routes.set('/control.css', 'web/control.css')
      routes.set('/contract.js', 'dist/src/contract.js')
      routes.set('/model/inspect.js', 'dist/src/model/inspect.js')
    }
    const server = createServer(async (req, res) => {
      const url = req.url ?? ''
      const fail = (status: number) => {
        // Close instead of reading a body that was refused.
        if (!req.complete) res.setHeader('Connection', 'close')
        res.writeHead(status).end()
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
      if (req.headers.host !== host) return fail(403)
      if (req.method === 'GET') {
        if (control && url === '/output-url') {
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end(output.url)
          return
        }
        // An output says which model it could not show, or none, under the id of its own subscription. The report
        // ends with that subscription, changes no state and is refused when another page's script sends it.
        const report = control ? null : url.match(/^\/report\?client=([0-9a-f-]{36})&failed=(sha256:[0-9a-f]{64})?$/)
        if (report) {
          const site = req.headers['sec-fetch-site']
          if (site && site !== 'same-origin') return fail(403)
          const client = [...clients.values()].find(({ control, id }) => !control && id === report[1])
          if (!client) return fail(404)
          client.failed = report[2]
          reported = outputStatus().failed > 0
          res.writeHead(204).end()
          reportOutputs()
          return
        }
        if (url === '/events') {
          const id = randomUUID()
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          clients.set(res, { control, id })
          if (!control) send(res, { id }, 'client')
          send(res, snapshot())
          reportOutputs()
          res.on('close', () => {
            clients.delete(res)
            if (!control) reportOutputs()
          })
          return
        }
        if (bytes && state.actor && url === '/model/' + state.actor.model.id) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes)
          return
        }
        const file = routes.get(url)
        if (!file) return fail(404)
        try {
          const data = await readFile(file)
          const mime = contentTypes[file.split('.').pop()!] ?? 'text/plain'
          res.writeHead(200, { 'Content-Type': mime }).end(data)
        } catch (error) {
          fail((error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 500)
        }
        return
      }
      if (!control || req.method !== 'POST') return fail(405)
      if (req.headers.origin !== 'http://' + host || req.headers['x-control-key'] !== key) return fail(403)
      try {
        const format = Object.hasOwn(uploads, url) ? uploads[url] : undefined
        if (format) {
          const data = await body(req, maxBytes)
          const rig = await inspectModel(data, format)
          const id: ModelId = `sha256:${createHash('sha256').update(data).digest('hex')}`
          candidate = { model: { id, format, rig }, bytes: data }
          res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ modelId: id }))
        } else if (changes.includes(url)) {
          await change(url, req)
          res.writeHead(204).end()
        } else fail(404)
      } catch (error) {
        fail(error instanceof Refusal ? error.status : error instanceof UnsupportedFormat ? 501 : 400)
      }
    })
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('起動できません。')
    const host = '127.0.0.1:' + address.port
    return { server, url: 'http://' + host + '/' }
  }

  const output = await listen(outputPort, false)
  try {
    const control = await listen(controlPort, true)
    return {
      control: control.url + '#' + key,
      output: output.url,
      sessionId: state.sessionId,
      now,
      snapshot: () => structuredClone(snapshot()),
      perform,
      publishSpeech,
      onSpeech,
      close() {
        for (const { server } of [control, output]) {
          server.close()
          server.closeAllConnections()
        }
      }
    }
  } catch (error) {
    output.server.close()
    throw error
  }
}
