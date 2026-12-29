// A header-only sample exercises the admission limits, never rendering.
export function header(max = 2, width = 16) {
  const json = JSON.stringify({
    nodes: {}, param: [{
      name: 'ParamMouthOpenY', uuid: 5, min: [-1], max: [max], defaults: [0.25], bindings: [{}]
    }]
  })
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
