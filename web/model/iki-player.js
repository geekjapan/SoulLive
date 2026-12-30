import { readIki } from './iki.js'
import { IkiPlayer, PhysicsMotion, HairChainMotion, landParts } from './iki-engine.js'

function restView(model) {
  const meshes = landParts(model, {}, model.parts.map(part => part.id))
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const points of meshes.values()) {
    for (let i = 0; i < points.length; i += 2) {
      x0 = Math.min(x0, points[i])
      y0 = Math.min(y0, points[i + 1])
      x1 = Math.max(x1, points[i])
      y1 = Math.max(y1, points[i + 1])
    }
  }
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, width: (x1 - x0) / 0.94, height: (y1 - y0) / 0.94 }
}

export async function openIki(bytes, axis) {
  const { model, axes: rig, mouth, largestTexture } = readIki(bytes)
  if (Object.keys(mouth).some(key => mouth[key] !== axis[key])) {
    throw Error('Iki の口の定義が一致しません。')
  }

  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', {
    alpha: true, premultipliedAlpha: true, stencil: true, preserveDrawingBuffer: true
  })
  if (!gl) throw Error('WebGL 2 が必要です。')

  // The first render precedes DOM insertion. Supply the host size even while clientWidth is zero.
  const surface = {
    getContext: () => gl,
    get width() { return canvas.width },
    set width(value) { canvas.width = value },
    get height() { return canvas.height },
    set height(value) { canvas.height = value },
    clientWidth: 0, clientHeight: 0
  }
  let player, disposed = false
  function dispose() {
    if (disposed) return
    disposed = true
    try {
      player?.destroy()
    } finally {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
  try {
    const attrs = gl.getContextAttributes()
    if (!attrs?.alpha || !attrs.premultipliedAlpha || !attrs.stencil || !attrs.preserveDrawingBuffer) {
      throw Error('透過・ステンシル対応の WebGL 2 が必要です。')
    }
    if (largestTexture > gl.getParameter(gl.MAX_TEXTURE_SIZE)) {
      throw Error('埋め込み画像が GPU の上限を超えています。')
    }
    const [maxWidth, maxHeight] = gl.getParameter(gl.MAX_VIEWPORT_DIMS)
    player = new IkiPlayer(surface)
    const result = await player.load(model)
    if (result.superseded || result.failedTextures.length || !player.getContentBounds()) {
      throw Error('Iki の画像を描画できません。')
    }
    player.setView(restView(model))
    const read = id => player.getParameter(id)
    const write = (id, value) => player.setParameter(id, value)
    function axes() {
      return rig.map((a, i) => {
        const value = read(a.name)
        return { ...a, label: model.parameters[i].name, component: 0, value, internal: value }
      })
    }

    let motion, lastMs
    function drawPose(pose, width, height, nowMs) {
      if (disposed || gl.isContextLost()) throw Error('描画が中断しました。再読み込みしてください。')
      if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 ||
          width * devicePixelRatio > maxWidth || height * devicePixelRatio > maxHeight) {
        throw Error('Iki の描画サイズが範囲外です。')
      }
      if (nowMs !== undefined && (!Number.isFinite(nowMs) || (lastMs !== undefined && nowMs < lastMs))) {
        throw Error('物理更新には単調増加する時刻が必要です。')
      }
      const values = rig.map(a => a.rest)
      for (const { uuid, component = 0, value } of pose) {
        const a = rig[uuid - 1]
        if (!a || a.uuid !== uuid || component !== 0 || !Number.isFinite(value) ||
            value < a.min || value > a.max) throw Error('Iki のリグ指定または値が範囲外です。')
        values[uuid - 1] = value
      }
      rig.forEach((a, i) => write(a.name, values[i]))
      if (nowMs === undefined) {
        motion = undefined
      } else {
        motion ??= [
          new PhysicsMotion(model.physics ?? [], model.parameters, read, write),
          new HairChainMotion(model.physicsChains ?? [], model.parameters, model.deformers ?? [], read, write)
        ]
        for (const driver of motion) driver.update(nowMs)
      }
      lastMs = nowMs
      surface.clientWidth = width
      surface.clientHeight = height
      player.renderFrame()
      if (gl.getError() !== gl.NO_ERROR || gl.isContextLost() ||
          gl.drawingBufferWidth !== canvas.width || gl.drawingBufferHeight !== canvas.height) {
        throw Error('Iki の WebGL 描画に失敗しました。')
      }
      canvas.dataset.mouth = canvas.dataset.internal = String(read(mouth.name))
      canvas.dataset.rig = String(mouth.uuid)
    }
    function draw(value, width, height) {
      drawPose([{ uuid: mouth.uuid, value }], width, height)
    }
    return { canvas, axes, draw, drawPose, dispose }
  } catch (error) {
    // openPlayer tells what this means. Disposing loses the context as well.
    if (gl.isContextLost()) error.lost = true
    try { dispose() } catch {}
    throw error
  }
}
