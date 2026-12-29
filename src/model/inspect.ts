import type { Axis } from '../contract.js'
import { maxBytes } from '../contract.js'

function requireModel(valid: unknown): asserts valid {
  if (!valid) throw Error('Soul2D の画像埋め込み INX / INP を確認してください。')
}

export function inspect(data: Uint8Array): Axis {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const text = (start: number, end: number) => new TextDecoder().decode(data.subarray(start, end))
  requireModel(data.length >= 24 && data.length <= maxBytes && text(0, 8) === 'TRNSRTS\0')
  let cursor = 12 + view.getUint32(8)
  requireModel(cursor + 12 <= data.length && text(cursor, cursor + 8) === 'TEX_SECT')
  const doc = JSON.parse(text(12, cursor))
  requireModel(doc?.nodes && Array.isArray(doc.param) && doc.param.length <= 4096)
  const axes = doc.param.filter((p: { name: string }) => p?.name === 'ParamMouthOpenY')
  const p = axes[0]
  if (axes.length !== 1 || p.is_vec2 || !p.bindings?.length) {
    throw Error('口の動きに割り当てた 1 軸の ParamMouthOpenY が必要です。')
  }
  const min = p.min?.[0], max = p.max?.[0], rest = p.defaults?.[0]
  requireModel(Number.isInteger(p.uuid) && p.uuid > 0 && p.uuid < 0xffffffff)
  requireModel([min, max, rest].every(Number.isFinite) && min < max && min <= rest && rest <= max)

  const count = view.getUint32(cursor + 8)
  requireModel(count > 0 && count <= 256)
  cursor += 12
  let pixels = 0
  for (let i = 0; i < count; i++) {
    requireModel(cursor + 5 <= data.length)
    const length = view.getUint32(cursor)
    const kind = data[cursor + 4]
    cursor += 5
    requireModel(cursor + length <= data.length)
    if (!length) continue
    let width, height
    if (kind === 0) {
      requireModel(length >= 33 && view.getUint32(cursor) === 0x89504e47 &&
        view.getUint32(cursor + 4) === 0x0d0a1a0a && text(cursor + 12, cursor + 16) === 'IHDR')
      width = view.getUint32(cursor + 16)
      height = view.getUint32(cursor + 20)
    } else {
      requireModel(kind === 1 && length >= 18 && data[cursor + 1] === 0 &&
        [2, 10].includes(view.getUint8(cursor + 2)) && [24, 32].includes(view.getUint8(cursor + 16)))
      width = view.getUint16(cursor + 12, true)
      height = view.getUint16(cursor + 14, true)
    }
    pixels += width * height
    requireModel(width && height && Math.max(width, height) <= 8192 && pixels <= 32 * 1024 * 1024)
    cursor += length
  }
  requireModel(pixels > 0)
  return { uuid: p.uuid, name: 'ParamMouthOpenY', min, max, rest }
}
