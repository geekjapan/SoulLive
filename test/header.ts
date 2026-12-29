const axis = (name: string, uuid: number, min: number, max: number, rest: number, extra = {}) =>
  ({ name, uuid, min: [min, 0], max: [max, 1], defaults: [rest, 0], bindings: [{}], ...extra })
export const eye = axis('ParamEyeLOpen', 6, 0, 1, 1)
export const yaw = axis('ParamAngleX', 7, -30, 30, 0)

// A header-only sample exercises the admission limits, never rendering.
export function header(max = 2, width = 16, others: object[] = []) {
  const json = JSON.stringify({ nodes: {}, param: [axis('ParamMouthOpenY', 5, -1, max, 0.25), ...others] })
  const data = Buffer.alloc(12 + json.length + 17 + 18)
  data.write('TRNSRTS')
  data.writeUInt32BE(json.length, 8)
  data.write(json, 12)
  const textures = 12 + json.length
  data.write('TEX_SECT', textures)
  data.writeUInt32BE(1, textures + 8)
  data.writeUInt32BE(18, textures + 12)
  data[textures + 16] = 1
  data[textures + 19] = 2
  data.writeUInt16LE(width, textures + 29)
  data.writeUInt16LE(16, textures + 31)
  data[textures + 33] = 32
  return data
}
