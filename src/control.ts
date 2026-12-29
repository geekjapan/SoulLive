import { maxBytes, type MouthCommand, type Snapshot } from './contract.js'
import { inspect } from './model/inspect.js'
import { openPlayer } from './model/player.js'

const key = location.hash.slice(1)
const input = document.querySelector<HTMLInputElement>('#file')!
const slider = document.querySelector<HTMLInputElement>('#mouth')!
const controls = document.querySelector('fieldset')!
const statusText = document.querySelector('#notice')!
const result = document.querySelector('output')!
let actor: Snapshot['actor'] = null

if (!key) {
  input.disabled = true
  statusText.textContent = '起動時の操作用 URL を開いてください。'
}
fetch('/output-url').then(response => response.text()).then(url => {
  const link = document.querySelector('a')!
  link.href = url
  link.textContent = url
})

async function post(path: string, body: BodyInit) {
  const response = await fetch(path, { method: 'POST', headers: { 'X-Control-Key': key }, body })
  if (response.status === 403) throw Error('起動時の新しい操作用 URL を開いてください。')
  if (!response.ok) throw Error('変更できません。現在のモデルを確認してください。')
}
function report(error: unknown) {
  statusText.textContent = error instanceof Error ? error.message : '操作に失敗しました。'
}

input.onchange = async () => {
  const file = input.files?.[0]
  if (!file) return
  input.disabled = controls.disabled = true
  statusText.textContent = 'モデルを確認中…'
  try {
    const format = file.name.split('.').pop()?.toLowerCase()
    if (format !== 'inp' && format !== 'inx') throw Error('INP または INX を選択してください。')
    if (file.size > maxBytes) throw Error('ファイルの上限は 32 MiB です。')
    const bytes = new Uint8Array(await file.arrayBuffer())
    const axis = inspect(bytes)
    const trial = await openPlayer(bytes, format, axis)
    try {
      trial.draw(axis.rest, 320, 320)
    } finally {
      trial.dispose()
    }
    await post('/model/' + format, bytes)
    statusText.textContent = ''
  } catch (error) {
    report(error)
  } finally {
    input.value = ''
    input.disabled = false
    controls.disabled = !actor
  }
}

let pending: MouthCommand | undefined
let sending = false
async function setMouth(value: number) {
  if (!actor) return
  pending = { modelId: actor.model.id, value }
  if (sending) return
  sending = true
  try {
    while (pending) {
      const change = pending
      pending = undefined
      await post('/mouth', JSON.stringify(change))
    }
  } catch (error) {
    report(error)
  } finally {
    sending = false
  }
}
slider.oninput = () => void setMouth(slider.valueAsNumber)
for (const button of document.querySelectorAll('button')) {
  button.onclick = () => {
    const action = button.dataset.action as 'min' | 'max' | 'rest'
    if (actor) void setMouth(actor.model.mouth[action])
  }
}
window.addEventListener('pose', event => {
  actor = (event as CustomEvent<Snapshot>).detail.actor
  controls.disabled = !key || !actor || input.disabled
  if (!actor) {
    result.value = '—'
    document.querySelector('#info')!.textContent = 'ParamMouthOpenY'
    return
  }
  const { min, max, rest } = actor.model.mouth
  slider.min = String(min)
  slider.max = String(max)
  if (!pending) slider.value = String(actor.mouth)
  result.value = actor.mouth.toFixed(2)
  document.querySelector('#info')!.textContent =
    `${actor.model.format.toUpperCase()} · ${actor.model.id.slice(7, 15)}　範囲 ${min} ～ ${max}　初期値 ${rest}`
})
