// Run on an isolated browser and host slot. Use physics-enabled fixtures for motion evidence.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Conversation } from '../../dist/src/conversation/session.js'
import { connect } from '../../dist/src/live.js'
import { fileSettings } from '../../dist/src/settings.js'
import { choose, open, read, until } from '../../tools/browser.mjs'

const [dir, ...models] = process.argv.slice(2)
if (!dir || models.length !== 3 || !['inx', 'inp', 'iki'].every((ext, i) => models[i].toLowerCase().endsWith('.' + ext))) {
  throw Error('node src/operator/verify-r9.mjs NEW_DIRECTORY MODEL.inx MODEL.inp MODEL.iki')
}
await mkdir(dir)
const session = await open()
const file = resolve(dir, 'settings.json')
const settings = fileSettings(file)
const joined = connect(session.live, {
  runtime: fileURLToPath(new URL('..', import.meta.resolve('chibi-runtime'))),
  models: resolve(process.env.SOULLIVE_MODELS ?? '.runtime/chibi'), settings
})
const motionRequired = new Set((process.env.SOULLIVE_R9_MOTION_FORMATS ?? 'iki').split(',').filter(Boolean))
const replyCards = []
const observeWorker = worker => {
  const send = worker.postMessage
  worker.postMessage = function (message, ...rest) {
    if (message?.kind === 'reply') replyCards.push(message.card)
    return send.call(this, message, ...rest)
  }
}
process.on('worker', observeWorker)
const checks = []
const append = async value => {
  checks.push(value)
  await writeFile(resolve(dir, 'results.json'), JSON.stringify(checks, null, 2) + '\n')
}
try {
  const desk = await session.desk()
  const output = await session.output()
  const privateName = 'りんご'
  const comment = '好きな食べ物は何ですか？'
  const observed = []
  const stopEvidence = async (label, input) => {
    const sample = await desk.evaluate(input => {
      const button = document.querySelector('#stop-now')
      const screen = document.querySelector('#control-scroll')
      const box = e => e?.getBoundingClientRect().toJSON() ?? null
      const buttonBox = box(button), target = box(document.querySelector(input)), stage = box(document.querySelector('#stage'))
      const content = box(screen)
      const intersects = (a, b) => a && b && Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
        Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)
      const points = [0.25, 0.5, 0.75].map(f => ({
        x: buttonBox.left + buttonBox.width * f, y: buttonBox.top + buttonBox.height / 2
      }))
      return {
        scroll: screen.scrollTop, viewport: [innerWidth, innerHeight], button: buttonBox, target, stage, content, points,
        fullyVisible: buttonBox.width > 0 && buttonBox.height > 0 &&
          buttonBox.left >= 0 && buttonBox.top >= 0 && buttonBox.right <= innerWidth && buttonBox.bottom <= innerHeight,
        hits: points.map(({ x, y }) => button.contains(document.elementFromPoint(x, y))),
        coversInput: intersects(buttonBox, target), coversPreview: intersects(buttonBox, stage),
        coversContent: intersects(buttonBox, content), disabled: button.disabled
      }
    }, input)
    await append({ stopPosition: label, ...sample })
    assert(sample.fullyVisible && sample.hits.every(Boolean) && !sample.disabled, label)
    assert(sample.target && !sample.coversInput && !sample.coversPreview && !sample.coversContent, label)
    return sample.points[1]
  }
  const position = async input => {
    await desk.locator(input).evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await desk.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
  const epoch = () => session.live.snapshot().speech.epoch
  const stoppedAfter = async (before, count = 1) => {
    await until(output, wanted => window.r9Events.filter(p => p?.kind === 'cancelAll' && p.epoch > wanted.before).length >= wanted.count, { before, count })
    await desk.locator('#stop-now-status').filter({ hasText: '停止しました。' }).waitFor()
    assert(epoch() >= before + count)
  }
  const releaseSelector = part => part === 'mouth' ? '[data-action=release]' : '[data-release=' + part + ']'
  const release = async part => {
    const selector = releaseSelector(part)
    await desk.locator(selector).click()
    await until(desk, selector => document.querySelector(selector).disabled, selector)
  }
  await output.addInitScript(() => {
    window.r9Samples = []
    window.r9Events = []
    for (const type of ['snapshot', 'speech', 'outputs']) addEventListener(type, event => window.r9Events.push(event.detail))
  })
  await output.route('**/model/player.js', async route => {
    const response = await route.fetch()
    const source = await response.text()
    const mark = 'export async function openPlayer('
    assert.equal(source.split(mark).length, 2)
    const wrapper = `
export async function openPlayer(...args) {
  const player = await r9Open(...args)
  const draw = player.drawPose
  const axes = () => player.axes().map(({ uuid, component, name, value, internal }) =>
    ({ uuid, component, name, value, internal }))
  let advancing = false
  player.drawPose = function (pose, width, height, at) {
    const stopping = advancing && at === undefined
    const before = stopping ? axes() : undefined
    draw.call(this, pose, width, height, at)
    if (stopping) window.r9OffTransition = { before, after: axes() }
    advancing = at !== undefined
    window.r9Samples.push({ at: at ?? null, pose })
    window.r9Axes = axes
    if (window.r9Samples.length > 80) window.r9Samples.shift()
  }
  return player
}
`
    await route.fulfill({ response, body: source.replace(mark, 'async function r9Open(') + wrapper })
  })
  await output.reload()
  const toggle = desk.locator('#physics')
  assert.equal(await toggle.isChecked(), false)
  const setPhysics = async enabled => {
    const revision = session.live.snapshot().revision
    await desk.bringToFront()
    assert.notEqual(await toggle.isChecked(), enabled)
    await toggle.click()
    await output.bringToFront()
    await until(output, ({ revision, enabled }) => {
      const canvas = document.querySelector('canvas')
      return Number(canvas?.dataset.revision) > revision &&
        (window.r9Samples.at(-1)?.at !== null) === enabled
    }, { revision, enabled })
    assert.equal(session.live.snapshot().physics, enabled)
    await until(desk, enabled => document.querySelector('#physics').checked === enabled &&
      !document.querySelector('#physics').disabled, enabled)
  }
  const resetSamples = () => output.evaluate(() => { window.r9Samples.length = 0 })
  const timed = () => until(output, () => {
    const ts = window.r9Samples.filter(row => row.at !== null).map(row => row.at)
    return ts.length >= 3 && ts.at(-1) > ts[0]
  })
  assert.equal(await session.post('/mode', { mode: 'manual' }), 204)
  let previous
  for (const model of models) {
    assert.equal(await choose(desk, model), '')
    const actor = session.live.snapshot().actor
    await until(output, id => document.querySelector('canvas')?.dataset.model === id, actor.model.id)
    const baseline = await read(output)
    assert(baseline.pixels.some(Boolean))
    assert.deepEqual(actor.manual, {})
    if (previous) {
      assert.equal(await session.post('/manual', previous), 409)
      assert.deepEqual(actor.manual, {})
    }
    if (model === models[0]) {
      await desk.evaluate(() => { document.querySelector('#control-scroll').scrollTop = 0 })
      const top = await stopEvidence('先頭', '#file')
      const before = epoch()
      await desk.mouse.click(top.x, top.y)
      await stoppedAfter(before)
      await position('#mouth')
      const axis = await stopEvidence('軸調整中', '#mouth')
      const afterTop = epoch()
      await desk.mouse.dblclick(axis.x, axis.y)
      await stoppedAfter(afterTop, 2)
      await position('#line')
      await stopEvidence('会話入力時', '#line')
      await desk.locator('#stop-now').evaluate(button => button.focus({ preventScroll: true }))
      const beforeEnter = epoch()
      await desk.keyboard.press('Enter')
      await stoppedAfter(beforeEnter)
      await stopEvidence('会話位置でSpace', '#line')
      const beforeSpace = epoch()
      await desk.keyboard.press('Space')
      await stoppedAfter(beforeSpace)
    }

    const yaw = actor.model.rig.yaw
    const pose = value => session.post('/manual', {
      modelId: actor.model.id, loadRevision: actor.loadRevision, part: 'yaw', value
    })
    const drawn = () => until(output, revision => Number(document.querySelector('canvas')?.dataset.revision) >= revision,
      session.live.snapshot().revision)
    const physicalFrame = async () => ({
      digest: (await read(output)).digest, axes: await output.evaluate(() => window.r9Axes())
    })
    const compare = (a, b) => a.digest !== b.digest || JSON.stringify(a.axes) !== JSON.stringify(b.axes)
    const pair = async () => {
      await timed()
      const first = await physicalFrame()
      await output.evaluate(() => new Promise(resolve => setTimeout(resolve, 160)))
      return { first, later: await physicalFrame() }
    }
    await output.bringToFront()
    const turned = yaw ? (yaw.max !== yaw.rest ? yaw.max : yaw.min) : undefined
    if (yaw) { assert.equal(await pose(turned), 204); await drawn() }
    const dry = await physicalFrame()
    if (yaw) { assert.equal(await pose(null), 204); await drawn() }
    await resetSamples()
    await setPhysics(true)
    await timed()
    if (yaw) { assert.equal(await pose(turned), 204); await drawn() }
    const on = await pair()
    await setPhysics(false)
    const transition = await output.evaluate(() => window.r9OffTransition)
    const off = await pairWithoutClock()
    assert(!compare(off.first, off.later), 'OFFで同じ姿勢の物理が進まない')
    const offState = !compare(off.first, dry) ? 'restored' :
      JSON.stringify(transition.before) === JSON.stringify(transition.after) ? 'held' : 'changed-at-off'
    if (yaw) { assert.equal(await pose(null), 204); await drawn() }
    await resetSamples()
    await setPhysics(true)
    await timed()
    if (yaw) { assert.equal(await pose(turned), 204); await drawn() }
    const resumed = await pair()
    await setPhysics(false)
    if (yaw) { assert.equal(await pose(null), 204); await drawn() }
    async function pairWithoutClock() {
      const first = await physicalFrame()
      await output.evaluate(() => new Promise(resolve => setTimeout(resolve, 130)))
      return { first, later: await physicalFrame() }
    }
    const result = { format: actor.model.format, offState, transition, dry, on, off, resumed,
      advanced: compare(on.first, on.later), advancedAfterResume: compare(resumed.first, resumed.later) }
    await append(result)
    if (motionRequired.has(actor.model.format)) {
      assert(result.advanced && result.advancedAfterResume, '実リグの物理変化と再開が見えない')
      assert.equal(offState, actor.model.format === 'iki' ? 'restored' : 'held')
    }
    observed.push({ format: actor.model.format, motion: result.advanced && result.advancedAfterResume ? 'observed' : 'unconfirmed', offState })
    await desk.bringToFront()
    const axes = Object.entries(actor.model.rig)
    if (axes.length > 1) {
      // Keep the first HTTP write in flight while the other axis is changed twice.
      const [first, second] = axes
      let resume
      const pause = new Promise(resolve => { resume = resolve })
      let intercepted
      const waiting = new Promise(resolve => { intercepted = resolve })
      const arrived = desk.waitForRequest(request => new URL(request.url()).pathname === '/manual')
      await desk.route('**/manual', async route => {
        intercepted()
        await pause
        await route.continue()
      }, { times: 1 })
      const slider = part => desk.locator(part === 'mouth' ? '#mouth' : '#manual-' + part)
      try {
        await slider(first[0]).fill(String(first[1].min))
        await arrived
        await waiting
        await slider(second[0]).fill(String(second[1].min))
        await slider(second[0]).fill(String(second[1].max))
      } finally {
        resume()
      }
      await until(desk, ([left, right]) => [left, right].every(part => !(part === 'mouth'
        ? document.querySelector('[data-action=release]')
        : document.querySelector('[data-release=' + part + ']')).disabled), [first[0], second[0]])
      const manual = session.live.snapshot().actor.manual
      assert.equal(manual[first[0]], first[1].min)
      assert.equal(manual[second[0]], second[1].max)
      await release(first[0])
      await release(second[0])
    }
    for (const [part, axis] of Object.entries(actor.model.rig)) {
      const control = desk.locator(part === 'mouth' ? '#mouth' : '#manual-' + part)
      const min = Math.min(axis.min, axis.max)
      assert.equal(Number(await control.getAttribute('min')), min)
      assert.equal(Number(await control.getAttribute('max')), axis.max)
      const value = axis.min <= 0 && axis.max >= 0 ? 0 : axis.min
      await control.fill(String(value))
      await until(desk, part => !(part === 'mouth' ? document.querySelector('[data-action=release]') :
        document.querySelector('[data-release=' + part + ']')).disabled, part)
      assert.equal(session.live.snapshot().actor.manual[part], value)
      await release(part)
      assert.equal(session.live.snapshot().actor.manual[part], undefined)
    }
    previous = { modelId: actor.model.id, loadRevision: actor.loadRevision, part: 'mouth', value: 0 }
    assert.equal(await session.post('/manual', previous), 204)
    await append({ format: actor.model.format, axes: Object.keys(actor.model.rig), fixedBeforeNextLoad: true })
  }
  const yaw = session.live.snapshot().actor.model.rig.yaw
  assert(yaw, '追跡とAIの復帰試験には顔の左右軸が必要')
  assert.equal(await session.post('/mode', { mode: 'tracking' }), 204)
  await desk.locator('#manual-yaw').fill('0')
  await until(output, () => window.r9Events.findLast(event => event && 'revision' in event)?.actor?.pose.yaw?.source === 'manual')
  assert.equal(await session.post('/track', { channels: { yaw: 16 }, ageMs: 0 }), 204)
  await release('yaw')
  await until(output, () => window.r9Events.findLast(event => event && 'revision' in event)?.actor?.pose.yaw?.source === 'tracking')
  await append({ manualRelease: 'tracking' })

  const setPersona = async name => {
    await desk.locator('#persona-card').fill('名前はソウル。好きな食べ物は' + name + 'です。')
    await desk.locator('#persona button:not([type])').click()
    await until(desk, name => document.querySelector('#persona-card').value.includes('好きな食べ物は' + name) &&
      !document.querySelector('#persona-controls').disabled &&
      document.querySelector('#persona-status').textContent.includes('変更した人物設定'), name)
    assert((await readFile(file, 'utf8')).includes(name))
  }
  await setPersona(privateName)
  await desk.reload()
  await until(desk, name => document.querySelector('#persona-card').value.includes(name), privateName)
  if (process.env.SOULLIVE_R9_REAL_TALK === '1') {
    // An authorized, isolated browser output is the sole voice holder.
    await output.locator('#stage').click()
    await desk.locator('#voice-output option').nth(1).waitFor({ state: 'attached' })
    await desk.locator('#voice-output').selectOption({ index: 1 })
    await desk.locator('#voice-status').filter({ hasText: '音声を出せます' }).waitFor()
    await desk.locator('#line').fill('停止試験の長い文章です。'.repeat(12))
    await desk.locator('#say').click()
    await output.locator('.caption').filter({ hasText: '停止試験の長い文章' }).waitFor({ timeout: 60000 })
    await position('#line')
    const duringSpeech = await stopEvidence('発話中の会話位置', '#line')
    const before = epoch()
    await desk.mouse.click(duringSpeech.x, duringSpeech.y)
    await stoppedAfter(before)
    await until(output, () => !document.querySelector('.caption')?.textContent)
    assert.equal(await output.locator('.caption').textContent(), '')
    const cancelled = await output.evaluate(() => window.r9Events.findLast(e => e?.kind === 'start')?.utteranceId)
    assert(cancelled, '停止前の発話を受信したこと')
    await append({ cancelActiveSpeech: true, newEpoch: epoch() })

    assert.equal(await session.post('/mode', { mode: 'ai' }), 204)
    await desk.locator('#manual-yaw').fill('0')
    // A known performance is necessary to test the fallback independently of the language model response.
    const say = Conversation.prototype.say
    try {
      Conversation.prototype.say = function (line) { return say.call(this, line, { gaze: 'right' }) }
      await desk.locator('#line').fill('右を向いて話し続けます。'.repeat(10))
      await desk.locator('#say').click()
      await output.locator('.caption').filter({ hasText: '右を向いて話し' }).waitFor({ timeout: 60000 })
      assert.equal(session.live.snapshot().actor.pose.yaw?.source, 'manual')
      await release('yaw')
      await until(output, () => window.r9Events.findLast(event => event && 'revision' in event)?.actor?.pose.yaw?.source === 'ai')
    } finally {
      Conversation.prototype.say = say
    }
    await position('#line')
    const stopAI = await stopEvidence('AI演技の発話中', '#line')
    const beforeAI = epoch()
    await desk.mouse.click(stopAI.x, stopAI.y)
    await stoppedAfter(beforeAI)
    await append({ manualRelease: 'ai' })

    const answer = async name => {
      const lines = desk.locator('#talk-log li').filter({ hasText: /^AI：/ })
      const before = await lines.count()
      await desk.locator('#line').fill(comment)
      await desk.locator('#line').press('Enter')
      await lines.nth(before).waitFor({ timeout: 90000 })
      const actual = await lines.nth(before).textContent()
      const matched = actual.includes(name) || (name === 'りんご' && /リンゴ|林檎/.test(actual))
      const reachedWorker = replyCards.at(-1) === '名前はソウル。好きな食べ物は' + name + 'です。'
      await append({ realTalk: true, personaCardReachedWorker: reachedWorker, expectedFoodInReply: matched })
      assert(reachedWorker, 'この回の実推論workerに人物設定が届かない')
      return matched
    }
    const firstMatched = await answer(privateName)
    const secondName = 'うどん'
    await setPersona(secondName)
    const secondMatched = await answer(secondName)
    await append({ personaReflectedInBothReplies: firstMatched && secondMatched })
    const repeated = await output.evaluate(id => {
      const cancel = window.r9Events.findIndex(e => e?.kind === 'cancelAll' && e.epoch > 0 &&
        window.r9Events.slice(0, window.r9Events.indexOf(e)).some(s => s?.kind === 'start' && s.utteranceId === id))
      return cancel < 0 || window.r9Events.slice(cancel + 1).some(e => e?.kind === 'start' && e.utteranceId === id)
    }, cancelled)
    assert.equal(repeated, false, '旧発話を次の発話で再開しない')
  }
  const publication = await output.evaluate(() => ({
    page: document.body.innerHTML,
    payloads: JSON.stringify(window.r9Events.map(({ caption, ...packet }) => packet))
  }))
  assert(!publication.page.includes('id="persona'))
  assert(!publication.payloads.includes(privateName) && !publication.payloads.includes(comment))
  await desk.locator('#persona-reset').click()
  await desk.locator('#persona-status').filter({ hasText: '既定の人物設定' }).waitFor()
  assert.equal(settings.load()?.card, undefined)
  assert.deepEqual(session.errors, [])
  await append({ persona: 'saved/restored/output boundary', motionAtRest: observed })
} finally {
  process.off('worker', observeWorker)
  joined.close()
  await session.close()
}
