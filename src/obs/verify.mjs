// npm run verify:obs -- MODEL.inx RESULT_DIR page|sync|first
// The voice and the caption on one output page of the product, in Firefox on an X display of its own.
// page: tones. How the caption lies over the picture, how long sound outlives a cancellation, and what comes back.
// sync: the real local voice. The screen and the sound go into one recording, which shows when voice, caption and
// mouth begin.
// first: the same for the first utterances of a page that has just been opened, against the ones that follow. All need PulseAudio with the sink out1 and the source all.monitor. See docs/verification.md.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { firefox } from 'playwright'
import { connect } from '../../dist/src/live.js'
import { start } from '../../dist/src/server.js'
import { choose, until } from '../../tools/browser.mjs'
import { speaker, wall, watch } from './probe.mjs'

const [model, folder, part] = process.argv.slice(2)
if (!['page', 'sync', 'first'].includes(part)) throw Error('npm run verify:obs -- MODEL.inx RESULT_DIR page|sync|first')
await mkdir(folder, { recursive: true })
const live = await start(0, 0)
const joined = part !== 'page' && connect(live, {
  runtime: fileURLToPath(new URL('..', import.meta.resolve('chibi-runtime'))), models: '.runtime/chibi'
})
const browser = await firefox.launch({ headless: false, env: { ...process.env, PULSE_SINK: 'out1' } })
const errors = []
async function open(url, size) {
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 })
  context.setDefaultTimeout(10000)
  await watch(context)
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  return page
}
const result = { passed: false, time: new Date().toISOString(), browser: browser.version() }
const spread = values => {
  const sorted = [...values].sort((a, b) => a - b)
  return { n: sorted.length, min: sorted[0], median: sorted[sorted.length >> 1], max: sorted.at(-1) }
}
try {
  const desk = await open(live.control, { width: 700, height: 500 })
  assert.equal(await choose(desk, model), '')
  // The last window lies on top of the others, so the screen shows it.
  const page = await open(live.output, { width: 640, height: 640 })
  const drawn = () => until(page, () => probe.tapped && document.querySelector('canvas'), null, 20000)
  await drawn()
  await page.mouse.click(5, 5)
  /** Makes the page the one that sounds. */
  async function select() {
    const last = await desk.locator('#voice-output option').last().getAttribute('value')
    await desk.locator('#voice-output').selectOption(last)
    await until(desk, value => probe.voice?.output === value && probe.voice.state === 'ready', Number(last))
  }
  await until(desk, () => document.querySelectorAll('#voice-output option').length === 2)
  await select()
  await (part === 'page' ? checkPage : checkSync)(desk, page, drawn, select)
  assert.deepEqual(errors, [])
  result.passed = true
} finally {
  await browser.close()
  joined && joined.close()
  live.close()
  await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
}

async function checkPage(desk, page, drawn, select) {
  const { say, speak, cancel } = speaker(live)
  const read = () => page.evaluate(() => ({ sounds: probe.sounds, captions: probe.captions, wall: performance.timeOrigin + performance.now() }))
  const after = (sounds, from, to = Infinity) => sounds.filter(([first]) => first >= from && first < to)
  const captioned = shown => until(page, shown => document.querySelector('.caption').checkVisibility() === shown, shown)

  // The caption floats over the model and leaves the rest of the page open.
  const before = await opacity(page, 'model')
  await say('明るい背景でも暗い背景でも読める字幕です。', 0, 5000)
  await captioned(true)
  const during = await opacity(page, 'caption')
  cancel()
  await captioned(false)
  const cleared = await opacity(page, 'cancelled')
  result.opacity = { before, during, cleared }
  assert(before.clear > 0 && before.solid > 0)
  assert.deepEqual(during.corners, [0, 0, 0, 0])
  assert(Math.abs(during.captionBox - 0.75) < 0.02)
  assert.equal(during.uneven, 0)
  assert.deepEqual(cleared, before)

  // Cancel while sounding, and speak at once.
  const rows = []
  for (let i = 0; i < 5; i++) {
    const old = await say('取消前' + i, 0, 2000)
    await sleep(400)
    const at = cancel()
    const next = await say('次の発話' + i, 0, 300)
    await next.finish()
    rows.push({ old, at, next })
  }
  const { sounds, captions } = await read()
  // The page only estimates when it sounds. The next voice counts from as early as it is allowed to begin.
  const offMs = 120
  result.cancel = rows.map(({ old, at, next }) => {
    const tail = after(sounds, old.at - 50, next.at - offMs)
    return {
      soundAfterMs: tail.at(-1)[1] - at, blocksAfter100Ms: after(tail, at + 100).length,
      captionAfterMs: captions.find(([when, text]) => when >= at && !text)[0] - at,
      nextVoiceMs: after(sounds, next.at - offMs)[0][0] - next.at
    }
  })
  assert(result.cancel.every(row => row.soundAfterMs < 100 && !row.blocksAfter100Ms && Math.abs(row.nextVoiceMs) < offMs))

  // Nothing comes back after the page was away, and the next utterance does.
  const activate = active => page.evaluate(active => {
    window.dispatchEvent(new CustomEvent('obsSourceActiveChanged', { detail: { active } }))
  }, active)
  const hide = hidden => page.evaluate(hidden => {
    // Only while it lasts. A page that is read again has to learn from the browser itself that it is hidden.
    if (hidden) Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    else delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
  const ready = () => until(desk, () => probe.voice.state === 'ready')
  const hiddenState = () => until(desk, () => probe.voice.state === 'hidden')
  result.back = {}
  for (const [name, leave, back] of [
    ['非表示', async () => { await hide(true); await hiddenState() }, async () => { await hide(false); await ready() }],
    ['番組から外す', async () => { await activate(false); await hiddenState() }, async () => { await activate(true); await ready() }],
    ['再読込', () => page.reload(), async () => {
      await drawn()
      await page.mouse.click(5, 5)
      // It said that it was silent before it went, so only the new page has to be selected.
      await desk.locator('#voice-output').selectOption(await desk.locator('#voice-output option').last().getAttribute('value'))
      await ready()
    }]
  ]) {
    const old = await say(name, 0, 9000)
    await sleep(300)
    await leave()
    await sleep(200)
    const gone = (await read()).wall
    await back()
    await sleep(300)
    const quiet = await read()
    assert.equal(after(quiet.sounds, gone).length, 0, name)
    assert.equal(await page.locator('.caption').isVisible(), false, name)
    live.publishSpeech(live.sessionId, { kind: 'end', utteranceId: old.utteranceId, epoch: live.snapshot().speech.epoch, atMs: live.now() })
    const text = name + 'の次'
    await speak(text, 0, 300)
    const { sounds, captions } = await read()
    assert(after(sounds, gone).length > 0, name)
    assert(captions.some(([, shown]) => shown === text), name)
    result.back[name] = { silentMs: quiet.wall - gone }
  }
}

/** Two screenshots over a dark and a light color tell how opaque each pixel is. */
async function opacity(page, name) {
  const colors = [[16, 24, 32], [240, 232, 224]]
  const shots = []
  for (const [i, rgb] of colors.entries()) {
    await page.evaluate(rgb => { document.documentElement.style.background = `rgb(${rgb})` }, rgb)
    shots.push((await page.screenshot({ path: `${folder}/${name}-${['dark', 'light'][i]}.png` })).toString('base64'))
  }
  await page.evaluate(() => { document.documentElement.style.background = '' })
  return page.evaluate(async ({ shots, colors }) => {
    const [dark, light] = await Promise.all(shots.map(async shot => {
      const bytes = Uint8Array.from(atob(shot), c => c.charCodeAt(0))
      const image = await createImageBitmap(new Blob([bytes]), { colorSpaceConversion: 'none' })
      const context = new OffscreenCanvas(image.width, image.height).getContext('2d')
      context.drawImage(image, 0, 0)
      return context.getImageData(0, 0, image.width, image.height)
    }))
    const { width, height } = dark
    const box = document.querySelector('.caption').getBoundingClientRect()
    const at = (x, y) => {
      const i = (y * width + x) * 4
      return [0, 1, 2].map(c => 1 - (light.data[i + c] - dark.data[i + c]) / (colors[1][c] - colors[0][c]))
    }
    const result = { clear: 0, solid: 0, partial: 0, uneven: 0, captionBox: -1 }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const alphas = at(x, y)
      result[alphas[0] === 0 ? 'clear' : alphas[0] === 1 ? 'solid' : 'partial']++
      // The three channels must agree on one opacity, up to rounding.
      if (Math.max(...alphas) - Math.min(...alphas) > 2.5 / 192) result.uneven++
    }
    result.corners = [at(0, 0), at(width - 1, 0), at(0, height - 1), at(width - 1, height - 1)].map(a => a[0])
    if (box.width) result.captionBox = at(Math.round(box.left + 8), Math.round(box.top + box.height / 2))[1]
    return result
  }, { shots, colors })
}

async function checkSync(desk, page, drawn, select) {
  await page.bringToFront()
  const place = await page.evaluate(() => [mozInnerScreenX, mozInnerScreenY])
  const file = folder + '/screen.mkv'
  // Both inputs carry the wall clock, and copyts keeps it. Otherwise ffmpeg lets each begin at zero.
  const ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-copyts',
    '-f', 'x11grab', '-draw_mouse', '0', '-framerate', '60', '-video_size', '640x640', '-i', `${process.env.DISPLAY}+${place}`,
    '-f', 'pulse', '-channels', '3', '-sample_rate', '48000', '-fragment_size', '4800', '-i', 'all.monitor',
    '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-c:a', 'pcm_s16le', file],
  { stdio: ['pipe', 'inherit', 'inherit'] })
  const spoken = []
  const startedAt = wall() - live.now()
  live.onSpeech(packet => {
    const one = { ...packet, at: startedAt + packet.atMs }
    spoken.push(one)
    // What ought to be heard, to compare it with the recording.
    if (packet.kind === 'start') one.wav = fetch(live.output + 'audio/' + packet.audioId).then(async response => Buffer.from(await response.arrayBuffer()))
  })
  const wait = async (kind, n) => { while (spoken.filter(packet => packet.kind === kind).length < n) await sleep(20) }
  const long = 'これから少し長めの文章を読み上げます。最初の言葉が欠けずに聞こえて、字幕と口も同じ時に始まることを確かめます。'
  // null opens the page again.
  const lines = part === 'first' ? [null, 'こんにちは。', long, null, long, 'また明日。', null, '今日はいい天気ですね。', long] :
    ['こんにちは。', 'はじめまして、よろしくお願いします。', '今日はいい天気ですね。', 'また明日。', 'ありがとうございます。', 'さようなら。']
  await sleep(1000)
  const firsts = new Set(), begins = {}
  let said = 0
  for (const text of lines) {
    if (text === null) {
      Object.assign(begins, await page.evaluate(() => probe.begins))
      await page.reload()
      await drawn()
      await page.mouse.click(5, 5)
      await select()
      firsts.add(said)
      continue
    }
    await desk.locator('#line').fill(text)
    await desk.locator('#say').dispatchEvent('click')
    await wait('end', ++said)
    await sleep(600)
  }
  // The operator stops a long line while it sounds.
  const stops = []
  for (let i = 0; i < (part === 'first' ? 0 : 3); i++) {
    const count = spoken.filter(({ kind }) => kind === 'start').length
    await desk.locator('#line').fill('この文章は長いので、話している途中で止めます。止めた後に声が残らないことを確かめます。')
    await desk.locator('#say').dispatchEvent('click')
    await wait('start', count + 1)
    await sleep(900)
    stops.push(wall())
    await desk.locator('#operator').locator('button.stop').dispatchEvent('click')
    await wait('cancelAll', i + 1)
    await sleep(600)
  }
  ffmpeg.stdin.write('q')
  assert.equal((await once(ffmpeg, 'exit'))[0], 0)
  Object.assign(begins, await page.evaluate(() => probe.begins))
  result.sync = await measure(file, spoken, stops, firsts, begins)
  const { rows, stopped } = result.sync
  for (const row of rows) {
    // Nothing of the voice is missing, and it begins when it was announced. Set before measuring: a voice that is
    // 125 ms late is noticed, by ITU-R BT.1359.
    assert(Math.abs(row.voiceLateMs) < 120 && Math.abs(row.lengthMs - row.plannedMs) < 15, JSON.stringify(row))
    // The mouth also waits for the drawing, which takes long without a GPU. The bound only catches a broken connection.
    assert(Math.abs(row.voiceMinusCaptionMs) < 120 && Math.abs(row.mouthLagMs) < 200 && row.correlation > 0.6, JSON.stringify(row))
  }
  assert(stopped.every(({ soundAfterMs, captionAfterMs }) => soundAfterMs < 200 && captionAfterMs < 200))
}

/** Finds in the recording when the sound, the caption and the mouth begin and end. */
async function measure(file, spoken, stops, firsts, begins) {
  const run = async (command, args) => (await promisify(execFile)(command, args, { encoding: 'buffer', maxBuffer: 2 ** 30 })).stdout
  const times = async stream => (await run('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'packet=pts_time',
    '-of', 'csv=p=0', file])).toString().trim().split('\n').map(line => parseFloat(line) * 1000)
  const [frames, blocks] = await Promise.all([times('v'), times('a')])
  // The caption lies low in the middle. The mouth is where Stella has it.
  const [width, height] = [640, 640]
  const crop = async (x, y, w, h) => {
    const data = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-fps_mode', 'passthrough', '-vf', `crop=${w}:${h}:${x}:${y}`,
      '-pix_fmt', 'gray', '-f', 'rawvideo', '-'])
    assert.equal(data.length, frames.length * w * h)
    const still = data.subarray(0, w * h)
    // The share of the pixels that differ from the resting picture.
    return frames.map((_, i) => {
      let changed = 0
      for (let p = 0; p < w * h; p++) if (Math.abs(data[i * w * h + p] - still[p]) > 24) changed++
      return changed / (w * h)
    })
  }
  const [caption, mouth, pcm] = await Promise.all([crop(width / 2 - 20, Math.round(height * 0.91), 40, 16), crop(300, 270, 50, 30),
    run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-af', 'pan=mono|c0=c0', '-f', 's16le', '-'])])
  const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length))
  // Louder than -50 dBFS, the bound below which the speech part calls it silence.
  const soundAt = (from, to) => {
    const index = ms => Math.max(0, Math.round((ms - blocks[0]) * 48))
    const found = []
    for (let i = index(from); i < Math.min(samples.length, index(to)); i++) if (Math.abs(samples[i]) > 104) found.push(blocks[0] + i / 48)
    return found
  }
  const seen = (values, share, from, to) => frames.filter((at, i) => at >= from && at < to && values[i] > share)
  const starts = spoken.filter(({ kind }) => kind === 'start')
  const endOf = start => spoken.find(packet => packet.seq > start.seq && packet.kind !== 'start').at
  // The whole utterance: the delay at which the opening on screen follows the loudness best. A soft beginning opens the
  // mouth too little to be seen, so the first change alone says less.
  const lag = (from, to) => {
    const loud = [], open = []
    let frame = 0
    for (let ms = from; ms < to; ms += 5) {
      const i = Math.round((ms - blocks[0]) * 48)
      let sum = 0
      for (let k = i - 480; k < i + 480; k++) sum += (samples[k] ?? 0) ** 2
      loud.push(Math.max(0, 1 + (10 * Math.log10(sum / 960 / 32768 ** 2 + 1e-12) + 20) / 30))
      while (frame + 1 < frames.length && frames[frame + 1] <= ms) frame++
      open.push(mouth[frame])
    }
    const score = delay => {
      const pairs = loud.map((x, i) => [x, open[i + delay / 5]]).filter(([, y]) => y !== undefined)
      const mean = k => pairs.reduce((sum, pair) => sum + pair[k], 0) / pairs.length
      const [a, b] = [mean(0), mean(1)]
      const dot = f => pairs.reduce((sum, pair) => sum + f(pair[0] - a, pair[1] - b), 0)
      return dot((x, y) => x * y) / Math.sqrt(dot(x => x * x) * dot((_, y) => y * y))
    }
    const delays = Array.from({ length: 121 }, (_, i) => i * 5 - 300)
    const best = delays.reduce((a, b) => score(b) > score(a) ? b : a)
    return { mouthLagMs: best, correlation: score(best) }
  }
  const rows = await Promise.all(starts.slice(0, starts.length - stops.length).map(async (start, i) => {
    const [from, to] = [start.at - 100, endOf(start) + 400]
    const sound = soundAt(from, to), text = seen(caption, 0.5, from, to), open = seen(mouth, 0.01, from, to)
    const wav = await start.wav
    const rate = wav.readUInt32LE(24)
    const loud = []
    for (let at = 44; at < wav.length; at += 2) if (Math.abs(wav.readInt16LE(at)) > 104) loud.push((at - 44) / 2 / rate * 1000)
    return {
      // How long the page took to get ready, and how the voice compares with its audio file.
      first: firsts.has(i), readyMs: start.at - begins[start.utteranceId], voiceLateMs: sound[0] - start.at - loud[0],
      lengthMs: sound.at(-1) - sound[0], plannedMs: loud.at(-1) - loud[0],
      text: start.caption, captionMs: text[0] - start.at, voiceMs: sound[0] - start.at, mouthMs: open[0] - start.at,
      voiceMinusCaptionMs: sound[0] - text[0], mouthMinusVoiceMs: open[0] - sound[0],
      captionEndMinusVoiceEndMs: text.at(-1) - sound.at(-1), mouthEndMinusVoiceEndMs: open.at(-1) - sound.at(-1),
      ...lag(from - 200, to)
    }
  }))
  const stopped = stops.map((at, i) => {
    const to = starts[starts.length - stops.length + i + 1]?.at ?? at + 1500
    const last = list => list.at(-1) - at
    return { soundAfterMs: last(soundAt(at - 800, to - 50)), captionAfterMs: last(seen(caption, 0.5, at - 800, to - 50)),
      mouthAfterMs: last(seen(mouth, 0.01, at - 800, to - 50)) }
  })
  const gaps = frames.slice(1).map((at, i) => at - frames[i])
  return {
    frames: frames.length, frameGapMs: spread(gaps), audioBlockGapMs: spread(blocks.slice(1).map((at, i) => at - blocks[i])),
    ...Object.fromEntries(['readyMs', 'voiceLateMs', 'voiceMinusCaptionMs', 'mouthLagMs', 'mouthMinusVoiceMs'].map(name =>
      [name, Object.fromEntries([true, false].filter(first => rows.some(row => row.first === first)).map(first =>
        [first ? 'first' : 'later', spread(rows.filter(row => row.first === first).map(row => row[name]))]))])),
    rows, stopped
  }
}
