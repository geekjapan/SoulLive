import { maxBytes, parts, type Axis, type Format, type Rig } from '../contract.js'

const names = {
  mouth: 'ParamMouthOpenY', leftEye: 'ParamEyeLOpen', rightEye: 'ParamEyeROpen',
  yaw: 'ParamAngleX', pitch: 'ParamAngleY', roll: 'ParamAngleZ'
} as const
export class UnsupportedFormat extends Error {}

function rigOf(mouth: Axis, axisOf: (name: string) => Axis | undefined): Rig {
  const rig: Rig = { mouth }
  for (const part of parts) {
    const axis = part === 'mouth' ? mouth : axisOf(names[part])
    if (axis) rig[part] = axis
  }
  return rig
}

export async function inspectModel(bytes: Uint8Array, format: Format): Promise<Rig> {
  if (format !== 'iki') return inspect(bytes)
  // The Iki reader is a separate module. Resolve it at run time so its absence stays an explicit failure.
  const path: string = './iki.js'
  let reader: { readIki(bytes: Uint8Array): { mouth: Axis, axes: readonly Axis[] } }
  try {
    reader = await import(path)
  } catch (cause) {
    throw new UnsupportedFormat('Iki を読み込む部品が組み込まれていません。INP または INX を選択してください。', { cause })
  }
  const { mouth, axes } = reader.readIki(bytes)
  return rigOf(mouth, name => axes.find(axis => axis.name === name))
}

function requireModel(valid: unknown): asserts valid {
  if (!valid) throw Error('Soul2D の画像埋め込み INX / INP を確認してください。')
}

export function inspect(data: Uint8Array): Rig {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const text = (start: number, end: number) => new TextDecoder().decode(data.subarray(start, end))
  requireModel(data.length >= 24 && data.length <= maxBytes && text(0, 8) === 'TRNSRTS\0')
  let cursor = 12 + view.getUint32(8)
  requireModel(cursor + 12 <= data.length && text(cursor, cursor + 8) === 'TEX_SECT')
  const doc = JSON.parse(text(12, cursor))
  requireModel(doc?.nodes && Array.isArray(doc.param) && doc.param.length <= 4096)
  function axisOf(name: string): Axis | undefined {
    const found = doc.param.filter((p: { name: string }) => p?.name === name)
    const p = found[0]
    if (found.length !== 1 || p.is_vec2 || !p.bindings?.length) return
    const min = p.min?.[0], max = p.max?.[0], rest = p.defaults?.[0]
    if (!Number.isInteger(p.uuid) || p.uuid <= 0 || p.uuid >= 0xffffffff ||
        ![min, max, rest].every(Number.isFinite) || min >= max || rest < min || rest > max) return
    return { uuid: p.uuid, name, min, max, rest }
  }
  const mouth = axisOf(names.mouth)
  if (!mouth) throw Error('口の動きに割り当てた 1 軸の ParamMouthOpenY と、その範囲・初期値を確認してください。')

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
  return rigOf(mouth, axisOf)
}
