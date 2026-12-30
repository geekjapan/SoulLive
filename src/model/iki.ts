import type { Axis } from '../contract.js'
import { parseIkiModel } from './iki-format.js'

// An output reads this file but not /contract.js. verify-iki checks that the limits are the same.
export const ikiMaxBytes = 32 * 1024 * 1024
const pngPrefix = 'data:image/png;base64,'
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0)
  return i
})

function checkImage(ok: unknown): asserts ok {
  if (!ok) throw Error('Iki v1 の埋め込み PNG 画像を確認してください。')
}

function decodeBase64(value: string) {
  try {
    return atob(value)
  } catch {
    checkImage(false)
  }
}

// Check sizes before the browser decodes any atlas. Decoders can silently ignore bad CRCs.
function pngSize(source: string) {
  checkImage(source.startsWith(pngPrefix))
  const raw = decodeBase64(source.slice(pngPrefix.length))
  checkImage(raw.startsWith('\x89PNG\r\n\x1a\n') && raw.length >= 45)
  const word = (at: number) => ((raw.charCodeAt(at) << 24) | (raw.charCodeAt(at + 1) << 16) |
    (raw.charCodeAt(at + 2) << 8) | raw.charCodeAt(at + 3)) >>> 0
  const width = word(16), height = word(20)
  checkImage(width && height && Math.max(width, height) <= 8192)
  let data = false
  for (let p = 8; p + 12 <= raw.length;) {
    const size = word(p)
    const end = p + 8 + size
    checkImage(end + 4 <= raw.length)
    const type = raw.slice(p + 4, p + 8)
    if (p === 8) checkImage(type === 'IHDR' && size === 13)
    else checkImage(type !== 'IHDR' && type !== 'acTL')
    let crc = 0xffffffff
    for (let i = p + 4; i < end; i++) {
      crc = crcTable[(crc ^ raw.charCodeAt(i)) & 255]! ^ (crc >>> 8)
    }
    checkImage((~crc >>> 0) === word(end))
    p = end + 4
    if (type === 'IDAT' && size > 0) data = true
    if (type === 'IEND') {
      checkImage(data && size === 0 && p === raw.length)
      return { width, height }
    }
  }
  throw Error('PNG 画像が途中で切れています。')
}

/**
 * Inflates every image that readIki accepted. A checksum does not prove that the pixels can be read, and Firefox shows
 * a picture that it cannot decode as an empty one instead of refusing it.
 */
export async function checkPixels(textures: readonly { source: string }[]) {
  for (const { source } of textures) {
    const raw = Uint8Array.from(atob(source.slice(pngPrefix.length)), c => c.charCodeAt(0))
    const view = new DataView(raw.buffer)
    const parts: Uint8Array<ArrayBuffer>[] = []
    for (let p = 8; p < raw.length; p += view.getUint32(p) + 12) {
      if (view.getUint32(p + 4) === 0x49444154) parts.push(raw.subarray(p + 8, p + 8 + view.getUint32(p)))
    }
    const depth = raw[24]!, colorType = raw[25]!, channels = [1, 0, 3, 1, 2, 0, 4][colorType], interlaced = raw[28] !== 0
    const validDepths: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
    checkImage(channels && validDepths[colorType]?.includes(depth))
    // Every row starts with one filter byte. Interlacing splits the picture into up to twice as many rows.
    const expected = (Math.ceil(view.getUint32(16) * depth * channels / 8) + 1) * view.getUint32(20)
    let length = 0
    try {
      const reader = new Blob(parts).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        length += next.value.length
        if (length > expected * 2) await reader.cancel()
      }
    } catch {
      length = 0
    }
    checkImage(interlaced ? length > 0 && length <= expected * 2 : length === expected)
  }
}

function parse(bytes: Uint8Array) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw Error('Iki の内容（JSON）が壊れています。Iki で保存し直したファイルを選んでください。')
  }
}
/** What the format refuses is told by its place in the file, because its own words are English. */
function parseModel(input: any) {
  try {
    return parseIkiModel(input)
  } catch (error) {
    console.error('Iki の定義を読めません。', error)
    const place = String((error as Error).message).match(/^[A-Za-z]\w*(?:[.[\]\w]*[\w\]])?/)?.[0]
    throw Error(`Iki の定義が正しくありません${place ? `（${place}）` : ''}。Iki で開けることを確かめ、保存し直してください。`)
  }
}

const noMouth = '口の動きに割り当てた ParamMouthOpenY が必要です。'
export function readIki(bytes: Uint8Array) {
  if (!bytes.length) throw Error('ファイルが空です。Iki で保存し直したファイルを選んでください。')
  if (bytes.length > ikiMaxBytes) throw Error('モデルの上限は 32 MiB です。')
  const input = parse(bytes)
  if (input?.version !== 1) throw Error('Iki v1 を選択してください。')
  if (input.parameters?.length > 4096 || input.parts?.length > 4096 ||
      input.deformers?.length > 4096 || input.textures?.length > 256) {
    throw Error('Iki のリグ、パーツまたは画像の数が上限を超えています。')
  }
  // Other parts of the file refer to these, and the format would complain about those places instead.
  const listed = (list: unknown) => Array.isArray(list) ? list : []
  if (!listed(input.parameters).some(p => p?.id === 'ParamMouthOpenY')) throw Error(noMouth)
  const sources = listed(input.textures).map(texture => texture?.source)
  if (!sources.length) throw Error('画像が入っていません。画像を埋め込んで保存した Iki を選んでください。')
  if (sources.some(source => typeof source === 'string' && !source.startsWith('data:'))) {
    throw Error('外部の画像を参照する Iki は開けません。画像を PNG で埋め込んで保存し直してください。')
  }
  const model = parseModel(input)
  if (!model.parts.some(part => part.texture)) throw Error('画像を割り当てたパーツがありません。Iki で画像の割当を確認してください。')
  let pixels = 0, largestTexture = 0
  for (const texture of model.textures ?? []) {
    const { width, height } = pngSize(texture.source)
    largestTexture = Math.max(largestTexture, width, height)
    pixels += width * height
    checkImage(pixels <= 32 * 1024 * 1024)
  }
  // Iki identifies parameters by id. The one-based slot is local to this exact model hash.
  const axes = model.parameters.map((p, i) => {
    if (!(p.min < p.max && p.min <= p.default && p.default <= p.max)) {
      throw Error('Iki のパラメータ範囲または初期値が不正です。')
    }
    return { uuid: i + 1, name: p.id, min: p.min, max: p.max, rest: p.default }
  })
  // Only what changes the picture counts: transforms, mesh shapes, and how much of a part others cover.
  const nodes = model.parts.concat(model.deformers ?? [])
  const isBound = (paramName: string) => nodes.some(node => {
    const bindings = [node.warp2d, node.occlusion, ...(node.bindings ?? []), ...(node.warps ?? []), ...(node.warps2d ?? [])]
    return bindings.some(b => b && (b.parameter === paramName || b.parameterY === paramName))
  })
  const boundAxes = axes.filter(a => isBound(a.name))
  const mouth: Axis | undefined = boundAxes.find(a => a.name === 'ParamMouthOpenY')
  if (!mouth) throw Error(noMouth)
  return { model, axes, boundAxes, mouth, largestTexture }
}
