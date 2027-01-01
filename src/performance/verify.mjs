// npm run verify:performance -- MODEL RESULT_DIR
// Verifies allowlisted reply performance (expression, gaze, gesture), mode switching (manual/tracking/ai), idle
// breathing/blinking, voice/mouth/caption sync, and zero AI residue on end, stop, and consecutive utterances.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '../../dist/src/live.js'
import { choose, open, read, until } from '../../tools/browser.mjs'

const [model, folder] = process.argv.slice(2)
if (!folder) throw Error('npm run verify:performance -- MODEL RESULT_DIR')
await mkdir(folder, { recursive: true })
const runtime = await mkdtemp(join(tmpdir(), 'soullive-performance-'))
await mkdir(join(runtime, 'js'))
await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
await writeFile(join(runtime, 'js/asr.mjs'), 'export const load = async () => ({ recognize: () => "" })')
await writeFile(join(runtime, 'js/llm.mjs'), 'export const load = async () => ({ reply: (_card, messages) => messages.at(-1).content })')
await writeFile(join(runtime, 'js/tts.mjs'), `export const load = async () => ({
  sampleRate: 24000, frameMs: 1,
  speak: () => ({ audio: Float32Array.from({ length: 48000 }, (_, i) => 0.3 * Math.sin(i / 5)), sampleRate: 24000 })
})`)

const session = await open()
const { live } = session
const joined = connect(live, { runtime, models: runtime })
let ended = 0
live.onSpeech(({ kind }) => { if (kind === 'end') ended++ })
const pose = () => live.snapshot().actor.pose
const sources = () => [...new Set(Object.values(pose()).map(({ source }) => source))].sort()
const noAiOrSpeech = () => pose().mouth === undefined && Object.values(pose()).every(({ source }) => source === 'idle')
async function when(test, what, ms = 15000) {
  const from = performance.now()
  while (!test()) {
    assert(performance.now() - from < ms, `${what}: ${JSON.stringify(pose())}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return Math.round(performance.now() - from)
}
const result = { passed: false, shown: {} }
try {
  const output = await session.output()
  const desk = await session.desk()
  assert.equal(await choose(desk, model), '')
  const { id, rig } = live.snapshot().actor.model
  await until(output, id => document.querySelector('canvas')?.dataset.model === id, id, 20000)
  const shown = async () => {
    await until(output, r => Number(document.querySelector('canvas').dataset.revision) >= r, live.snapshot().revision, 15000)
    return read(output)
  }
  const mode = name => desk.getByRole('button', { name, exact: true })
  const pressed = async name => {
    await desk.locator('#operator button[aria-pressed=true]').filter({ hasText: name }).waitFor()
    assert.equal(await desk.locator('#operator button[aria-pressed=true]').count(), 1)
  }
  // Capture exact motionless baseline in manual mode (where idle breathing/blinking is off).
  await pressed('AI')
  await mode('手動').dispatchEvent('click')
  await pressed('手動')
  await when(() => !Object.keys(pose()).length, '手動モードの静止')
  const still = await shown()
  await mode('AI').dispatchEvent('click')
  await pressed('AI')
  // Confirm idle breathing runs in AI mode without touching mouth.
  await when(() => pose().pitch?.source === 'idle' && pose().mouth === undefined, '待機呼吸')

  /** Rows above the mouth, which only expression/gaze/gesture/idle may change. Row 0 is the bottom of the canvas. */
  const above = ({ pixels, width, height }) => pixels.subarray(width * 4 * Math.round(height * 0.62))
  const differs = (one, other) => {
    let count = 0
    for (let i = 0; i < one.length; i += 4) if (one.compare(other, i, i + 4, i, i + 4)) count++
    return count
  }
  const ask = async text => {
    await desk.locator('#line').fill(text)
    await desk.getByText('AI に返答させる').dispatchEvent('click')
    await when(() => pose().mouth?.source === 'speech', text + ' の声')
  }
  const overAi = async count => {
    await when(() => ended === count && noAiOrSpeech(), 'AI 発話の終わり')
  }
  const share = part => {
    const { min, rest, max } = rig[part], value = pose()[part]?.source === 'ai' ? pose()[part].value : rest
    return value < rest ? (value - rest) / (rest - min) : (value - rest) / (max - rest)
  }

  const acts = {
    smile: ['[smile]うれしい', () => share('leftEye') < -0.18 && share('rightEye') < -0.18],
    sad: ['[sad]ごめんね', () => share('pitch') < -0.35 && share('leftEye') < -0.3],
    left: ['[left]あっち', () => share('yaw') < -0.35],
    right: ['[right]こっち', () => share('yaw') > 0.35],
    nod: ['[nod]そうだね', () => share('pitch') < -0.3],
    shake: ['[shake]ちがうよ', () => share('yaw') < -0.25],
    tilt: ['[tilt]なあに', () => share('roll') > 0.35],
    wave: ['[wave]こんにちは', () => Math.abs(share('roll')) > 0.2 && share('pitch') > 0.05]
  }
  let count = 0
  const pictures = {}
  for (const [name, [text, reached]] of Object.entries(acts)) {
    await ask(text)
    const reachedMs = await when(reached, name, 2000)
    const caption = await output.locator('.caption').textContent()
    assert(caption && !caption.includes('['), `caption must sync without raw tag: ${caption}`)
    const picture = await shown()
    const png = await output.locator('canvas').evaluate(canvas => canvas.toDataURL())
    await writeFile(`${folder}/${name}.png`, Buffer.from(png.split(',')[1], 'base64'))
    const changed = differs(above(still), above(picture))
    assert(changed > 1000, `${name}: ${changed}`)
    pictures[name] = above(picture)
    result.shown[name] = { reachedMs, changed }
    await overAi(++count)
  }
  assert(differs(pictures.left, pictures.right) > 1000)

  // Manual mode: only speech mouth moves during speech, pixels above mouth stay identical to still.
  await mode('手動').dispatchEvent('click')
  await pressed('手動')
  await ask('[smile][left]うれしい')
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.deepEqual(sources(), ['speech'])
  assert.equal(differs(above(still), above(await shown())), 0, '手動モードの口より上の画素')
  count++
  await when(() => ended === count && !Object.keys(pose()).length, '手動モード発話終わり')
  assert.equal((await shown()).digest, still.digest, '手動モード終了後の画素')

  // Switching to AI mid-utterance starts performance, and emergency stop clears AI immediately with zero residue.
  await ask('[right]こっち')
  await mode('AI').dispatchEvent('click')
  await pressed('AI')
  await when(() => share('yaw') > 0.35, '途中からの演技', 2000)
  await desk.locator('#operator').locator('button.stop').dispatchEvent('click')
  result.backAfterStopMs = await when(noAiOrSpeech, '停止後の戻り', 1500)

  // Next utterance after stop runs cleanly with zero residue from the stopped utterance.
  await ask('[left]次の発話')
  await when(() => share('yaw') < -0.35, '停止後の次発話', 2000)
  await overAi(++count)

  assert.deepEqual(session.errors, [])
  result.passed = true
} finally {
  joined.close()
  await session.close()
  await rm(runtime, { recursive: true })
}
await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result))
