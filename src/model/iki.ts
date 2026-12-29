import type { Axis } from '../contract.js'
import { parseIkiModel } from './iki-format.js'

// /contract.js stays private to the control page. verify-iki checks the shared byte limit.
export const ikiMaxBytes = 32 * 1024 * 1024
const pngPrefix = 'data:image/png;base64,'
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0)
  return i
})

function checkImage(ok: unknown): asserts ok {
  if (!ok) throw Error('Iki v1 の埋め込み PNG 画像を確認してください。')
}

// Check sizes before the browser decodes any atlas. Decoders can silently ignore bad CRCs.
function pngSize(source: string) {
  checkImage(source.startsWith(pngPrefix))
  const raw = atob(source.slice(pngPrefix.length))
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

export function readIki(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > ikiMaxBytes) throw Error('モデルの上限は 32 MiB です。')
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (input?.version !== 1) throw Error('Iki v1 を選択してください。')
  if (input.parameters?.length > 4096 || input.parts?.length > 4096 ||
      input.deformers?.length > 4096 || input.textures?.length > 256) {
    throw Error('Iki のリグ、パーツまたは画像の数が上限を超えています。')
  }
  const model = parseIkiModel(input)
  checkImage(model.textures?.length && model.parts.some(part => part.texture))
  let pixels = 0, largestTexture = 0
  for (const texture of model.textures) {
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
  const name = 'ParamMouthOpenY'
  const mouth: Axis | undefined = axes.find(a => a.name === name)
  const bound = model.parts.concat(model.deformers ?? []).some(node => {
    const bindings = [node.warp2d, ...(node.bindings ?? []), ...(node.warps ?? []), ...(node.warps2d ?? [])]
    return bindings.some(b => b && (b.parameter === name || b.parameterY === name))
  })
  if (!mouth || !bound) throw Error('口の動きに割り当てた ParamMouthOpenY が必要です。')
  return { model, axes, mouth, largestTexture }
}
