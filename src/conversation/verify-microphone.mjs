// npm run verify:microphone
// What the control page does with a recording. The service answers without models, and only what reaches it counts:
// nothing leaves the page before the operator sends it. It needs an audio output for the browser's clock to run.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { open, until } from '../../tools/browser.mjs'
import { microphone } from './microphone.mjs'

const session = await open()
const heard = []
session.live.handle('/page', 256, async read => {
  await read()
  return { page: 'stand-in', epoch: 0 }
})
session.live.handle('/hear', 1 << 20, async read => {
  heard.push((await read()).length / 2)
  return { status: 'dropped', reason: 'empty' }
})
const rate = 16000

/** A control page with an open microphone. */
async function desk(deviceRate) {
  const page = await session.desk({ init: microphone })
  if (deviceRate) await page.evaluate(first => {
    window.deviceRate = first
    const Context = AudioContext
    window.AudioContext = class extends Context { constructor() { super({ sampleRate: window.deviceRate }) } }
  }, deviceRate)
  await page.getByText('マイクを開始').dispatchEvent('click')
  await until(page, () => !document.querySelector('#record').disabled)
  const status = () => page.locator('#talk-status').innerText()
  return {
    page, status,
    press: id => page.locator(id).dispatchEvent('click'),
    says: text => until(page, text => document.querySelector('#talk-status').textContent.includes(text), text, 25000),
    unplug: () => page.evaluate(() => window.unplug()),
    /** The label of the button, whether it works, and whether there is something to discard. */
    controls: () => page.evaluate(() => {
      const [record, discard] = ['#record', '#discard'].map(id => document.querySelector(id))
      return [record.textContent, !record.disabled, !!discard && !discard.hidden]
    })
  }
}
const idle = ['マイクで話す', true, false], recording = ['話し終えて送る', true, true]

const checks = {
  async '録音中の切断'() {
    const { press, says, unplug, controls } = await desk()
    await press('#record')
    await sleep(500)
    await unplug()
    await says('途中の録音は破棄しました')
    assert.deepEqual(await controls(), ['マイクで話す', false, false])
  },
  async '録音中の破棄'() {
    const { press, status, controls } = await desk()
    await press('#record')
    await sleep(500)
    await press('#discard')
    assert.match(await status(), /破棄しました/)
    assert.deepEqual(await controls(), idle)
  },
  async '20 秒で止めて破棄'() {
    const { press, says, controls } = await desk()
    await press('#record')
    await says('20 秒に達した')
    assert.deepEqual(await controls(), recording)
    await sleep(1000)
    await press('#discard')
    assert.deepEqual(await controls(), idle)
  }
}
/** These send, so they run after the checks that must not. */
const sending = {
  async '20 秒で止めてから切断し、送る'() {
    const { press, says, unplug, controls } = await desk()
    await press('#record')
    await says('20 秒に達した')
    await sleep(1000)
    await unplug()
    await sleep(200)
    // The recording is complete. Only a new one needs the device.
    assert.deepEqual(await controls(), recording)
    assert.deepEqual(heard, [])
    return async () => {
      await press('#record')
      await says('聞き取れる言葉がありませんでした')
      assert.deepEqual(await controls(), ['マイクで話す', false, false])
      assert.deepEqual(heard.splice(0), [20 * rate])
    }
  },
  async '録音の後で別のレートのマイクに替えて送る'() {
    const { page, press, says, unplug } = await desk(24000)
    await press('#record')
    await says('20 秒に達した')
    await unplug()
    await page.evaluate(() => { window.deviceRate = 48000 })
    await page.getByText('マイクを再試行').dispatchEvent('click')
    await until(page, () => document.querySelector('#operator').shadowRoot.querySelector('#microphone').textContent.includes('入力中'))
    return async () => {
      await press('#record')
      await says('聞き取れる言葉がありませんでした')
      // Read at the new rate it would be half as long.
      assert.deepEqual(heard.splice(0), [20 * rate])
    }
  },
  async '話し終えて送る'() {
    const { press, says, controls } = await desk()
    await press('#record')
    await sleep(1000)
    assert.deepEqual(heard, [])
    return async () => {
      await press('#record')
      await says('聞き取れる言葉がありませんでした')
      assert.deepEqual(await controls(), idle)
      const [samples, ...rest] = heard.splice(0)
      assert.deepEqual(rest, [])
      assert(samples > rate * 0.8, String(samples))
    }
  }
}

const results = {}
const attempt = async (name, run) => {
  try {
    const more = await run()
    results[name] = 'ok'
    return more
  } catch (error) {
    results[name] = String(error.message).split('\n')[0]
  }
}
try {
  const entries = Object.entries({ ...checks, ...sending })
  const rest = await Promise.all(entries.map(([name, run]) => attempt(name, run)))
  results['送る前の送信'] = heard.length ? heard.map(samples => (samples / rate).toFixed(1) + ' 秒').join('、') : 'なし'
  for (const [i, more] of rest.entries()) if (more) await attempt(entries[i][0], more)
} finally {
  await session.close()
}
const passed = !session.errors.length && Object.values(results).every(result => result === 'ok' || result === 'なし')
console.log(JSON.stringify({ passed, results, errors: session.errors }, null, 1))
if (!passed) process.exitCode = 1
