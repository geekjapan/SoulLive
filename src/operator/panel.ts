import type { Mode, Snapshot } from '../contract.js'
import {
  fields, home, load, nextDevice, nextLink, outputUrl, percent, readPlacement, same, save,
  type DeviceEvent, type DeviceState, type Field, type Link, type Placement
} from './logic.js'

/** 'ok' means that the service accepted the request. 'forbidden' means that it refused the control key. */
export type Outcome = 'ok' | 'forbidden' | 'failed'
export type { Mode }
export type Device = 'camera' | 'microphone'

/**
 * What the control page connects. Leave out whatever is not connected: the panel then names it as such.
 * The control key stays inside these functions. The panel never shows or logs what they throw.
 */
export interface Ports {
  /** Resolves with the body of GET /output-url. */
  outputUrl(): Promise<string>
  /** The panel reports success only after a Snapshot carries the same values. */
  applyScene?(placement: Placement): Promise<Outcome>
  /** Report the mode in effect through Operator.mode. 'ok' alone does not change what is shown. */
  setMode?(mode: Mode): Promise<Outcome>
  /** Cancels preparing, playing and queued speech with its captions. */
  stop?(): Promise<Outcome>
  /** Opens the device from a click. Reject with the getUserMedia error, resolve once input arrives. */
  devices?: Partial<Record<Device, () => Promise<void>>>
}

export interface Operator {
  snapshot(next: Pick<Snapshot, 'sessionId' | 'scene'>): void
  link(event: 'lost' | 'closed'): void
  mode(mode: Mode): void
  /** Report 'ended' when a track ends and 'ready' when input returns without a click. */
  device(kind: Device, event: DeviceEvent): void
}

const waitMs = 5000
/** A stop that arrives is answered at once. After this the operator should do something else. */
const confirmMs = 1000
const modes = { manual: '手動', tracking: '追跡', ai: 'AI' }
const deviceNames = { camera: 'カメラ', microphone: 'マイク' }
const deviceTexts: Record<DeviceState, string> = {
  off: '停止中',
  waiting: 'ブラウザーの許可を確認してください。',
  ready: '入力中',
  missing: '機器が見つかりません。接続して再試行してください。',
  denied: '使用が許可されていません。ブラウザーのサイト設定で許可して再試行してください。',
  lost: '接続が切れました。機器を確認して再試行してください。',
  failed: '開始できません。ほかのアプリが使用していないか確認してください。'
}
const newUrl = '端末に表示された新しい操作用 URL を開いてください。'

const unconfirmed = '停止を確認できません。声が続いているときは、OBS で SoulLive のブラウザソースをミュートするか、配信画面を閉じてください。'

function linkText({ phase, replaced }: Link) {
  if (replaced) return 'サービスが再起動しました。' + newUrl
  if (phase === 'connecting') return 'サービスに接続しています。'
  if (phase === 'open') return 'サービスに接続中'
  if (phase === 'lost') return 'サービスとの接続が切れました。再接続を待っています。'
  return 'サービスに接続できません。起動を確認してページを再読み込みしてください。'
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, attributes: Record<string, string> = {}, ...children: (Node | string)[]
) {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  element.append(...children)
  return element
}

async function limited<T>(call: () => Promise<T>): Promise<T | undefined> {
  let timer
  try {
    return await Promise.race([call(), new Promise<undefined>(resolve => { timer = setTimeout(resolve, waitMs) })])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export function mountOperator(host: HTMLElement, ports: Ports, emergency?: { button: HTMLButtonElement, status: HTMLElement }): Operator {
  // A shadow root keeps control.ts and control.css from reaching these elements by tag name.
  const root = host.attachShadow({ mode: 'open' })
  const store = () => localStorage
  let link: Link = { phase: 'connecting', replaced: false }
  const linkStatus = el('p', { id: 'link', role: 'status' })

  // Placement
  const { applyScene } = ports
  const loaded = load(store)
  const saved = loaded.kind === 'saved' ? loaded.placement : undefined
  const sceneStatus = el('p', { id: 'scene-status', role: 'status' })
  const submit = el('button', { type: 'submit' }, applyScene ? '反映して保存' : '保存')
  const reset = el('button', { type: 'button' }, '初期位置に戻す')
  const inputs = {} as Record<Field, HTMLInputElement>
  const errors = {} as Record<Field, HTMLElement>
  const rows = fields.map(({ name, label, hint, min, max }) => {
    inputs[name] = el('input', {
      id: name, type: 'number', step: 'any', min: String(min), max: String(max), 'aria-describedby': `${name}-hint ${name}-error`
    })
    errors[name] = el('span', { id: name + '-error', class: 'error' })
    return el('div', { class: 'field' }, el('label', { for: name }, label), inputs[name],
      el('span', { id: name + '-hint' }, `${hint}、${min}～${max}`), errors[name])
  })
  const form = el('form', { novalidate: '', 'aria-labelledby': 'scene-title' },
    el('h2', { id: 'scene-title' }, '位置と倍率'), ...rows, el('div', { class: 'actions' }, submit, reset), sceneStatus)
  let current: Placement | undefined
  let edits = 0
  let dirty = false
  let busy = false
  let confirm: (() => void) | undefined

  function show(placement: Placement) {
    for (const { name } of fields) inputs[name].value = percent(placement[name])
    validate()
  }
  function validate() {
    const result = readPlacement({ x: inputs.x.value, y: inputs.y.value, scale: inputs.scale.value })
    for (const { name, min, max } of fields) {
      const bad = result.invalid.includes(name)
      inputs[name].setAttribute('aria-invalid', String(bad))
      errors[name].textContent = bad ? `${min}～${max} の数値を入力してください。` : ''
    }
    return result
  }
  function confirmed(target: Placement) {
    return new Promise<true>(resolve => {
      confirm = () => { if (current && same(current, target)) resolve(true) }
      confirm()
    })
  }
  async function send(target: Placement): Promise<Outcome> {
    const outcome = await limited(() => applyScene!(target))
    if (outcome !== 'ok') return outcome ?? 'failed'
    const seen = await limited(() => confirmed(target))
    confirm = undefined
    return seen ? 'ok' : 'failed'
  }
  async function apply(target: Placement, restoring = false) {
    if (busy) {
      sceneStatus.textContent = '前の操作の結果を待っています。'
      return
    }
    busy = true
    const edit = edits
    let text: string
    if (applyScene) sceneStatus.textContent = restoring ? '前回の位置と倍率を復元しています。' : '反映しています。'
    const outcome = applyScene ? await send(target) : 'ok'
    if (outcome !== 'ok') {
      dirty = true
      text = (restoring ? '前回の設定の復元を確認できません。' : '反映を確認できません。保存していません。') +
        (outcome === 'forbidden' ? newUrl : '入力した値は残っています。もう一度お試しください。')
    } else {
      if (edit === edits) dirty = false
      if (restoring) text = '前回の位置と倍率を復元しました。'
      else if (save(store, target)) text = applyScene ? '反映して保存しました。' : '保存しました。配信画面には反映していません。'
      else text = (applyScene ? '反映しましたが、' : '') + '保存できません。再起動すると今回の変更は失われます。'
      if (edit !== edits) text += '編集中の値はまだ反映していません。'
    }
    sceneStatus.textContent = text
    busy = false
    if (applyScene && !dirty && current) show(current)
  }
  form.addEventListener('input', () => {
    edits++
    dirty = true
    sceneStatus.textContent = ''
    validate()
  })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const { placement, invalid } = validate()
    if (invalid[0]) inputs[invalid[0]].focus()
    else void apply(placement)
  })
  reset.addEventListener('click', () => {
    edits++
    dirty = true
    show(home)
    void apply(home)
  })
  show(saved ?? home)
  if (loaded.kind === 'unreadable') sceneStatus.textContent = '保存された設定を読めないため、使用しません。次の保存で置き換えます。'
  if (loaded.kind === 'unavailable') sceneStatus.textContent = 'このブラウザーでは設定を保存できません。'

  // Output URL
  const urlField = el('input', { id: 'url', readonly: '' })
  const copy = el('button', { type: 'button' })
  const urlStatus = el('p', { id: 'url-status', role: 'status' })
  let url: string | undefined
  let request = 0
  async function readUrl() {
    const turn = ++request
    url = undefined
    urlField.value = ''
    copy.textContent = 'URL を再取得'
    urlStatus.textContent = ''
    const text = await limited(() => ports.outputUrl())
    if (turn !== request) return
    url = typeof text === 'string' ? outputUrl(text, location.origin) : undefined
    if (url) {
      urlField.value = url
      copy.textContent = 'URL をコピー'
    } else {
      urlStatus.textContent = '出力 URL を取得できません。'
    }
  }
  copy.addEventListener('click', async () => {
    if (!url) return void readUrl()
    try {
      await navigator.clipboard.writeText(url)
      urlStatus.textContent = 'コピーしました。'
    } catch {
      urlField.focus()
      urlField.select()
      urlStatus.textContent = 'コピーできません。選択した URL を Ctrl+C（Mac は ⌘C）でコピーしてください。'
    }
  })

  // Stop, mode and devices appear only when connected
  const live = el('section', { 'aria-label': '動作' })
  const liveStatus = el('p', { id: 'live-status', role: 'status' })
  const missing: string[] = []
  const modeButtons = new Map<Mode, HTMLButtonElement>()
  const deviceRows = new Map<Device, { state: DeviceState, text: HTMLElement, button: HTMLButtonElement }>()
  async function demand(label: string, call: () => Promise<Outcome>) {
    liveStatus.textContent = label + 'を要求しています。'
    const outcome = await limited(call)
    liveStatus.textContent = outcome === 'ok' ? label + 'の要求を受け付けました。'
      : label + 'を確認できません。' + (outcome === 'forbidden' ? newUrl : 'もう一度お試しください。')
  }
  if (!applyScene) missing.push('位置と倍率の配信画面への反映')
  if (ports.stop) {
    const stop = el('button', { type: 'button', class: 'stop' }, '発話を停止')
    // Never disabled: a stop must stay available while the connection is in doubt.
    let last = 0
    const requestStop = async () => {
      const turn = ++last
      const show = (text: string) => {
        if (turn !== last) return
        liveStatus.textContent = text
        if (emergency) emergency.status.textContent = text
      }
      show('停止を送りました。確認を待っています。')
      const late = setTimeout(show, confirmMs, unconfirmed)
      const outcome = await ports.stop!().catch(() => 'failed')
      clearTimeout(late)
      // An answer that comes late is still an answer.
      show(outcome === 'ok' ? '停止しました。' : unconfirmed + (outcome === 'forbidden' ? newUrl : ''))
    }
    stop.addEventListener('click', requestStop)
    emergency?.button.addEventListener('click', requestStop)
    live.append(stop)
  } else missing.push('発話の停止')
  if (ports.setMode) {
    const group = el('div', { class: 'actions', role: 'group', 'aria-label': 'モード' })
    for (const [mode, label] of Object.entries(modes) as [Mode, string][]) {
      const button = el('button', { type: 'button', 'aria-pressed': 'false' }, label)
      button.addEventListener('click', () => void demand(label + 'への切替', () => ports.setMode!(mode)))
      modeButtons.set(mode, button)
      group.append(button)
    }
    live.append(group)
  } else missing.push('モード切替')
  live.append(liveStatus)
  for (const [kind, name] of Object.entries(deviceNames) as [Device, string][]) {
    const start = ports.devices?.[kind]
    if (!start) {
      missing.push(name)
      continue
    }
    const text = el('span', { id: kind, role: 'status' })
    const button = el('button', { type: 'button', 'aria-describedby': kind })
    // No time limit: the browser may be waiting for the user's permission.
    button.addEventListener('click', async () => {
      device(kind, 'request')
      try {
        await start()
        // The owner may already have reported that the track ended.
        if (deviceRows.get(kind)!.state === 'waiting') device(kind, 'ready')
      } catch (error) {
        if (deviceRows.get(kind)!.state === 'waiting') device(kind, { error })
      }
    })
    deviceRows.set(kind, { state: 'off', text, button })
    live.append(el('div', { class: 'device' }, text, button))
    device(kind, 'off')
  }
  function device(kind: Device, event: DeviceEvent) {
    const row = deviceRows.get(kind)
    if (!row) return
    row.state = nextDevice(row.state, event)
    row.text.textContent = deviceNames[kind] + '：' + deviceTexts[row.state]
    row.button.textContent = deviceNames[kind] + (['missing', 'denied', 'lost', 'failed'].includes(row.state) ? 'を再試行' : 'を開始')
    row.button.disabled = row.state === 'waiting' || row.state === 'ready'
  }

  function renderLink() {
    linkStatus.textContent = linkText(link)
    linkStatus.dataset.phase = link.replaced ? 'replaced' : link.phase
    submit.disabled = reset.disabled = !!applyScene && (link.phase !== 'open' || link.replaced)
  }

  root.append(
    el('link', { rel: 'stylesheet', href: '/operator/operator.css' }),
    linkStatus,
    ...(ports.stop || ports.setMode || deviceRows.size ? [live] : []),
    form,
    el('section', { 'aria-labelledby': 'url-title' },
      el('h2', { id: 'url-title' }, '配信画面'),
      el('label', { for: 'url' }, 'OBS ブラウザソースの URL'), urlField, copy, urlStatus)
  )
  if (missing.length) root.append(el('p', { id: 'missing' }, '未接続：' + missing.join('、')))
  renderLink()
  void readUrl()

  return {
    snapshot({ sessionId, scene }) {
      const before = link.sessionId
      link = nextLink(link, { sessionId })
      current = { x: scene.x, y: scene.y, scale: scene.scale }
      confirm?.()
      renderLink()
      if (before !== undefined && before !== sessionId) void readUrl()
      if (!applyScene || link.replaced || dirty || busy) return
      // A restarted service begins at the default. Any other placement was chosen in this session and wins.
      if (before === undefined && saved && same(current, home) && !same(saved, home)) void apply(saved, true)
      else show(current)
    },
    link(event) {
      link = nextLink(link, event)
      renderLink()
    },
    mode(mode) {
      for (const [name, button] of modeButtons) button.setAttribute('aria-pressed', String(name === mode))
    },
    device
  }
}
