import { defaultScene, sceneLimits, type Snapshot } from '../contract.js'

export type Placement = Pick<Snapshot['scene'], 'x' | 'y' | 'scale'>
export const home: Placement = { x: defaultScene.x, y: defaultScene.y, scale: defaultScene.scale }

/** The form shows percent. The contract uses fractions of the screen and a factor. */
const { offset, minScale, maxScale } = sceneLimits
export const fields = [
  { name: 'x', label: '横位置（%）', hint: '右が＋', min: -offset * 100, max: offset * 100 },
  { name: 'y', label: '縦位置（%）', hint: '下が＋', min: -offset * 100, max: offset * 100 },
  { name: 'scale', label: '倍率（%）', hint: '100 が標準', min: minScale * 100, max: maxScale * 100 }
] as const
export type Field = typeof fields[number]['name']

export function same(a: Placement, b: Placement) {
  return a.x === b.x && a.y === b.y && a.scale === b.scale
}

export function percent(value: number) {
  return String(Math.round(value * 10000) / 100)
}

export function readPlacement(texts: Record<Field, string>) {
  const placement: Placement = { ...home }
  const invalid: Field[] = []
  for (const { name, min, max } of fields) {
    const value = texts[name].trim() ? Number(texts[name]) : NaN
    if (value >= min && value <= max) placement[name] = Math.round(value * 100) / 10000
    else invalid.push(name)
  }
  return { placement, invalid }
}

type Store = Pick<Storage, 'getItem' | 'setItem'>
export const storageKey = 'soullive.operator'
export type Loaded = { kind: 'none' | 'unreadable' | 'unavailable' } | { kind: 'saved', placement: Placement }

/** Takes a function because reading localStorage itself can throw. Leaves unreadable data as it is. */
export function load(store: () => Store): Loaded {
  let text: string | null
  try {
    text = store().getItem(storageKey)
  } catch {
    return { kind: 'unavailable' }
  }
  if (text === null) return { kind: 'none' }
  try {
    const { version, placement } = JSON.parse(text)
    const valid = version === 1 && fields.every(({ name, min, max }) =>
      Number.isFinite(placement[name]) && placement[name] >= min / 100 && placement[name] <= max / 100)
    if (valid) return { kind: 'saved', placement: { x: placement.x, y: placement.y, scale: placement.scale } }
  } catch {}
  return { kind: 'unreadable' }
}

export function save(store: () => Store, { x, y, scale }: Placement) {
  try {
    store().setItem(storageKey, JSON.stringify({ version: 1, placement: { x, y, scale } }))
    return true
  } catch {
    return false
  }
}

/** Accepts only the bare output address. Anything else could carry the control key. */
export function outputUrl(text: string, controlOrigin: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(text) || !URL.canParse(text)) return undefined
  return new URL(text).origin === controlOrigin ? undefined : text
}

export interface Link {
  phase: 'connecting' | 'open' | 'lost' | 'closed'
  sessionId?: string
  /** The service restarted, so the key held by this page is no longer valid. */
  replaced: boolean
}

export function nextLink(link: Link, event: 'lost' | 'closed' | { sessionId: string }): Link {
  if (typeof event === 'string') return { ...link, phase: event }
  const { sessionId } = event
  const replaced = link.replaced || link.sessionId !== undefined && link.sessionId !== sessionId
  return { phase: 'open', sessionId, replaced }
}

export type DeviceState = 'off' | 'waiting' | 'ready' | 'missing' | 'denied' | 'lost' | 'failed'
export type DeviceEvent = 'request' | 'ready' | 'ended' | 'off' | { error: unknown }

/** error is what getUserMedia rejected with. */
export function nextDevice(state: DeviceState, event: DeviceEvent): DeviceState {
  if (event === 'request') return 'waiting'
  if (event === 'ended') return state === 'ready' || state === 'waiting' ? 'lost' : state
  if (typeof event === 'string') return event
  const name = (event.error as { name?: unknown } | null | undefined)?.name
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'missing'
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied'
  return 'failed'
}
