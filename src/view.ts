import type { Snapshot } from './contract.js'
import { openPlayer, type Player } from './model/player.js'

const mount = document.querySelector<HTMLElement>('#stage')!
let player: Player | undefined
let activeId: string | undefined
let latest: Snapshot | undefined
let loading = false
const events = new EventSource('/events')

function message(text: string) {
  const status = document.querySelector('#status')
  if (status) status.textContent = text
}

function paint(target: Player, state: Snapshot) {
  const width = Math.max(1, mount.clientWidth)
  const height = Math.max(1, mount.clientHeight)
  target.draw(state.actor!.mouth, width, height)
  target.canvas.dataset.model = state.actor!.model.id
  target.canvas.dataset.revision = String(state.revision)
}

async function display() {
  if (loading || !latest) return
  const model = latest.actor?.model
  if (!model) {
    player?.dispose()
    player = undefined
    activeId = undefined
    mount.querySelector('canvas')?.remove()
    window.dispatchEvent(new CustomEvent('pose', { detail: latest }))
    message('モデルを選択してください。')
    return
  }
  loading = true
  let next: Player | undefined
  try {
    if (!player || activeId !== model.id) {
      const response = await fetch('/model/' + model.id)
      if (!response.ok) throw Error('モデルを取得できません。再読み込みしてください。')
      next = await openPlayer(new Uint8Array(await response.arrayBuffer()), model.format, model.mouth)
      if (latest.actor?.model.id !== model.id) return
      paint(next, latest)
      mount.replaceChildren(next.canvas)
      player?.dispose()
      player = next
      activeId = model.id
      next = undefined
    } else {
      paint(player, latest)
    }
    window.dispatchEvent(new CustomEvent('pose', { detail: latest }))
    message('')
  } catch (error) {
    message(error instanceof Error ? error.message : '描画できません。')
    console.error(error)
  } finally {
    next?.dispose()
    loading = false
    if (latest?.actor?.model.id !== model.id) void display()
  }
}

events.onmessage = event => {
  latest = JSON.parse(event.data)
  void display()
}
events.onerror = () => message('切断しました。サービスへの再接続を待っています。')
new ResizeObserver(() => void display()).observe(mount)
