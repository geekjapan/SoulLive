import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  acceptsSpeech, defaultScene, maxBytes, modes, parts, receiveSpeech, resolvePart, sceneLimits, syncSpeech,
  type ActingFallback, type Begin, type Format, type Inputs, type Missed, type Mode, type Model, type ModelId, type OutputStatus, type Pose, type Reserved, type Snapshot,
  type SpeechEvent, type SpeechPacket, type SpeechIdentity, type SpeechState, type Values
} from './contract.js'
import { openSocket, type Client } from './socket.js'
import { inspectModel } from './model/inspect.js'
import { somebody, type Memory } from './obs/memory.js'
import { settleMs, Turn, type Ability } from './obs/turn.js'

const shared = new Map([
  ['/view.js', 'dist/src/view.js'],
  ['/obs/start.js', 'dist/src/obs/start.js'],
  ['/events.js', 'dist/src/events.js'],
  ['/model/player.js', 'web/model/player.js'],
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
  html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', wasm: 'application/wasm'
}
const uploads: Record<string, Format> = { '/model/inx': 'inx', '/model/inp': 'inp', '/model/iki': 'iki' }

/** What an output says about one load: the model and its loadRevision, and whether it is on that screen. */
interface Report { modelId: string, attempt: number, shown: boolean }
const reportUrl =
  /^\/report\?client=([0-9a-f-]{36})&session=([0-9a-f-]{36})&model=(sha256:[0-9a-f]{64})&attempt=(\d{1,15})&result=(shown|failed)$/
const voiceUrl =
  /^\/voice\?client=([0-9a-f-]{36})&session=([0-9a-f-]{36})&count=(\d{1,15})&sound=(on|off)&state=(ready|blocked|hidden)$/
/** What the output with the voice did with an utterance: when it is heard, on the session's clock, or why not. */
const beganUrl = /^\/began\?client=([0-9a-f-]{36})&session=([0-9a-f-]{36})&utterance=([\w-]{1,64})&(?:at=(\d{1,12}(?:\.\d+)?)|missed=(failed|late))$/
/** An output has this long to get an utterance ready. The answer may take answerMs more. */
const beginMs = settleMs + 3000
const answerMs = 500
/** How far beyond untilMs an output's first sample may still be scheduled (aheadMs + device latency + clock skew). */
const maxLeadMs = 2000
/** A record that cannot be read is tried again this often. A failing disk may take its time over it. */
const rereadMs = 2000
/** Maximum disconnected output pages retained in memory; connected, selected, and holder pages are never evicted. */
const maxOutputPages = 1024
/** Every output page keeps one connection, and each costs memory for as long as it stays. Nobody shows this many. */
const maxOutputs = 32
/** What the operator reads in a list of outputs. */
function browserName(agent = '') {
  return agent.match(/\b(OBS|Firefox|Edg|Chrome|Safari)\//)?.[1]?.replace('Edg', 'Edge') ?? 'ブラウザー'
}

export class Refusal extends Error {
  constructor(readonly status: number) { super() }
}

type Action = (body: () => Promise<Buffer>, page: string | undefined) => Promise<object | void>

async function body(req: IncomingMessage, limit: number) {
  const length = Number(req.headers['content-length'])
  if (!Number.isInteger(length) || length <= 0) throw new Refusal(400)
  if (length > limit) throw new Refusal(413)
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

export async function start(controlPort = 17615, outputPort = 17616, memory?: Memory) {
  const key = randomBytes(32).toString('hex')
  const started = performance.now()
  const now = () => performance.now() - started
  const state: Omit<Snapshot, 'sentAtMs'> = {
    version: 2, sessionId: randomUUID(), revision: 0, atMs: 0,
    scene: defaultScene, physics: false, mode: 'ai', speech: { epoch: 0, seq: 0 }, actor: null
  }
  let bytes: Buffer | undefined
  // The last model that the outputs proved to show, apart from the current one. Only another proven model replaces it.
  let previous: { model: Model, bytes: Buffer } | undefined
  // Whether the outputs proved to show the current model. Only their reports change this, see hear().
  let proven = false
  // An uploaded model waits here until the control page confirms that it could draw it.
  let candidate: { model: Model, bytes: Buffer } | undefined
  let inputs: Omit<Inputs, 'manual'> = {}
  let speech: SpeechState = syncSpeech(undefined, { ...state, sentAtMs: 0 })
  let speechMouth: number | undefined
  let speechActing: Omit<SpeechIdentity, 'sessionId'> | undefined
  type Carry = Omit<SpeechIdentity, 'sessionId'> & { own: Values, prior: Values }
  let actingCarry: Carry | undefined
  const utterances = new Set<string>()
  // Every open subscription. An output also has the last result it reported.
  const clients = new Map<Client, { control: boolean, id: string, last?: Report, stopped?: { id: number, outcome: string }[] }>()
  // Every output page of this session by the id of its subscription, which it keeps when it connects again.
  const pages = new Map<string, { number: number, name: string }>()
  let lastNumber = 0
  /** Without the record nobody knows who may sound. It is left as it is, so that it can still tell once it can be read. */
  let unreadable = false
  /** What was to be written down and could not be. */
  let unwritten = false
  function keep(id: string | undefined) {
    if (unreadable) return false
    try {
      memory?.save({ last: lastNumber, ...id && { holder: id === somebody.id ? somebody : { id, number: pages.get(id)!.number } } })
      unwritten = false
    } catch (error) {
      if (!unwritten) console.error('音声の担当を記録できません。', error)
      unwritten = true
    }
    return !unwritten
  }
  const turn = new Turn(now, keep)
  function recall() {
    let kept
    try {
      kept = memory?.load()
    } catch (error) {
      if (!unreadable) console.error('音声の担当の記録を読めません。', error)
      unreadable = true
      return turn.recall(somebody.id)
    }
    unreadable = false
    lastNumber = Math.max(lastNumber, kept?.last ?? 0)
    // It comes back under its id when its browser still runs, and then it says by itself that it is silent.
    const before = kept?.holder
    if (before && before.id !== somebody.id && !pages.has(before.id)) pages.set(before.id, { number: before.number, name: '前回の起動' })
    turn.recall(before?.id)
    // Now this run of the computer is the one that a later restart ends.
    if (before) keep(before.id)
  }
  recall()

  const stalled = new WeakSet<Client>()
  const format = (data: object, event?: string, id?: string) =>
    (event ? 'event: ' + event + '\n' : '') + (id ? 'id: ' + id + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n'
  function park(client: Client) {
    stalled.add(client)
    client.once('drain', () => {
      stalled.delete(client)
      const about = clients.get(client)
      if (!about) return
      while (about.stopped?.length) {
        const ack = about.stopped.shift()!
        if (!client.write(format(ack, 'stopped'))) return park(client)
      }
      send(client, snapshot())
      if (about.control) {
        send(client, outputStatus(), 'outputs')
        for (const [event, data] of controlState) send(client, data, event)
      } else send(client, {}, 'voice')
    })
  }
  function send(client: Client, data: object, event?: string, id?: string) {
    if (stalled.has(client) || client.write(format(data, event, id))) return
    // It does not read. It gets nothing more until it does, and then the state of that time. Its connection stays, because
    // a page that sounds has to say when it is silent.
    park(client)
  }
  /** Stop confirmations are never dropped while stalled: they flush in order on drain, or disconnect if unbounded. */
  function sendStopped(client: Client, ack: { id: number, outcome: string }) {
    const about = clients.get(client)
    if (!about) return
    if (stalled.has(client)) {
      const queue = about.stopped ??= []
      if (queue.length >= 1024) return void client.destroy()
      queue.push(ack)
      return
    }
    if (!client.write(format(ack, 'stopped'))) park(client)
  }
  const snapshot = (): Snapshot => ({ ...state, sentAtMs: now() })
  const connectedOutputs = () => [...clients.values()].filter(client => !client.control)
  function prunePages() {
    if (pages.size <= maxOutputPages) return
    const online = new Set(connectedOutputs().map(output => output.id))
    for (const id of pages.keys()) {
      if (pages.size <= maxOutputPages) break
      if (online.has(id) || id === turn.selected || id === turn.holder) continue
      pages.delete(id)
      turn.forget(id)
    }
  }
  function outputStatus(): OutputStatus {
    const outputs = connectedOutputs()
    const id = state.actor?.model.id
    const online = new Set(outputs.map(output => output.id))
    return {
      connected: outputs.length,
      // While an output tries the same model again, its failure stands until it reports the new result.
      failed: outputs.filter(({ last }) => last && !last.shown && last.modelId === id).length,
      restorable: !!previous && previous.model.id !== id,
      pages: [...pages].filter(([page]) => online.has(page) || page === turn.selected || page === turn.holder)
        .map(([page, { number, name }]) => ({ number, name, connected: online.has(page) })),
      voice: {
        output: turn.selected ? pages.get(turn.selected)!.number : null, state: turn.state,
        holder: turn.holder && (turn.holder !== turn.selected || turn.state === 'lost') ? pages.get(turn.holder)?.number ?? null : null,
        record: unreadable ? 'unreadable' : turn.holder === somebody.id ? 'broken' : turn.unkept ? 'unsaved' : null, missed
      }
    }
  }
  /**
   * Takes an output's result for one load. A success proves the model only when every output connected now has shown
   * this same load, so the order in which they report does not matter. Later failures do not undo the proof: the model
   * was on screen, and giving it up could leave nothing to return to.
   */
  function hear(id: string, sessionId: string, report: Report) {
    const outputs = connectedOutputs()
    const client = outputs.find(output => output.id === id)
    if (!client) return 404
    const { actor } = state
    if (sessionId !== state.sessionId || report.modelId !== actor?.model.id || report.attempt !== actor.loadRevision) return 409
    client.last = report
    if (outputs.every(({ last }) => last?.shown && last.attempt === report.attempt)) proven = true
    reportOutputs()
    return 204
  }
  let told = ''
  function reportOutputs() {
    const status = outputStatus()
    told = JSON.stringify(status)
    for (const [client, { control }] of clients) if (control) send(client, status, 'outputs')
  }
  const controlState = new Map<string, object>()
  function controlEvent(event: string, data: object) {
    controlState.set(event, data)
    for (const [client, { control }] of clients) if (control) send(client, data, event)
  }
  function tellNow(client: Client) {
    send(client, snapshot())
    reportOutputs()
    if (clients.get(client)?.control) {
      for (const [event, data] of controlState) send(client, data, event)
    }
  }
  // The state of the voice also changes when nothing arrives any more. The page that has to be waited for may be gone too,
  // so what the disk refused is tried again from here.
  let readAtMs = 0
  const watch = setInterval(() => {
    if (unreadable && now() > readAtMs + rereadMs) {
      readAtMs = now()
      recall()
    }
    if (turn.settle()) askAll()
    else if (unwritten) keep(turn.holder)
    if (JSON.stringify(outputStatus()) !== told) reportOutputs()
  }, 250)
  watch.unref()

  /** The utterance that an output was asked to begin. */
  let asked: { id: string, utteranceId: string, minAtMs: number, maxAtMs: number, settle: (answer: { atMs?: number, missed?: Missed }) => void } | undefined
  let missed: Missed | null = null
  /**
   * Resolves with the time at which the utterance is heard, or with nothing when no output is ready or its audio does not
   * get ready in time. The voice comes first: what is seen starts with it.
   */
  function begin(next: Reserved, notBeforeMs = 0) {
    return new Promise<number | undefined>(resolve => {
      asked?.settle({})
      const { selected } = turn
      const client = turn.state === 'ready' && [...clients].find(([, { id }]) => id === selected)?.[0]
      if (!client || next.epoch !== speech.epoch) return resolve(undefined)
      const baseMs = Math.max(now(), notBeforeMs)
      const untilMs = baseMs + beginMs
      const minAtMs = Math.max(0, baseMs - answerMs)
      const maxAtMs = untilMs + maxLeadMs
      const timer = setTimeout(() => mine.settle({ missed: 'late' }), untilMs + answerMs - now())
      const mine = asked = {
        id: selected!, utteranceId: next.utteranceId, minAtMs, maxAtMs,
        settle({ atMs, missed: reason }: { atMs?: number, missed?: Missed }) {
          clearTimeout(timer)
          if (asked === mine) asked = undefined
          missed = reason ?? null
          resolve(atMs)
          reportOutputs()
        }
      }
      const event: Begin = { ...next, notBeforeMs, untilMs }
      send(client, event, 'begin')
    })
  }

  /** The operator selects the only output that may sound, by its number. null silences all. */
  function selectVoice(number: unknown) {
    const page = outputStatus().pages.find(known => known.number === number)
    if (number !== null && !page) throw new Refusal(409)
    const next = [...pages].find(([, about]) => about.number === page?.number)?.[0]
    if (next === turn.selected) return
    turn.select(next)
    if (asked) asked.settle({ missed: 'switched' })
    else missed = null
    askAll()
    reportOutputs()
  }
  const tellOutputs = (event: string) => {
    for (const [client, { control }] of clients) if (!control) send(client, {}, event)
  }
  /** Makes the outputs ask for the voice now instead of at their next turn. */
  const askAll = () => tellOutputs('voice')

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
    const fallback: ActingFallback = {}, own: ActingFallback = {}, prior: ActingFallback = {}
    if (speechActing) for (const part of parts) {
      if (pose[part]?.source !== 'ai') continue
      const layers = { ...inputs, ai: undefined, manual: actor.manual }
      fallback[part] = resolvePart(part, layers)
      if (actingCarry) {
        own[part] = resolvePart(part, { ...layers, ai: actingCarry.own })
        prior[part] = resolvePart(part, { ...layers, ai: actingCarry.prior })
      }
    }
    if (speechActing && Object.keys(fallback).length) {
      actor.speechActing = { ...speechActing, fallback }
      if (actingCarry) {
        const { utteranceId, epoch } = actingCarry
        actor.speechActing.carry = { utteranceId, epoch, own, prior }
      }
    } else delete actor.speechActing
    if (pose.mouth?.source === 'speech' && speech.active) {
      const { utteranceId, epoch } = speech.active
      actor.speechMouth = { utteranceId, epoch, fallback: resolvePart('mouth', { ...inputs, manual: actor.manual }) }
    } else delete actor.speechMouth
  }

  /**
   * One tick from tracking, AI and idle. Values are in model axis units and replace the previous tick.
   * mouth applies only while its utterance is active. Returns false for a model that is no longer current.
   */
  function perform(modelId: ModelId, next: Omit<Inputs, 'manual'>,
    mouth?: { utteranceId: string, epoch: number, value?: number }, carry?: Carry) {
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
    // Keep the origin during natural release so late or disconnected outputs never take its tail.
    if (!Object.keys(inputs.ai ?? {}).length) speechActing = undefined
    else if (speaking) speechActing = { epoch: mouth.epoch, utteranceId: mouth.utteranceId }
    actingCarry = carry && speechActing && carry.epoch === speechActing.epoch && carry.utteranceId !== speechActing.utteranceId
      ? { ...carry, own: clean(carry.own), prior: clean(carry.prior) } : undefined
    const before = JSON.stringify([actor.pose, actor.speechMouth, actor.speechActing])
    resolvePose()
    if (JSON.stringify([actor.pose, actor.speechMouth, actor.speechActing]) !== before) commit()
    return true
  }

  type Listener = (packet: SpeechPacket) => unknown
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
        // The event is already issued, so a throw or a rejection must not reach the publisher or the other listeners.
        void (async () => listener(next.packet))().catch(error => console.error('発話の通知先で失敗しました。', error))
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
    if (event.kind === 'cancelAll') {
      utterances.clear()
      if (speechActing) inputs.ai = undefined
      speechActing = actingCarry = undefined
      asked?.settle({})
    }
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
   * For modules in this process. They see the same packets as the pages, in the same order. Nobody waits for the
   * promise of a listener. What it throws or rejects with is logged. Returns the function that stops it.
   */
  function onSpeech(listener: Listener) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  // The WAV of an utterance that is about to play or playing.
  let audioOf: (audioId: string) => Uint8Array | undefined = () => undefined
  function reserve(next: Reserved) {
    if (next.sessionId !== state.sessionId || next.epoch !== speech.epoch) return
    // Only the output that has the voice will need it. Another one that gets the voice before the start loads it then.
    for (const [client, { id }] of clients) if (id === turn.selected) send(client, next, 'reserve')
  }

  function show(next: { model: Model, bytes: Buffer }) {
    const { actor } = state
    if (actor?.model.id !== next.model.id) {
      if (actor && proven) previous = { model: actor.model, bytes: bytes! }
      proven = false
    }
    state.actor = { model: next.model, loadRevision: state.revision + 1, manual: {}, pose: {} }
    bytes = next.bytes
    inputs = {}
    speechMouth = undefined
    speechActing = actingCarry = undefined
  }
  async function change(url: string, req: IncomingMessage) {
    const { modelId, loadRevision, part, value, x, y, scale, enabled, mode, output } = JSON.parse((await body(req, 256)).toString())
    const { actor } = state
    // This is about the pages and not about the picture, so the Snapshot stays as it is.
    if (url === '/output/number') return tellOutputs('number')
    if (url === '/voice') return selectVoice(output)
    if (url === '/model/commit') {
      if (!candidate || modelId !== candidate.model.id) throw new Refusal(409)
      show(candidate)
      candidate = undefined
    } else if (url === '/model/restore') {
      // modelId is the model to leave, so a repeated or late request cannot undo anything newer.
      if (!previous || modelId !== actor?.model.id || modelId === previous.model.id) throw new Refusal(409)
      show(previous)
    } else if (url === '/scene') {
      const { offset, minScale, maxScale } = sceneLimits
      if (![x, y, scale].every(Number.isFinite) || Math.max(Math.abs(x), Math.abs(y)) > offset ||
          scale < minScale || scale > maxScale) throw new Refusal(400)
      state.scene = { ...state.scene, x, y, scale }
    } else if (url === '/physics') {
      if (typeof enabled !== 'boolean') throw new Refusal(400)
      state.physics = enabled
    } else if (url === '/mode') {
      if (!modes.includes(mode)) throw new Refusal(400)
      state.mode = mode
      for (const listener of modeListeners) listener(mode)
    } else {
      if (!actor || modelId !== actor.model.id) throw new Refusal(409)
      if (url === '/output/reload') {
        actor.loadRevision = state.revision + 1
      } else {
        if (loadRevision !== undefined && loadRevision !== actor.loadRevision) throw new Refusal(409)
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
  const changes = ['/model/commit', '/model/restore', '/manual', '/scene', '/physics', '/mode', '/output/reload', '/output/number', '/voice']

  /** Requests that other modules in this process answer, with the same checks as the changes above. */
  const actions = new Map<string, { limit: number, run: Action }>()
  let closing = false
  const modeListeners = new Set<(mode: Mode) => void>()
  function setMode(next: Mode) {
    if (state.mode === next) return
    state.mode = next
    resolvePose()
    commit()
  }
  function onMode(listener: (mode: Mode) => void) {
    modeListeners.add(listener)
    return () => { modeListeners.delete(listener) }
  }

  async function listen(port: number, control: boolean) {
    const routes = new Map(shared)
    routes.set('/', control ? 'web/control.html' : 'web/output.html')
    if (control) {
      routes.set('/control.js', 'dist/src/control.js')
      routes.set('/control.css', 'web/control.css')
      routes.set('/contract.js', 'dist/src/contract.js')
      routes.set('/operator/panel.js', 'dist/src/operator/panel.js')
      routes.set('/operator/logic.js', 'dist/src/operator/logic.js')
      routes.set('/operator/operator.css', 'web/operator/operator.css')
      routes.set('/talk.js', 'dist/src/talk.js')
      routes.set('/capture.js', 'web/capture.js')
      routes.set('/conversation/audio.js', 'dist/src/conversation/audio.js')
      routes.set('/model/inspect.js', 'dist/src/model/inspect.js')
      routes.set('/camera.js', 'dist/src/camera.js')
      routes.set('/tracking/face.js', 'dist/src/tracking/face.js')
      routes.set('/mediapipe/face_landmarker.task', '.runtime/face/face_landmarker.task')
      for (const name of ['vision_bundle.mjs', ...['', '_nosimd'].flatMap(kind =>
        ['js', 'wasm'].map(type => `wasm/vision_wasm${kind}_internal.${type}`))]) {
        routes.set('/mediapipe/' + name, 'node_modules/@mediapipe/tasks-vision/' + name)
      }
    } else {
      for (const name of ['output', 'obs/page', 'obs/receiver', 'obs/turn', 'obs/voice']) {
        routes.set(`/${name}.js`, `dist/src/${name}.js`)
      }
      routes.set('/obs/gate.js', 'web/obs/gate.js')
      routes.set('/obs/caption.css', 'web/obs/caption.css')
    }
    const server = createServer(async (req, res) => {
      const url = req.url ?? ''
      const fail = (status: number) => {
        // A browser reads the answer only after sending the whole body, so what was refused is read and thrown away.
        let left = 2 * maxBytes
        if (!req.complete) req.on('data', chunk => { if ((left -= chunk.length) < 0) req.destroy() })
        res.writeHead(status).end()
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', `default-src 'self';${control ? ` connect-src 'self' ws://${host};` : ''} script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'`)
      if (!control) {
        // Lets the page share memory with its audio thread, which is how it knows that it is silent before it closes.
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
      }
      if (req.headers.host !== host) return fail(403)
      if (req.method === 'GET') {
        if (control && url === '/output-url') {
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end(output.url)
          return
        }
        // An output says under the id of its own subscription whether it shows the load it was given, and asks whether
        // it may sound. This never changes the Snapshot, and it is refused when another page's script sends it. So is a
        // subscription from such a page.
        const report = control ? null : url.match(reportUrl)
        const voice = control ? null : url.match(voiceUrl)
        const began = control ? null : url.match(beganUrl)
        const site = req.headers['sec-fetch-site']
        if ((report || voice || began || url === '/events') && site && site !== 'same-origin') return fail(403)
        if (began) {
          const [, id, session, utteranceId, atMs, missed] = began
          // Refused, the output stops what it has begun, because the others went on without it.
          if (session !== state.sessionId || id !== asked?.id || utteranceId !== asked?.utteranceId) return fail(409)
          if (missed) {
            asked!.settle({ missed: missed as Missed })
          } else {
            const at = Number(atMs)
            if (!Number.isFinite(at) || at < asked!.minAtMs || at > asked!.maxAtMs) {
              asked!.settle({ missed: 'late' })
              return fail(400)
            }
            asked!.settle({ atMs: at })
          }
          res.writeHead(204).end()
          return
        }
        if (voice) {
          const [, id, session, count, sound, ability] = voice
          if (!pages.has(id!)) return fail(404)
          if (session !== state.sessionId) return fail(409)
          // A page that is closing says so after its subscription has ended. It gets no permission.
          const online = connectedOutputs().some(client => client.id === id)
          const { holder } = turn
          const granted = turn.ask(id!, Number(count), sound === 'on', online ? ability as Ability : 'hidden')
          // The page that waits for this one need not wait for its own next request.
          if (holder === id && turn.holder !== id) askAll()
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ granted }))
          return
        }
        if (report) {
          const [, id, session, modelId, attempt, result] = report
          res.writeHead(hear(id!, session!, { modelId: modelId!, attempt: Number(attempt), shown: result === 'shown' })).end()
          return
        }
        const audio = control ? undefined : url.startsWith('/audio/') ? audioOf(url.slice(7)) : undefined
        if (audio) {
          res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(audio)
          return
        }
        if (url === '/events') {
          // A page that lost its connection comes back as itself. One that was opened again is another page.
          // It brings its number too, because after a restart only the pages themselves still know theirs.
          const before = control ? undefined : String(req.headers['last-event-id']).match(/^([0-9a-f-]{36})(?:\.(\d{1,9}))?$/)
          const claimed = Number(before?.[2] ?? pages.get(before?.[1]!)?.number)
          const known = !!before && (pages.get(before[1]!)?.number === claimed ||
            claimed > 0 && !pages.has(before[1]!) && ![...pages.values()].some(({ number }) => number === claimed))
          const id = known ? before[1]! : randomUUID()
          for (const [other, client] of clients) if (client.id === id) {
            clients.delete(other)
            other.destroy()
            // The replaced subscription no longer triggers its close path, so any pending begin is released now.
            if (asked?.id === id) asked.settle({ missed: 'late' })
          }
          if (!control && connectedOutputs().length >= maxOutputs) return fail(503)
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          clients.set(res, { control, id })
          if (!control) {
            const number = known ? claimed : lastNumber + 1
            pages.set(id, { number, name: browserName(req.headers['user-agent']) })
            prunePages()
            if (number > lastNumber) {
              lastNumber = number
              // Without this only the number of a later page could repeat, after a restart.
              keep(turn.holder)
            }
            send(res, { id, number }, 'client', `${id}.${number}`)
          }
          tellNow(res)
          res.on('close', () => {
            if (!clients.delete(res)) return
            if (asked?.id === id) asked.settle({ missed: 'late' })
            if (!control) reportOutputs()
          })
          return
        }
        if (bytes && state.actor && url === '/model/' + state.actor.model.id) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes)
          return
        }
        const routeKey = control && /^\/mediapipe\/vision_bundle\.mjs\?try=[1-9]\d{0,5}$/.test(url)
          ? '/mediapipe/vision_bundle.mjs' : url
        const file = routes.get(routeKey)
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
      // Once the service ends, nothing new may make it sound or change it. Stop still works.
      if (closing && url !== '/stop') return fail(503)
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
        } else if (actions.has(url)) {
          const { limit, run } = actions.get(url)!
          const page = req.headers['x-control-page']
          const result = await run(() => body(req, limit), typeof page === 'string' ? page : undefined)
          if (result) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
          else res.writeHead(204).end()
        } else fail(404)
      } catch (error) {
        fail(error instanceof Refusal ? error.status : 400)
      }
    })
    // The control page subscribes like this and stops through it. What it says passes the same checks as a request.
    if (control) server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy())
      const { host: asked, origin, upgrade } = req.headers
      if (req.url !== '/events' || asked !== host || origin !== 'http://' + host || upgrade?.toLowerCase() !== 'websocket') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return
      }
      const client = openSocket(req, socket, head, async text => {
        let said
        try {
          said = JSON.parse(text)
        } catch {}
        const { stop: id, key: given, page } = said ?? {}
        if (!Number.isSafeInteger(id)) return client!.destroy()
        const right = given === key, action = actions.get('/stop')
        let outcome: 'ok' | 'forbidden' | 'failed' = !right ? 'forbidden' : action ? 'ok' : 'failed'
        if (right && action) {
          try {
            await action.run(async () => Buffer.alloc(0), typeof page === 'string' ? page : undefined)
          } catch {
            outcome = 'failed'
          }
        }
        sendStopped(client!, { id, outcome })
      })
      if (!client) return
      clients.set(client, { control, id: randomUUID() })
      client.on('close', () => { clients.delete(client) })
      tellNow(client)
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
      setMode,
      onMode,
      controlEvent,
      /** Announces audio to the outputs. serveAudio says what they may read: nothing that has ended or was cancelled. */
      reserve,
      begin,
      serveAudio: (read: typeof audioOf) => { audioOf = read },
      /**
       * Answers POST on the control side only. limit is the size of the body in bytes. What run returns is sent as
       * JSON to the page that asked and to nobody else. It may throw a Refusal. run is called when the request begins,
       * which can be long before its body is there. page is what the control page says about itself, not checked.
       */
      handle: (path: string, limit: number, run: Action) => { actions.set(path, { limit, run }) },
      /**
       * Silences the outputs before this service ends, so that the next one need not wait for the page that sounded.
       * Returns false when that page did not say within ms that it is silent.
       */
      async silence(ms = 1500) {
        closing = true
        turn.select(undefined)
        askAll()
        for (const until = now() + ms; turn.holder && now() < until;) await sleep(20)
        return !turn.holder
      },
      close() {
        clearInterval(watch)
        // The server does not count sockets as its connections.
        for (const client of clients.keys()) client.destroy()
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

export type Live = Awaited<ReturnType<typeof start>>
