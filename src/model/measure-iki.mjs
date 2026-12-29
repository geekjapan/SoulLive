// Executed in the browser by Playwright. Read back the actual GL frame, bottom row first.
export async function measure({ mouth, id }) {
  const { openIki } = await import('/model/iki-player.js')
  const bytes = new Uint8Array(await (await fetch('/model/' + id)).arrayBuffer())
  const player = await openIki(bytes, mouth)
  const size = 640
  const { canvas } = player
  const gl = canvas.getContext('webgl2')
  const ext = gl.getExtension('WEBGL_debug_renderer_info')
  const renderer = ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
  const version = gl.getParameter(gl.VERSION)
  const check = (ok, message) => { if (!ok) throw Error(message) }
  function pixels() {
    check(canvas.width === size && canvas.height === size, 'buffer size')
    const rgba = new Uint8Array(size * size * 4)
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
    check(gl.getError() === gl.NO_ERROR && !gl.isContextLost(), 'WebGL')
    return new Uint32Array(rgba.buffer)
  }
  const delta = (a, b, box = [0, 0, size - 1, size - 1]) => {
    let n = 0
    for (let y = box[1]; y <= box[3]; y++) {
      const row = (size - 1 - y) * size
      for (let x = box[0]; x <= box[2]; x++) n += a[row + x] !== b[row + x]
    }
    return n
  }
  try {
    player.draw(mouth.rest, size, size)
    const rest = pixels()
    const restHash = await crypto.subtle.digest('SHA-256', rest)
    const digest = [...new Uint8Array(restHash)].map(n => n.toString(16).padStart(2, '0')).join('')
    player.draw(mouth.rest, size, size)
    check(delta(pixels(), rest) === 0, 'repeatability')
    const rig = player.axes()
    check(rig.every(a => a.value === a.rest && a.internal === a.rest), 'initial values')
    const axis = name => player.axes().find(a => a.name === name)
    const control = (name, value) => ({ uuid: axis(name).uuid, value })
    const alpha = new Uint8Array(rest.buffer)
    const corners = [0, size - 1, rest.length - size, rest.length - 1].map(i => alpha[4 * i + 3])
    let transparent = 0, opaque = 0
    for (let i = 3; i < alpha.length; i += 4) {
      transparent += alpha[i] === 0
      opaque += alpha[i] === 255
    }
    check(transparent && opaque && corners.every(a => a === 0), 'alpha')
    const samples = []
    let half
    const mouthBox = [290, 253, 355, 315]
    for (const [name, value, box] of [
      ['ParamMouthOpenY', 0.5, mouthBox], ['ParamMouthOpenY', 1, mouthBox],
      ['ParamEyeLOpen', 0, [335, 178, 420, 268]], ['ParamEyeROpen', 0, [220, 178, 305, 268]],
      ['ParamAngleX', 20], ['ParamAngleY', -15], ['ParamAngleZ', 10]
    ]) {
      player.drawPose([control(name, value)], size, size)
      const actual = axis(name)
      const frame = pixels()
      const changed = delta(frame, rest)
      const inBox = box && delta(frame, rest, box)
      check(actual.value === value && actual.internal === value, name + ' effective value')
      check(changed > 0 && (!box || inBox > 0), name + ' unchanged region')
      if (value === 0.5) half = frame
      if (value === 1) check(delta(frame, half, mouthBox) > 0, 'half = open')
      player.drawPose([], size, size)
      const returned = delta(pixels(), rest)
      const after = axis(name)
      check(returned === 0 && after.value === actual.rest && after.internal === actual.rest, name + ' rest')
      samples.push({ name, value, actual: actual.value, internal: actual.internal, changed, box, inBox,
        after: after.internal, returned })
    }
    const combined = [control('ParamMouthOpenY', 1), control('ParamEyeLOpen', 0), control('ParamAngleX', 20)]
    player.drawPose(combined, size, size)
    const together = pixels()
    check(combined.every(c => player.axes().find(a => a.uuid === c.uuid).value === c.value), 'combined')
    let rejected = 0
    for (const bad of [NaN, -1, 1.01]) {
      try { player.drawPose([control('ParamMouthOpenY', bad)], size, size) } catch { rejected++ }
    }
    try { player.draw(0, gl.getParameter(gl.MAX_VIEWPORT_DIMS)[0] + 1, size) } catch { rejected++ }
    check(rejected === 4 && axis('ParamMouthOpenY').value === 1 && !delta(together, pixels()), 'invalid pose')
    const physics = []
    const pose = [control('ParamAngleX', 20), control('ParamAngleY', -15), control('ParamAngleZ', 10)]
    player.drawPose(pose, size, size)
    const fixed = pixels()
    player.drawPose([], size, size, 0)
    for (const ms of [16, 50, 100, 150]) {
      player.drawPose(pose, size, size, ms)
      const hair = Object.fromEntries(player.axes().filter(a => a.name.startsWith('ParamHair')).map(a => [a.name, a.value]))
      const changed = delta(pixels(), fixed)
      check(pose.every(c => player.axes().find(a => a.uuid === c.uuid).value === c.value), 'physics input')
      check(Object.keys(hair).length === 9 && Object.values(hair).every(Number.isFinite) && changed > 0, 'physics')
      physics.push({ ms, hair, changed })
    }
    for (const name of Object.keys(physics[0].hair)) {
      check(physics[0].hair[name] !== physics.at(-1).hair[name], 'static ' + name)
    }
    const decay = []
    for (let ms = 250; ms <= 24150; ms += 100) {
      player.drawPose([], size, size, ms)
      if ([1150, 8150, 16150, 24150].includes(ms)) {
        const residual = Math.max(...player.axes().map(a => Math.abs(a.value - a.rest)))
        decay.push({ ms, residual, changed: delta(pixels(), rest) })
        if (residual < 0.00001 && decay.at(-1).changed === 0) break
      }
    }
    check(decay.at(-1).changed === 0 && decay.at(-1).residual < 0.00001, 'settling ' + JSON.stringify(decay))
    player.drawPose([], size, size)
    check(axis('ParamHairSwayX').value === 0 && delta(pixels(), rest) === 0, 'reset physics')
    return { version, renderer, rig, transparent, opaque, corners, digest, samples, physics, decay, rejected }
  } finally {
    player.dispose()
  }
}

// Compare the Chromium compositor's screenshot against GL premultiplied pixels on the same background.
export async function composition({ png, background }) {
  const canvas = document.querySelector('#stage canvas')
  const { width, height } = canvas
  const gl = canvas.getContext('webgl2')
  const rgba = new Uint8Array(width * height * 4)
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
  const raw = Uint8Array.from(atob(png), c => c.charCodeAt(0))
  const image = await createImageBitmap(new Blob([raw], { type: 'image/png' }))
  const ctx = new OffscreenCanvas(width, height).getContext('2d')
  ctx.drawImage(image, 0, 0)
  image.close()
  const composite = ctx.getImageData(0, 0, width, height).data
  let partial = 0, maxError = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = ((height - y - 1) * width + x) * 4
      const dst = (y * width + x) * 4
      const alpha = rgba[p + 3]
      if (alpha > 0 && alpha < 255) partial++
      for (let k = 0; k < 3; k++) {
        const expected = Math.min(255, Math.round(rgba[p + k] + background[k] * (1 - alpha / 255)))
        maxError = Math.max(maxError, Math.abs(expected - composite[dst + k]))
      }
    }
  }
  return { background, partial, maxError, premultiplied: gl.getContextAttributes().premultipliedAlpha }
}
