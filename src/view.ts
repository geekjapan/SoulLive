import type { Part, Snapshot } from './contract.js'
import { SocketEvents } from './events.js'
import { openPlayer, type Player } from './model/player.js'

type Shown = Snapshot & { actor: NonNullable<Snapshot['actor']> }
const mount = document.querySelector<HTMLElement>('#stage')!
const status = document.querySelector('#status')
let latest: Snapshot | undefined
let player: Player | undefined
/** What the player last drew. It stays on screen while a newer model is loading or has failed. */
let shown: Shown | undefined
/** The load that failed, as session and loadRevision, and what to tell the operator about it. due: the next try will come. */
let failedLoad: { attempt: string, text: string, due?: boolean } | undefined
/**
 * A picture that was lost is opened again after these waits. More losses than this within a minute, of the same load, are
 * left to the operator, because opening a model again and again could keep the GPU from recovering at all.
 */
const retryMs = [0, 1000, 4000]
let retries: { attempt: string, atMs: number[] } = { attempt: '', atMs: [] }
let lost: Player | undefined
/** This page's own subscription, and what the service last heard about it. */
let client: string | undefined
let outcome: string | undefined
let reported: string | undefined
let reporting = false
let loading = false
let redraw = false
let ticking = false
let waiting = false
let waitingFast = false
let soonTimer: ReturnType<typeof setTimeout> | undefined
let soonFrame: number | undefined
let yielding = false
let offline = false
let notice = ''

function clearSoon() {
  clearTimeout(soonTimer)
  soonTimer = undefined
  if (soonFrame !== undefined) {
    cancelAnimationFrame(soonFrame)
    soonFrame = undefined
  }
  waitingFast = false
}

function release(old: Player | undefined) {
  try {
    old?.dispose()
  } catch (error) {
    // The picture on screen belongs to another player by now.
    console.error('以前のモデルを解放できません。', error)
  }
}

function listen(events: EventSource | SocketEvents) {
  const on = (name: string, run: (data: string) => void) =>
    events.addEventListener(name, event => run((event as MessageEvent<string>).data))
  // The pages have more to do with these. See output.ts and control.ts.
  for (const name of ['client', 'outputs', 'speech', 'reserve', 'begin', 'voice', 'number', 'stopped', 'tuning']) on(name, data => {
    if (name === 'speech') speechFirst()
    window.dispatchEvent(new CustomEvent(name, { detail: JSON.parse(data) }))
  })
  on('message', data => {
    latest = JSON.parse(data)
    window.dispatchEvent(new CustomEvent('snapshot', { detail: latest }))
    soon()
  })
  for (const type of ['open', 'error']) events.addEventListener(type, () => {
    offline = type === 'error'
    message(notice)
    if (offline) window.dispatchEvent(new CustomEvent('disconnect', { detail: events.readyState }))
  })
}

/** Says how the drawing went. While the service is away that comes first, however often the page draws meanwhile. */
function message(text: string) {
  notice = text
  if (status) status.textContent = offline ? '切断しました。サービスへの再接続を待っています。' : text
}

function settle({ sessionId, actor }: Shown, result: 'shown' | 'failed') {
  outcome = `session=${sessionId}&model=${actor.model.id}&attempt=${actor.loadRevision}&result=${result}`
  void report()
}

/**
 * An output has no place for text and no right to write, so it says beside its subscription whether the load it was
 * given is on screen. The subscription stays open, because speech reaches the page only there.
 */
async function report() {
  if (status || reporting) return
  reporting = true
  // One request at a time, so that the last one to arrive is the newest.
  while (client && reported !== outcome) {
    reported = outcome
    try {
      await fetch(`/report?client=${client}&${reported}`)
    } catch (error) {
      // The next subscription reports again.
      console.error('表示の結果を伝えられません。', error)
    }
  }
  reporting = false
}

function paint(target: Player, state: Shown) {
  const { scene, physics, actor } = state
  const { style, dataset } = target.canvas
  const pose = Object.entries(actor.pose).map(([part, { value }]) =>
    ({ uuid: actor.model.rig[part as Part]!.uuid, value }))
  target.drawPose(pose, Math.max(1, Math.round(mount.clientWidth * scene.scale)),
    Math.max(1, Math.round(mount.clientHeight * scene.scale)), physics ? performance.now() : undefined)
  style.width = style.height = scene.scale * 100 + '%'
  style.left = (0.5 + scene.x - scene.scale / 2) * 100 + '%'
  style.top = (0.5 + scene.y - scene.scale / 2) * 100 + '%'
  dataset.model = actor.model.id
  dataset.revision = String(state.revision)
}

const attemptOf = (state: Snapshot | undefined) => state?.sessionId + ':' + state?.actor?.loadRevision
const hasActor = (state: Snapshot | undefined): state is Shown => !!state?.actor

function fail(error: unknown, state: Shown) {
  const text = error instanceof Error ? error.message : '描画できません。'
  message(text)
  console.error(error)
  settle(state, 'failed')
  return text
}

const isLost = (target: Player) => !!target.canvas.getContext('webgl2')?.isContextLost()

/** The picture on screen stopped. It may belong to an older model, but the current one is what is not shown. */
function stopped(error: unknown) {
  if (!hasActor(latest)) return
  fail(error, latest)
  // A load that goes on takes the place of this picture. If it fails too, its end finds both.
  if (loading) return
  // The browser tells about the loss, and the next drawing finds it too.
  if (!player || !isLost(player) || lost === player) return
  lost = player
  // Also when the current model has just failed by itself: the same trouble may have stopped both, and this is told later.
  retry(latest)
}

/**
 * Opens the current model again later. Until then no state does, so the waits hold also while the mouth moves. reason is
 * what the operator reads in the end when the model itself could not be opened.
 */
function retry(state: Shown, reason?: string) {
  const attempt = attemptOf(state)
  // Pictures that are lost together, or before the next try has begun, take that one try.
  if (failedLoad?.due && failedLoad.attempt === attempt) return message(failedLoad.text)
  if (retries.attempt !== attempt) retries = { attempt, atMs: [] }
  const now = performance.now()
  const atMs = retries.atMs = retries.atMs.filter(at => now - at < 60000)
  const wait = retryMs[atMs.length]
  const text = wait === undefined ? reason ?? '描画が続けて中断したため、自動の描き直しを止めました。このページを再読み込みしてください。'
    : '描画が中断しました。自動で描き直しています。'
  const failed = failedLoad = { attempt, text, due: wait !== undefined }
  message(text)
  if (wait === undefined) return
  atMs.push(now)
  setTimeout(() => {
    // The operator may have chosen or asked for another load by now.
    if (failedLoad !== failed) return
    failedLoad = undefined
    void display()
  }, wait)
}

function tick() {
  if (!latest?.physics || !player || !shown) {
    ticking = false
    if (waiting && !yielding) {
      clearSoon()
      waiting = false
      void display()
    }
    return
  }
  try {
    if (!yielding) {
      if (waiting && !loading && hasActor(latest) && shown.actor.model.id === latest.actor.model.id && !isLost(player)) {
        clearSoon()
        waiting = false
        shown = drawLatest(player)
        window.dispatchEvent(new CustomEvent('pose', { detail: shown }))
        message('')
        settle(shown, 'shown')
      } else {
        paint(player, shown)
      }
    }
    requestAnimationFrame(tick)
  } catch (error) {
    ticking = false
    stopped(error)
  }
}

async function display() {
  if (!latest) return
  if (loading) {
    redraw = true
    return
  }
  if (!hasActor(latest)) {
    release(player)
    player = shown = failedLoad = undefined
    mount.querySelector('canvas')?.remove()
    window.dispatchEvent(new CustomEvent('pose', { detail: latest }))
    message('モデルを選択してください。')
    return
  }
  const asked = latest
  const { model } = asked.actor
  const attempt = attemptOf(asked)
  if (player && isLost(player) && lost !== player) stopped(Error('描画が中断しました。'))
  const usable = player && shown?.actor.model.id === model.id && !isLost(player)
  // A model that failed is read again only after the operator asks for it.
  if (!usable && failedLoad?.attempt === attempt) return message(failedLoad.text)
  loading = true
  redraw = false
  let next: Player | undefined
  try {
    if (!usable) {
      const response = await fetch('/model/' + model.id)
      if (!response.ok) throw Error('モデルを取得できません。再読み込みしてください。')
      next = await openPlayer(new Uint8Array(await response.arrayBuffer()), model.format, model.rig)
      if (latest.actor?.model.id !== model.id) return
      redraw = false
      shown = drawLatest(next)
      mount.replaceChildren(next.canvas)
      // A still picture has no next frame that would notice this. Disposing an older player also ends here.
      next.canvas.addEventListener('webglcontextlost', ({ target }) => {
        if (target === player?.canvas) stopped(Error('描画が中断しました。'))
      })
      const old = player
      player = next
      next = undefined
      failedLoad = undefined
      release(old)
    } else {
      redraw = false
      shown = drawLatest(player!)
    }
    window.dispatchEvent(new CustomEvent('pose', { detail: shown }))
    message('')
    settle(shown, 'shown')
    if (shown.physics && !ticking) {
      ticking = true
      requestAnimationFrame(tick)
    }
  } catch (error) {
    loading = false
    if (usable) {
      stopped(error)
    } else {
      const text = fail(error, asked)
      // The picture on screen may have been lost while this one was opening, and nobody has taken care of that yet.
      const gone = !!player && isLost(player) && lost !== player
      if (gone) lost = player
      // A picture that was lost, there or while it opened or was first drawn, is worth another try. A model that fails
      // by itself is not.
      const opening = attempt === attemptOf(latest) &&
        (retries.attempt === attempt || !!(error as { lost?: boolean }).lost || !!next && isLost(next))
      if ((gone || opening) && hasActor(latest)) retry(latest, text)
      else failedLoad = { attempt, text }
    }
  } finally {
    release(next)
    loading = false
    const pending = redraw
    redraw = false
    if (attemptOf(latest) !== attempt) void display()
    else if ((pending || (latest !== asked && latest !== shown)) && hasActor(latest) && player && shown?.actor.model.id === latest.actor.model.id && !isLost(player)) soon()
  }
}

/**
 * States can arrive faster than a page draws. Drawing each one would leave a queue that keeps clicks and loads waiting,
 * so whatever has arrived by the next turn is drawn once. When the same model is already on screen, pose updates wait for
 * the next animation frame (with a short timer fallback for covered windows) so 60 Hz speech frames do not saturate a
 * slower display and delay stop or caption events.
 */
function soon() {
  const sameModel = !!player && !!shown && hasActor(latest) && shown.actor.model.id === latest.actor.model.id && !isLost(player)
  if (waiting) {
    if (sameModel || waitingFast) return
    clearSoon()
  }
  waiting = true
  waitingFast = !sameModel
  const go = () => {
    // speechFirst or tick goes on with it, or already has.
    if (yielding || !waiting) return
    clearSoon()
    waiting = false
    void display()
  }
  soonTimer = setTimeout(go, sameModel ? 50 : 0)
  if (sameModel && !ticking) {
    soonFrame = requestAnimationFrame(() => {
      soonFrame = undefined
      if (!yielding && waiting) go()
    })
  }
}

/**
 * Speech changes the caption, and the picture that follows takes a while to draw. The browser shows the caption first and
 * draws after that. A covered window has no frames, so there the drawing goes on by itself.
 */
function speechFirst() {
  if (yielding) return
  yielding = true
  let frame: number | undefined
  let task: ReturnType<typeof setTimeout> | undefined
  const go = () => {
    if (!yielding) return
    yielding = false
    clearTimeout(limit)
    clearTimeout(task)
    if (frame !== undefined) cancelAnimationFrame(frame)
    if (!waiting) return
    clearSoon()
    waiting = false
    void display()
  }
  const limit = setTimeout(go, 50)
  frame = requestAnimationFrame(() => {
    frame = undefined
    task = setTimeout(go)
  })
}

function drawLatest(target: Player) {
  const state = latest as Shown
  paint(target, state)
  return state
}

window.addEventListener('client', event => {
  client = (event as CustomEvent<{ id: string }>).detail.id
  reported = undefined
  void report()
})
/** Also carries the stop of the control page. */
export const events = status ? new SocketEvents('/events') : new EventSource('/events')
listen(events)
new ResizeObserver(() => void display()).observe(mount)
