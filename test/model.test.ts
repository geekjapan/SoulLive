import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { maxBytes, type Format } from '../src/contract.js'
import { ikiMaxBytes } from '../src/model/iki.js'
import { inspectModel } from '../src/model/inspect.js'
import { start } from '../src/server.js'

function chunk(type: string, data: Buffer) {
  const out = Buffer.alloc(data.length + 12)
  out.writeUInt32BE(data.length)
  out.write(type, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, -4)), data.length + 8)
  return out
}
/** An 8 bit RGBA picture. pixels is what the image data inflates to, filter bytes included. */
function png(width: number, height: number, pixels = deflateSync(Buffer.alloc((width * 4 + 1) * height)), interlace = 0) {
  const size = Buffer.alloc(13)
  size.writeUInt32BE(width)
  size.writeUInt32BE(height, 4)
  size.set([8, 6, 0, 0, interlace], 8)
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', size), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))])
}
function iki(image: Buffer = png(2, 2), changes: object = {}) {
  return Buffer.from(JSON.stringify({
    version: 1, name: 'test', canvas: { width: 100, height: 100 },
    parameters: [
      { id: 'ParamAngleX', min: -30, max: 30, default: 0 },
      { id: 'ParamMouthOpenY', min: 0, max: 1, default: 0 }
    ],
    textures: [{ source: 'data:image/png;base64,' + image.toString('base64') }],
    parts: [{
      id: 'mouth', color: [1, 1, 1, 1], width: 10, height: 10, transform: { x: 0, y: 0 }, order: 0,
      texture: { index: 0, uv: { x: 0, y: 0, width: 1, height: 1 } },
      bindings: [{ parameter: 'ParamMouthOpenY', channel: 'scaleY', from: 0, to: 1 }]
    }],
    ...changes
  }))
}

test('Iki v1 の口・顔を読み、未割当部位を省き、復号できない画像と口のないモデルを確定前に断る', async () => {
  assert.equal(ikiMaxBytes, maxBytes)
  // Unbound ParamAngleX must be omitted from rig per docs/contract.md.
  const unboundRig = await inspectModel(iki(), 'iki')
  assert.deepEqual(unboundRig, {
    mouth: { uuid: 2, name: 'ParamMouthOpenY', min: 0, max: 1, rest: 0 }
  })
  // Bound ParamAngleX (via part binding) is included in rig.
  const basePart = JSON.parse(iki().toString()).parts[0]
  const boundIki = iki(undefined, {
    parts: [{
      ...basePart,
      bindings: [
        ...basePart.bindings,
        { parameter: 'ParamAngleX', channel: 'translateX', from: -10, to: 10 }
      ]
    }]
  })
  const { mouth, yaw, ...others } = await inspectModel(boundIki, 'iki')
  assert.deepEqual([mouth, yaw, others], [
    { uuid: 2, name: 'ParamMouthOpenY', min: 0, max: 1, rest: 0 }, { uuid: 1, name: 'ParamAngleX', min: -30, max: 30, rest: 0 }, {}
  ])
  // How much of a part another one covers is a binding too: here the eye closes behind the mouth's mesh.
  const covered = iki(undefined, {
    parameters: [...JSON.parse(iki().toString()).parameters, { id: 'ParamEyeLOpen', min: 0, max: 1, default: 1 }],
    parts: [
      { ...basePart, mesh: { vertices: [0, 0, 10, 0, 0, 10], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] } },
      {
        id: 'eye', color: [1, 1, 1, 1], width: 10, height: 10, transform: { x: 0, y: 0 }, order: 1,
        occlusion: { by: ['mouth'], parameter: 'ParamEyeLOpen', stops: [{ value: 0, amount: 1 }, { value: 1, amount: 0 }] }
      }
    ]
  })
  assert.deepEqual((await inspectModel(covered, 'iki')).leftEye, { uuid: 3, name: 'ParamEyeLOpen', min: 0, max: 1, rest: 1 })
  await inspectModel(iki(png(3, 3, deflateSync(Buffer.alloc(50)), 1)), 'iki')
  const badCrc = png(2, 2)
  badCrc[45]! ^= 1
  // Bit depth 0 with a right IHDR checksum, so only the pixel check sees it.
  const zeroDepthHeader = Buffer.alloc(13)
  zeroDepthHeader.writeUInt32BE(2)
  zeroDepthHeader.writeUInt32BE(2, 4)
  zeroDepthHeader.set([0, 6, 0, 0, 0], 8)
  const badDepthPng = Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', zeroDepthHeader),
    chunk('IDAT', deflateSync(Buffer.alloc(2))),
    chunk('IEND', Buffer.alloc(0))
  ])
  const refused = {
    crc: iki(badCrc),
    // The checksums of the next three files are right. Only their pixels are not.
    garbage: iki(png(2, 2, Buffer.from('not a zlib stream'))),
    short: iki(png(2, 2, deflateSync(Buffer.alloc(17)))),
    long: iki(png(2, 2, deflateSync(Buffer.alloc(1 << 20)))),
    depthZero: iki(badDepthPng),
    badBase64: iki(undefined, { textures: [{ source: 'data:image/png;base64,!!!invalid!!!' }] }),
    dimensions: iki(png(8193, 1)),
    unbound: iki(undefined, { parts: [{ ...JSON.parse(iki().toString()).parts[0], bindings: [] }] }),
    version: iki(undefined, { version: 2 }),
    external: iki(undefined, { textures: [{ source: '/outside.png' }] }),
    truncated: iki().subarray(0, -10),
    soul2d: Buffer.from('TRNSRTS\0')
  }
  for (const [kind, bytes] of Object.entries(refused)) await assert.rejects(inspectModel(bytes, 'iki'), Error, kind)
})

test('読めないファイルには、原因に合った日本語の対処を示す', async () => {
  const model = JSON.parse(iki().toString())
  const without = (key: string) => iki(undefined, { [key]: undefined })
  const soul2d = (json: string) => {
    const bytes = Buffer.concat([Buffer.from('TRNSRTS\0'), Buffer.alloc(4), Buffer.from(json), Buffer.from('TEX_SECT'), Buffer.alloc(4)])
    bytes.writeUInt32BE(json.length, 8)
    return bytes
  }
  const cases: [string, Buffer, Format, RegExp][] = [
    ['空の Iki', Buffer.alloc(0), 'iki', /空です/],
    ['空の INX', Buffer.alloc(0), 'inx', /空です/],
    ['空の INP', Buffer.alloc(0), 'inp', /空です/],
    ['途中で切れた Iki', iki().subarray(0, -10), 'iki', /JSON.*壊れています/],
    ['UTF-8 でない Iki', Buffer.from([0xff, 0xfe, 0x7b]), 'iki', /JSON.*壊れています/],
    ['壊れた INX', soul2d('{"nodes": {'), 'inx', /JSON.*壊れています/],
    ['壊れた INP', soul2d('{"nodes": {'), 'inp', /JSON.*壊れています/],
    ['口の宣言がない Iki', iki(undefined, { parameters: model.parameters.slice(0, 1) }), 'iki', /ParamMouthOpenY/],
    ['パラメータの宣言がない Iki', without('parameters'), 'iki', /ParamMouthOpenY/],
    ['画像の宣言がない Iki', without('textures'), 'iki', /画像が(ありません|入っていません)/],
    ['画像が空の Iki', iki(undefined, { textures: [] }), 'iki', /画像が(ありません|入っていません)/],
    ['外部画像の Iki', iki(undefined, { textures: [{ source: 'https://example.com/a.png' }] }), 'iki', /外部.*埋め込/],
    ['相対パスの Iki', iki(undefined, { textures: [{ source: '/outside.png' }] }), 'iki', /外部.*埋め込/],
    ['JPEG の Iki', iki(undefined, { textures: [{ source: 'data:image/jpeg;base64,/9j/' }] }), 'iki', /PNG/],
    ['base64 が壊れた Iki', iki(undefined, { textures: [{ source: 'data:image/png;base64,!!!invalid!!!' }] }), 'iki', /PNG/],
    ['別の誤りがある Iki', iki(undefined, { parts: [{ ...model.parts[0], width: 'wide' }] }), 'iki', /定義が正しくありません/],
    ['配列だけの Iki', Buffer.from('[]'), 'iki', /Iki v1/],
    ['大きすぎる Iki', Buffer.alloc(maxBytes + 1, ' '), 'iki', /32 MiB/]
  ]
  for (const [name, bytes, format, expected] of cases) {
    const error = await inspectModel(bytes, format).then(() => assert.fail(name), (error: Error) => error)
    assert.match(error.message, expected, name)
    // The path inside the file may follow in brackets. The rest is Japanese.
    assert.doesNotMatch(error.message.replace(/（[^）]*）/g, ''), /[a-z]{3,} [a-z]{2,}/i, name)
  }
})

test('Iki を認証済みの操作側から確定し、描画に使う部品だけを両方の画面へ渡す', async t => {
  const live = await start(0, 0)
  t.after(live.close)
  const { origin, hash } = new URL(live.control)
  const post = (path: string, body: BodyInit) =>
    fetch(origin + path, { method: 'POST', headers: { Origin: origin, 'X-Control-Key': hash.slice(1) }, body })
  const bytes = iki()
  assert.equal((await post('/model/iki', iki(png(2, 2, Buffer.from('broken'))) as BodyInit)).status, 400)
  const uploaded = await post('/model/iki', bytes as BodyInit)
  assert.equal(uploaded.status, 202)
  assert.equal(live.snapshot().actor, null)
  assert.equal((await post('/model/commit', JSON.stringify(await uploaded.json()))).status, 204)
  const { model } = live.snapshot().actor!
  assert.equal(model.format, 'iki')
  assert.deepEqual(Buffer.from(await (await fetch(live.output + 'model/' + model.id)).arrayBuffer()), bytes)
  for (const base of [origin + '/', live.output]) {
    for (const name of ['iki-player.js', 'iki.js', 'iki-engine.js', 'iki-format.js']) {
      const response = await fetch(base + 'model/' + name)
      assert.deepEqual([response.status, response.headers.get('content-type')], [200, 'text/javascript'], name)
      const code = await response.text()
      // The pages have no import map, and their policy blocks data: requests.
      assert.doesNotMatch(code, /from "@ikijs|fetch\(source\)/)
      if (/engine|format/.test(name)) assert.match(code, /^\/\*\nMIT License[\s\S]*Copyright \(c\) 2026 Zeikar/)
    }
    assert.equal((await fetch(base + 'model/iki-format.d.ts')).status, 404)
  }
})
