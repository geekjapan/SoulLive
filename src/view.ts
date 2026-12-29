import type { OutputStatus, Part, Snapshot } from './contract.js'
import { openPlayer, type Player } from './model/player.js'

type Shown = Snapshot & { actor: NonNullable<Snapshot['actor']> }
const mount = document.querySelector<HTMLElement>('#stage')!
const status = document.querySelector('#status')
let events: EventSource
let latest: Snapshot | undefined
let player: Player | undefined
/** What the player last drew. It stays on screen while a newer model is loading or has failed. */
let shown: Shown | undefined
/** The load that failed, as session and loadRevision, and what to tell the operator about it. */
let failedLoad: { attempt: string, text: string } | undefined
let reported: string | undefined
let loading = false
let ticking = false

function release(old: Player | undefined) {
  try {
    old?.dispose()
  } catch (error) {
    // The picture on screen belongs to another player by now.
    console.error('以前のモデルを解放できません。', error)
  }
}

function connect() {
  events?.close()
  events = new EventSource('/events' + (reported ? '?failed=' + reported : ''))
  events.onmessage = event => {
    latest = JSON.parse(event.data)
    void display()
  }
  events.onerror = () => message('切断しました。サービスへの再接続を待っています。')
  events.addEventListener('outputs', event => {
    window.dispatchEvent(new CustomEvent<OutputStatus>('outputs', { detail: JSON.parse(event.data) }))
  })
}

function message(text: string) {
  if (status) status.textContent = text
}

/** An output has no place for text and no right to write, so it names the failed model in its subscription. */
function report(failed: string | undefined) {
  if (status || reported === failed) return
  reported = failed
  connect()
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

function fail(error: unknown, id: string) {
  const text = error instanceof Error ? error.message : '描画できません。'
  message(text)
  console.error(error)
  report(id)
  return text
}

function tick() {
  if (!latest?.physics || !player || !shown) {
    ticking = false
    return
  }
  try {
    paint(player, shown)
    requestAnimationFrame(tick)
  } catch (error) {
    ticking = false
    fail(error, shown.actor.model.id)
  }
}

async function display() {
  if (loading || !latest) return
  if (!latest.actor) {
    release(player)
    player = shown = failedLoad = undefined
    mount.querySelector('canvas')?.remove()
    window.dispatchEvent(new CustomEvent('pose', { detail: latest }))
    message('モデルを選択してください。')
    return
  }
  const { model } = latest.actor
  const attempt = attemptOf(latest)
  const usable = player && shown?.actor.model.id === model.id && !player.canvas.getContext('webgl2')?.isContextLost()
  // A model that failed is read again only after the operator asks for it.
  if (!usable && failedLoad?.attempt === attempt) return message(failedLoad.text)
  loading = true
  let next: Player | undefined
  try {
    if (!usable) {
      const response = await fetch('/model/' + model.id)
      if (!response.ok) throw Error('モデルを取得できません。再読み込みしてください。')
      next = await openPlayer(new Uint8Array(await response.arrayBuffer()), model.format, model.rig)
      if (latest.actor?.model.id !== model.id) return
      shown = drawLatest(next)
      mount.replaceChildren(next.canvas)
      const old = player
      player = next
      next = undefined
      failedLoad = undefined
      release(old)
    } else {
      shown = drawLatest(player!)
    }
    window.dispatchEvent(new CustomEvent('pose', { detail: shown }))
    message('')
    report(undefined)
    if (shown.physics && !ticking) {
      ticking = true
      requestAnimationFrame(tick)
    }
  } catch (error) {
    const text = fail(error, model.id)
    if (!usable) failedLoad = { attempt, text }
  } finally {
    release(next)
    loading = false
    if (attemptOf(latest) !== attempt) void display()
  }
}

function drawLatest(target: Player) {
  const state = latest as Shown
  paint(target, state)
  return state
}

connect()
new ResizeObserver(() => void display()).observe(mount)
