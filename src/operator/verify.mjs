// npm run build && node src/operator/verify.mjs DIRECTORY MODEL
// Drives the operator panel in the real control page, with a model on a real output. No device is opened.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { start } from '../../dist/src/server.js'
import { choose, open, read, until } from '../../tools/browser.mjs'

const [dir, model] = process.argv.slice(2)
if (!dir || !model) throw Error('node src/operator/verify.mjs DIRECTORY MODEL')
await mkdir(dir, { recursive: true })
const session = await open()
const services = [session.live]
const ports = [session.live.control, session.live.output].map(url => Number(new URL(url).port))
const keyOf = live => new URL(live.control).hash.slice(1)
const passed = []
const pass = check => { passed.push(check); console.log(check) }
const says = (locator, text) => locator.filter({ hasText: text }).waitFor({ timeout: 9000 })
const placementOf = tab => Promise.all(['#x', '#y', '#scale'].map(id => tab.locator(id).inputValue()))
const stored = tab => tab.evaluate(() => localStorage.getItem('soullive.operator'))
const sceneOf = live => { const { x, y, scale } = live.snapshot().scene; return { x, y, scale } }
const focused = tab => tab.evaluate(() => {
  const { activeElement } = document.querySelector('#operator').shadowRoot
  return activeElement?.localName === 'button' ? activeElement.textContent : activeElement?.id
})
/** Waits until the page has drawn the service's current state. */
const drawn = (page, live) => until(page, r => Number(document.querySelector('canvas')?.dataset.revision) >= r, live.snapshot().revision)

/** Everything the page wrote, showed, stored or put in a request address must be free of the keys. */
function watch(tab) {
  const log = []
  tab.on('console', message => log.push(message.text() + JSON.stringify(message.location())))
  tab.on('request', request => log.push(request.url().replace(/#.*/, '')))
  return async () => {
    const page = await tab.evaluate(() => {
      const { shadowRoot } = document.querySelector('#operator')
      return document.body.innerHTML + shadowRoot.innerHTML + [...shadowRoot.querySelectorAll('input')].map(input => input.value) +
        JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })
    })
    for (const live of services) assert(!(log.join() + page).includes(keyOf(live)))
  }
}

try {
  let [live] = services
  const output = await session.output()
  const tab = await session.desk()
  const clean = watch(tab)
  await says(tab.locator('#link'), 'サービスに接続中')
  await says(tab.locator('#missing'), '未接続：発話の停止、モード切替、カメラ、マイク')
  assert.equal(await tab.getByText('発話を停止').count(), 0)
  await tab.getByText('URL をコピー').waitFor()
  assert.equal(await tab.locator('#url').inputValue(), live.output)
  for (const path of ['operator/panel.js', 'operator/logic.js', 'operator/operator.css']) {
    assert.equal((await fetch(live.output + path)).status, 404)
  }
  assert.equal(await output.locator('#operator').count(), 0)
  pass('操作画面だけに部品と出力 URL を出し、未接続の機能を明示する')

  assert.equal(await choose(tab, model), '')
  await drawn(output, live)
  const home = await read(output)
  // Keyboard only: focus the first field, type, move with Tab, submit with Enter.
  await tab.getByLabel('横位置（%）').focus()
  await tab.keyboard.press('ControlOrMeta+A')
  await tab.keyboard.type('12.5')
  await tab.keyboard.press('Tab')
  await tab.keyboard.press('ArrowDown')
  await tab.keyboard.press('Tab')
  await tab.keyboard.press('ControlOrMeta+A')
  await tab.keyboard.type('50')
  // A state that arrives meanwhile, here from the mouth control, leaves the unsent values alone.
  assert.equal(await session.post('/manual', { modelId: live.snapshot().actor.model.id, part: 'mouth', value: 1 }), 204)
  await drawn(tab, live)
  assert.deepEqual(await placementOf(tab), ['12.5', '-1', '50'])
  await tab.keyboard.press('Enter')
  await says(tab.locator('#scene-status'), '反映して保存しました。')
  const target = { x: 0.125, y: -0.01, scale: 0.5 }
  assert.deepEqual(sceneOf(live), target)
  assert.deepEqual(JSON.parse(await stored(tab)), { version: 1, placement: target })
  const order = []
  await tab.getByLabel('横位置（%）').focus()
  for (let i = 0; i < 6; i++) {
    order.push(await focused(tab))
    await tab.keyboard.press('Tab')
  }
  assert.deepEqual(order, ['x', 'y', 'scale', '反映して保存', '初期位置に戻す', 'url'])
  pass('キーボードだけで編集・反映・保存し、編集中の通知で入力を失わない')

  // The output is 640 by 640: 320 wide, its middle 80 to the right and 6.4 up from the middle of the screen.
  await drawn(output, live)
  const placed = await output.locator('canvas').boundingBox()
  assert.deepEqual([placed.x, placed.width, placed.height], [240, 320, 320])
  assert(Math.abs(placed.y - 153.6) < 0.1)
  const small = await read(output)
  assert.deepEqual([small.width, small.height], [320, 320])
  assert.notEqual(small.digest, home.digest)
  pass('位置・倍率・口の指定が出力の画素と配置に反映される')

  await tab.locator('#scale').fill('401')
  await tab.locator('#x').fill('')
  await tab.keyboard.press('Enter')
  assert.equal(await tab.locator('#x').getAttribute('aria-invalid'), 'true')
  await says(tab.locator('#scale-error'), '10～400')
  assert.equal(await focused(tab), 'x')
  assert.deepEqual(sceneOf(live), target)
  await tab.screenshot({ path: dir + '/invalid.png', fullPage: true })
  pass('範囲外と空欄を送らず、最初の誤りへ移動する')

  await tab.locator('#scale').fill('50')
  for (const status of [500, 204]) {
    // Typing clears the last result, so the text below belongs to this try.
    await tab.locator('#x').fill('20')
    assert.equal(await tab.locator('#scene-status').textContent(), '')
    // 204 without the matching state is no success either.
    await tab.route('**/scene', route => route.fulfill({ status }))
    await tab.locator('#scale').press('Enter')
    await says(tab.locator('#scene-status'), '反映を確認できません。保存していません。')
    await tab.unroute('**/scene')
  }
  assert.equal((await placementOf(tab))[0], '20')
  assert.deepEqual(JSON.parse(await stored(tab)).placement, target)
  assert.deepEqual(sceneOf(live), target)
  pass('拒否された変更と、受理されても状態に現れない変更を成功と表示しない')

  await tab.evaluate(() => {
    window.write = Storage.prototype.setItem
    Storage.prototype.setItem = () => { throw new DOMException('', 'QuotaExceededError') }
  })
  await tab.locator('#x').press('Enter')
  await says(tab.locator('#scene-status'), '反映しましたが、保存できません。')
  assert.equal(sceneOf(live).x, 0.2)
  await tab.evaluate(() => { Storage.prototype.setItem = window.write })
  await tab.locator('#x').fill('12.5')
  await tab.keyboard.press('Enter')
  await says(tab.locator('#scene-status'), '反映して保存しました。')
  pass('保存だけの失敗を反映の成功と分けて示す')

  await tab.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text } } }) })
  await tab.getByText('URL をコピー').click()
  await says(tab.locator('#url-status'), 'コピーしました。')
  assert.equal(await tab.evaluate(() => window.copied), live.output)
  await tab.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new DOMException('', 'NotAllowedError')) })
  await tab.getByText('URL をコピー').click()
  await says(tab.locator('#url-status'), 'コピーできません。')
  assert.equal(await tab.evaluate(() => {
    const field = document.querySelector('#operator').shadowRoot.activeElement
    return field.value.slice(field.selectionStart, field.selectionEnd)
  }), live.output)
  pass('出力 URL だけをコピーし、できなければ選択して手動コピーへ移る')

  // Restart on the same ports. The page left open must change nothing with its old key.
  live.close()
  await says(tab.locator('#link'), '再接続を待っています')
  assert(await tab.getByText('反映して保存', { exact: true }).isDisabled())
  live = await start(...ports)
  services.push(live)
  await says(tab.locator('#link'), 'サービスが再起動しました。')
  assert(await tab.getByText('反映して保存', { exact: true }).isDisabled())
  assert.deepEqual(sceneOf(live), { x: 0, y: 0, scale: 1 })
  await clean()
  // The new address differs only behind the #.
  await tab.goto(live.control)
  await says(tab.locator('#scene-status'), '前回の位置と倍率を復元しました。')
  assert.deepEqual(sceneOf(live), target)
  assert.equal(await tab.getByText('反映して保存', { exact: true }).isDisabled(), false)
  assert.equal(await choose(tab, model), '')
  await until(output, id => document.querySelector('canvas')?.dataset.model === id, live.snapshot().actor.model.id, 20000)
  const box = await output.locator('canvas').boundingBox()
  assert.deepEqual([box.x, box.width], [240, 320])
  await tab.screenshot({ path: dir + '/restored.png', fullPage: true })
  pass('再起動後の古い画面は変更せず、同じタブで新しい URL を開くと前回の配置を出力まで復元する')

  const scene = (await fetch(new URL('/scene', live.control), { method: 'POST',
    headers: { Origin: new URL(live.control).origin, 'X-Control-Key': keyOf(live) }, body: JSON.stringify({ x: 0.3, y: 0, scale: 1 }) })).status
  assert.equal(scene, 204)
  await tab.reload()
  await says(tab.locator('#link'), 'サービスに接続中')
  assert.deepEqual(await placementOf(tab), ['30', '0', '100'])
  assert.equal(sceneOf(live).x, 0.3)
  await tab.getByText('初期位置に戻す').click()
  await says(tab.locator('#scene-status'), '反映して保存しました。')
  assert.deepEqual(JSON.parse(await stored(tab)).placement, { x: 0, y: 0, scale: 1 })
  assert.equal(await tab.locator('#notice').innerText(), '')
  await clean()
  pass('実行中のサービスの値を保存値で上書きせず、初期位置も保存する')

  for (const text of ['{', '{"x":0.5,"y":0,"scale":1}', '{"version":1,"placement":{"x":9,"y":0,"scale":1}}', null]) {
    const other = await session.page(live.control, { init: `(${text => {
      if (text === null) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('', 'SecurityError') } })
      else if (!localStorage.getItem('soullive.operator')) localStorage.setItem('soullive.operator', text)
    }})(${JSON.stringify(text)})` })
    await says(other.locator('#link'), 'サービスに接続中')
    await says(other.locator('#scene-status'), text === null ? '設定を保存できません' : '保存された設定を読めない')
    assert.deepEqual(await placementOf(other), ['0', '0', '100'])
    if (text !== null) assert.equal(await stored(other), text)
    await other.context().close()
  }
  pass('破損・旧形式・範囲外の保存を使わず、保存できない環境でも開ける')

  const wrong = await session.page('about:blank')
  let address
  await wrong.route('**/output-url', route => route.fulfill({ body: address }))
  for (address of [live.control, live.output + '#' + keyOf(live), live.output + '?key=' + keyOf(live)]) {
    await wrong.goto('about:blank')
    await wrong.goto(live.control)
    await says(wrong.locator('#url-status'), '出力 URL を取得できません。')
    assert.equal(await wrong.locator('#url').inputValue(), '')
  }
  await wrong.unroute('**/output-url')
  await wrong.getByText('URL を再取得').click()
  await wrong.getByText('URL をコピー').waitFor()
  assert.equal(await wrong.locator('#url').inputValue(), live.output)
  pass('操作用 URL やキー付きの URL を出力 URL として表示せず、再取得で回復する')

  assert.deepEqual(session.errors, [])
  await writeFile(dir + '/result.json', JSON.stringify({ browser: session.browser.version(), passed }, null, 2) + '\n')
} finally {
  await session.close()
  for (const live of services) live.close()
}
