import createModule from '../runtime/nicxlive.js'
import {
  createNicxWasmCodec, createNicxWasmBindings, initWebGLBackend, renderCommands
} from '../runtime/webgl_backend.js'

// nicxlive stores each coordinate in its own atlas row.
function extent({ commands, snapshot }) {
  const xy = snapshot.vertices.data
  const delta = snapshot.deform.data
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const command of commands) {
    const part = command.partPacket
    if (!part?.renderable || part.isMask) continue
    const m = part.modelMatrix
    for (let i = 0; i < part.vertexCount; i++) {
      const j = i + part.vertexOffset, k = i + part.deformOffset
      const u = xy[j] + delta[k] - part.origin[0]
      const v = xy[j + part.vertexAtlasStride] + delta[k + part.deformAtlasStride] - part.origin[1]
      const x = m[3] + u * m[0] + v * m[1]
      const y = m[7] + u * m[4] + v * m[5]
      x0 = Math.min(x0, x)
      x1 = Math.max(x1, x)
      y0 = Math.min(y0, y)
      y1 = Math.max(y1, y)
    }
  }
  if (![x0, x1, y0, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) {
    throw Error('表示できるメッシュがありません。')
  }
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, width: x1 - x0, height: y1 - y0 }
}

export async function openPlayer(bytes, format, axis) {
  const wasm = await createModule({ noInitialRun: true, locateFile: () => '/runtime/nicxlive.wasm' })
  const codec = createNicxWasmCodec(wasm)
  const api = createNicxWasmBindings(codec)
  const size = codec.layout
  const alloc = codec.getMalloc()
  const word = p => wasm.HEAPU32[p >>> 2]
  function check(status) {
    if (status !== size.Ok) throw Error('nicxlive でモデルを再生できません。')
  }

  const canvas = document.createElement('canvas')
  // Keep the last manual pose visible between commands without an animation loop.
  if (!canvas.getContext('webgl2', {
    alpha: true, premultipliedAlpha: false, stencil: true, depth: false, preserveDrawingBuffer: true
  })) throw Error('WebGL 2 が必要です。ブラウザの描画設定を確認してください。')
  const target = initWebGLBackend(canvas)
  const { callbacks, gl } = target
  console.info('SoulLive', gl.getParameter(gl.VERSION), 'alpha', gl.getContextAttributes().alpha)
  let renderer, puppet
  function dispose() {
    try {
      if (puppet) api.fnUnloadPuppet(renderer, puppet)
      if (renderer) api.fnDestroyRenderer(renderer)
      api.fnRtTerm()
    } finally {
      target.backend.dispose()
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }

  try {
    api.fnRtInit()
    const layout = alloc(size.SizeWasmLayout)
    check(api.fnGetWasmLayout(layout))
    codec.applyWasmLayout(layout)
    const hooks = alloc(size.UnityResourceCallbacks)
    const upload = (texture, ptr, len, w, h, channels) => {
      const pixels = wasm.HEAPU8.subarray(ptr, ptr + len)
      if (channels !== 3 && channels !== 4) throw Error('RGB または RGBA 画像が必要です。')
      callbacks.updateTexture(texture, pixels, len, w, h, channels)
    }
    wasm.HEAPU32.set([
      0,
      wasm.addFunction(callbacks.createTexture, 'iiiiiiiii'),
      wasm.addFunction(upload, 'viiiiiii'),
      wasm.addFunction(callbacks.releaseTexture, 'vii')
    ], hooks >>> 2)
    const out = alloc(size.OutPtr)
    const config = alloc(size.UnityRendererConfig)
    wasm.HEAP32.set([canvas.width, canvas.height], config >>> 2)
    check(api.fnCreateRenderer(config, hooks, out))
    renderer = word(out)
    const file = 'actor.' + format
    wasm.FS_createDataFile('/', file, bytes, true, false)
    check(api.fnLoadPuppet(renderer, codec.writeCString('/' + file), out))
    puppet = word(out)
    wasm.FS_unlink('/' + file)

    check(api.fnGetParameters(puppet, 0, 0, out))
    const count = word(out)
    if (!count || count > 4096) throw Error('リグ数が範囲外です。')
    const list = alloc(count * size.SizeNjgParameterInfo)
    check(api.fnGetParameters(puppet, list, count, out))
    const parameters = Array.from({ length: count }, (_, i) => list + i * size.SizeNjgParameterInfo)
    const address = parameters.find(ptr => codec.decodeParameterInfo(ptr).uuid === axis.uuid)
    if (address === undefined) throw Error('リグが見つかりません。')
    const param = codec.decodeParameterInfo(address)
    if (param.name !== axis.name || param.isVec2 || param.min[0] !== Math.fround(axis.min) ||
        param.max[0] !== Math.fround(axis.max) || param.defaults[0] !== Math.fround(axis.rest)) {
      throw Error('リグの定義が一致しません。')
    }

    const update = alloc(size.SizePuppetParameterUpdate)
    const frame = alloc(size.FrameConfig)
    const queue = alloc(size.CommandQueueView)
    const buffers = alloc(size.SharedBufferSnapshot)
    function capture() {
      wasm.HEAP32.set([canvas.width, canvas.height], frame >>> 2)
      check(api.fnBeginFrame(renderer, frame))
      check(api.fnTickPuppet(puppet, 0))
      check(api.fnEmitCommands(renderer, queue))
      check(api.fnGetSharedBuffers(renderer, buffers))
      const commands = codec.decodeCommands(word(queue), word(queue + 4))
      return { commands, snapshot: codec.decodeSnapshot(buffers) }
    }
    const bounds = extent(capture())
    function draw(value, width, height) {
      if (gl.isContextLost()) throw Error('描画が中断しました。再読み込みしてください。')
      if (width !== canvas.width || height !== canvas.height || !canvas.dataset.mouth) {
        target.drawableW = canvas.width = width
        target.drawableH = canvas.height = height
        const scale = 0.94 * Math.min(width / bounds.width, height / bounds.height)
        check(api.fnSetPuppetScale(puppet, scale, scale))
        check(api.fnSetPuppetTranslation(puppet, -bounds.x * scale, -bounds.y * scale))
      }
      wasm.HEAPU32[update >>> 2] = axis.uuid
      wasm.HEAPF32.set([value, param.defaults[1]], (update >>> 2) + 1)
      check(api.fnUpdateParameters(puppet, update, 1))
      const { commands, snapshot } = capture()
      renderCommands(target, snapshot, { commands })
      check(api.fnGetParameters(puppet, list, count, out))
      const actual = codec.decodeParameterInfo(address)
      canvas.dataset.mouth = String(actual.value[0])
      canvas.dataset.internal = String(actual.latestInternal[0])
      canvas.dataset.rig = String(actual.uuid)
    }
    return { canvas, draw, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
