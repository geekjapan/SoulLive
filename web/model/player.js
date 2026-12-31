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

// nicxlive reports an image it cannot decode only as a texture without a size.
function countEmptySlots(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let cursor = 12 + view.getUint32(8)
  let empty = 0
  const count = view.getUint32(cursor + 8)
  cursor += 12
  for (let i = 0; i < count; i++) {
    const length = view.getUint32(cursor)
    if (!length) empty++
    cursor += 5 + length
  }
  return empty
}

function showsSomething(canvas) {
  const gl = canvas.getContext('webgl2')
  const pixels = new Uint8Array(canvas.width * canvas.height * 4)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  return pixels.some((value, i) => i % 4 === 3 && value > 0)
}

/**
 * Returns a player only after its engine agreed with the inspected rig and drew a first picture at rest. An error that
 * comes from a lost context, and not from the model, carries lost.
 */
export async function openPlayer(bytes, format, rig) {
  const player = format === 'iki'
    ? await (await import('./iki-player.js')).openIki(bytes, rig.mouth)
    : await openNicx(bytes, format, rig.mouth)
  try {
    const loaded = player.axes()
    for (const axis of Object.values(rig)) {
      const same = loaded.some(a => a.uuid === axis.uuid && a.component === 0 && a.name === axis.name &&
        ['min', 'max', 'rest'].every(key => Math.fround(a[key]) === Math.fround(axis[key])))
      if (!same) throw Error('リグの定義が一致しません。')
    }
    player.drawPose([], 320, 320)
    if (!showsSomething(player.canvas)) throw Error('初期の姿勢で何も表示されません。画像の割当を確認してください。')
    return player
  } catch (error) {
    noteLoss(error, player.canvas)
    try {
      player.dispose()
    } catch (failure) {
      console.error('モデルを解放できません。', failure)
    }
    throw error
  }
}

/**
 * The backend asks what is attached to its framebuffers some hundred times for one picture, and the browser waits for the
 * GPU at each question. The answers are kept until anything could change them.
 */
function rememberAttachments(gl) {
  let known = new WeakMap()
  const ask = gl.getFramebufferAttachmentParameter.bind(gl)
  // What is attached changes only below. Sizes and encodings also change with the image, so those are always asked.
  const kept = [gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME]
  gl.getFramebufferAttachmentParameter = (target, attachment, name) => {
    const framebuffer = gl.getParameter(target === gl.READ_FRAMEBUFFER ? gl.READ_FRAMEBUFFER_BINDING : gl.DRAW_FRAMEBUFFER_BINDING)
    if (!framebuffer || !kept.includes(name)) return ask(target, attachment, name)
    const answers = known.get(framebuffer) ?? new Map()
    known.set(framebuffer, answers)
    const key = attachment + ':' + name
    if (answers.has(key)) return answers.get(key)
    const answer = ask(target, attachment, name)
    // Nothing comes back after an error or a lost context, and that may pass.
    if (answer !== null) answers.set(key, answer)
    return answer
  }
  for (const name of ['framebufferTexture2D', 'framebufferTextureLayer', 'framebufferRenderbuffer', 'deleteTexture', 'deleteRenderbuffer']) {
    const change = gl[name].bind(gl)
    gl[name] = (...args) => {
      known = new WeakMap()
      change(...args)
    }
  }
}

/** Disposing loses the context as well, so this comes first. */
function noteLoss(error, canvas) {
  if (canvas.getContext('webgl2').isContextLost()) error.lost = true
}

async function openNicx(bytes, format, axis) {
  const wasm = await createModule({ noInitialRun: true, locateFile: () => '/runtime/nicxlive.wasm' })
  const codec = createNicxWasmCodec(wasm)
  const api = createNicxWasmBindings(codec)
  const size = codec.layout
  const alloc = codec.getMalloc()
  const word = p => wasm.HEAPU32[p >>> 2]
  function check(status) {
    if (fault) settle()
    if (status !== size.Ok) throw Error('nicxlive でモデルを再生できません。')
  }

  const canvas = document.createElement('canvas')
  // Keep the last manual pose visible between commands without an animation loop.
  if (!canvas.getContext('webgl2', {
    // nicxlive textures and blending are premultiplied. The browser must not apply alpha again.
    alpha: true, premultipliedAlpha: true, stencil: true, depth: false, preserveDrawingBuffer: true
  })) throw Error('WebGL 2 が必要です。ブラウザの描画設定を確認してください。')
  function begin() {
    const target = initWebGLBackend(canvas)
    const { gl } = target
    rememberAttachments(gl)
    console.info('SoulLive', gl.getParameter(gl.VERSION), 'alpha', gl.getContextAttributes().alpha)
    return { target, maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE), maxSize: gl.getParameter(gl.MAX_VIEWPORT_DIMS).slice() }
  }
  let begun
  try {
    begun = begin()
  } catch (error) {
    noteLoss(error, canvas)
    throw error
  }
  const { target, maxTexture, maxSize: [maxWidth, maxHeight] } = begun
  const { callbacks, gl } = target
  // The first failure is kept here. Throwing inside a callback would unwind through WASM, and the backend
  // both skips short uploads and clears the GL error flag while it starts a scene.
  let fault
  const readError = gl.getError.bind(gl)
  gl.getError = () => {
    const code = readError()
    if (code !== gl.NO_ERROR) fault ??= 'WebGL の描画に失敗しました（0x' + code.toString(16) + '）。'
    return code
  }
  function settle() {
    gl.getError()
    if (gl.isContextLost()) fault = '描画が中断しました。再読み込みしてください。'
    const message = fault
    fault = undefined
    if (message) throw Error(message)
  }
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
    const tooLarge = (w, h) => {
      if (Math.max(w, h) <= maxTexture) return false
      fault ??= `モデルの画像 ${w}×${h} が GPU の上限 ${maxTexture} を超えています。`
      return true
    }
    let unread = -countEmptySlots(bytes)
    const create = (w, h, ...rest) => {
      const renderTarget = rest[3]
      if (!renderTarget && !(w && h)) unread++
      // Keep a valid handle for the engine. The recorded fault rejects the model right after this call.
      const handle = tooLarge(w, h) ? callbacks.createTexture(1, 1, ...rest) : callbacks.createTexture(w, h, ...rest)
      gl.getError()
      return handle
    }
    const upload = (texture, ptr, len, w, h, channels) => {
      if (tooLarge(w, h)) return
      if ((channels !== 3 && channels !== 4) || !ptr || w <= 0 || h <= 0 || len < w * h * channels) {
        fault ??= 'モデルの画像データが不足しているか、RGB・RGBA ではありません。'
        return
      }
      callbacks.updateTexture(texture, wasm.HEAPU8.subarray(ptr, ptr + len), len, w, h, channels)
      gl.getError()
    }
    wasm.HEAPU32.set([
      0,
      wasm.addFunction(create, 'iiiiiiiii'),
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
    if (unread > 0) throw Error('モデルの画像を読み取れません。ファイルが壊れていないか確認してください。')
    wasm.FS_unlink('/' + file)

    check(api.fnGetParameters(puppet, 0, 0, out))
    const count = word(out)
    if (!count || count > 4096) throw Error('リグ数が範囲外です。')
    const list = alloc(count * size.SizeNjgParameterInfo)
    check(api.fnGetParameters(puppet, list, count, out))
    const parameters = Array.from({ length: count }, (_, i) => list + i * size.SizeNjgParameterInfo)
    function axes() {
      return parameters.flatMap(ptr => {
        const p = codec.decodeParameterInfo(ptr)
        return (p.isVec2 ? [0, 1] : [0]).map(i => ({
          uuid: p.uuid, name: p.name, component: i, min: p.min[i], max: p.max[i], rest: p.defaults[i],
          value: p.value[i], internal: p.latestInternal[i]
        }))
      })
    }
    const address = parameters.find(ptr => codec.decodeParameterInfo(ptr).uuid === axis.uuid)
    if (address === undefined) throw Error('リグが見つかりません。')
    const definitions = parameters.map(ptr => codec.decodeParameterInfo(ptr))

    const update = alloc(count * size.SizePuppetParameterUpdate)
    const frame = alloc(size.FrameConfig)
    const queue = alloc(size.CommandQueueView)
    const buffers = alloc(size.SharedBufferSnapshot)
    function capture(seconds) {
      wasm.HEAP32.set([canvas.width, canvas.height], frame >>> 2)
      check(api.fnBeginFrame(renderer, frame))
      check(api.fnTickPuppet(puppet, seconds))
      check(api.fnEmitCommands(renderer, queue))
      check(api.fnGetSharedBuffers(renderer, buffers))
      const commands = codec.decodeCommands(word(queue), word(queue + 4))
      return { commands, snapshot: codec.decodeSnapshot(buffers) }
    }
    const bounds = extent(capture(0))
    let lastMs
    function drawPose(pose, width, height, nowMs) {
      if (gl.isContextLost()) throw Error('描画が中断しました。再読み込みしてください。')
      // Check before resizing, because a resize clears the picture that is on screen.
      if (![width, height].every(Number.isInteger) || width < 1 || height < 1 ||
          width > Math.min(maxWidth, maxTexture) || height > Math.min(maxHeight, maxTexture)) {
        throw Error('描画サイズが GPU の上限を超えています。')
      }
      if (nowMs !== undefined && (!Number.isFinite(nowMs) || nowMs < lastMs)) {
        throw Error('物理更新には単調増加する時刻が必要です。')
      }
      const values = definitions.map(p => [...p.defaults])
      for (const { uuid, component = 0, value } of pose) {
        const i = definitions.findIndex(p => p.uuid === uuid)
        const p = definitions[i]
        if (!p || (component !== 0 && !(component === 1 && p.isVec2)) || !Number.isFinite(value) ||
            Math.fround(value) < p.min[component] || Math.fround(value) > p.max[component]) {
          throw Error('リグの指定または値が範囲外です。')
        }
        values[i][component] = value
      }
      if (width !== canvas.width || height !== canvas.height || !canvas.dataset.mouth) {
        target.drawableW = canvas.width = width
        target.drawableH = canvas.height = height
        const scale = 0.94 * Math.min(width / bounds.width, height / bounds.height)
        check(api.fnSetPuppetScale(puppet, scale, scale))
        check(api.fnSetPuppetTranslation(puppet, -bounds.x * scale, -bounds.y * scale))
      }
      definitions.forEach((p, i) => {
        const at = (update + i * size.SizePuppetParameterUpdate) >>> 2
        wasm.HEAPU32[at] = p.uuid
        wasm.HEAPF32.set(values[i], at + 1)
      })
      check(api.fnUpdateParameters(puppet, update, count))
      // A hidden page can stop for a long time. Do not feed that gap to the simulation as one step.
      const seconds = nowMs === undefined || lastMs === undefined ? 0 : Math.min(nowMs - lastMs, 100) / 1000
      lastMs = nowMs
      const { commands, snapshot } = capture(seconds)
      renderCommands(target, snapshot, { commands })
      settle()
      if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) {
        throw Error('描画サイズが GPU の上限を超えています。')
      }
      check(api.fnGetParameters(puppet, list, count, out))
      const actual = codec.decodeParameterInfo(address)
      canvas.dataset.mouth = String(actual.value[0])
      canvas.dataset.internal = String(actual.latestInternal[0])
      canvas.dataset.rig = String(actual.uuid)
    }
    function draw(value, width, height) {
      drawPose([{ uuid: axis.uuid, value }], width, height)
    }
    return { canvas, axes, draw, drawPose, dispose }
  } catch (error) {
    noteLoss(error, canvas)
    try { dispose() } catch {}
    throw error
  }
}
