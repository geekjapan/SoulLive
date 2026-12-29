// npx playwright install chromium --no-shell && npm run build && node src/operator/verify.mjs DIRECTORY MODEL
// MODEL is an INP or INX for the check beside the existing mouth control. .runtime must be installed.
// The headless shell cannot refuse a camera, so this needs the full Chromium build.
// Drives the panel in Chromium. "synthetic" uses the small service below for placement, mode and stop.
// "product" mounts the panel in the real control page without changing it. No physical device is opened.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { start } from '../../dist/src/server.js'

const [dir, model] = process.argv.slice(2)
if (!dir || !model) throw Error('node src/operator/verify.mjs DIRECTORY MODEL')
await mkdir(dir, { recursive: true })
const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
const assets = {
  '/contract.js': ['dist/src/contract.js', 'text/javascript'],
  '/control.css': ['web/control.css', 'text/css'],
  '/operator/logic.js': ['dist/src/operator/logic.js', 'text/javascript'],
  '/operator/panel.js': ['dist/src/operator/panel.js', 'text/javascript'],
  '/operator/operator.css': ['web/operator/operator.css', 'text/css']
}
const page = '<!doctype html><html lang="ja"><meta charset="utf-8"><title>操作部品の試験</title>' +
  '<link rel="stylesheet" href="/control.css"><main><section class="panel" id="operator"></section></main>' +
  '<script type="module" src="/harness.js"></script></html>'
const harness = `
import { mountOperator, follow } from '/operator/panel.js'
const key = location.hash.slice(1)
async function post(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'X-Control-Key': key }, body: JSON.stringify(body) })
  if (response.status === 403) return 'forbidden'
  if (!response.ok) throw Error('failed at ' + location.href)
  return 'ok'
}
const open = constraints => async () => {
  const stream = await navigator.mediaDevices.getUserMedia(constraints)
  const [track] = stream.getTracks()
  window.track = track
  track.onended = () => operator.device(track.kind === 'video' ? 'camera' : 'microphone', 'ended')
}
const operator = window.operator = mountOperator(document.querySelector('#operator'), {
  outputUrl: async () => (await fetch('/output-url')).text(),
  applyScene: placement => post('/scene', placement),
  setMode: mode => post('/mode', { mode }),
  stop: () => post('/stop', {}),
  devices: { camera: open({ video: true }), microphone: open({ audio: true }) }
})
follow(new EventSource('/events'), operator)
`

async function service(key, port = 0) {
  const state = { version: 1, sessionId: crypto.randomUUID(), revision: 0, atMs: 0,
    scene: { id: 'default', x: 0, y: 0, scale: 1 }, actor: null }
  const clients = new Set()
  const send = client => client.write('retry: 200\ndata: ' + JSON.stringify(state) + '\n\n')
  const live = { state, urls: [], behavior: 'accept', outputUrl: 'http://127.0.0.1:17616/' }
  live.push = () => { state.revision++; clients.forEach(send) }
  live.drop = () => clients.forEach(client => client.destroy())
  const server = createServer(async (req, res) => {
    live.urls.push(req.url)
    if (live.refuse) return void req.socket.destroy()
    res.setHeader('Content-Security-Policy', csp)
    const reply = (type, data) => void res.writeHead(200, { 'Content-Type': type }).end(data)
    if (req.method === 'POST') {
      let text = ''
      for await (const chunk of req) text += chunk
      if (req.headers['x-control-key'] !== key) return void res.writeHead(403).end()
      if (live.behavior === 'reject') return void res.writeHead(500).end()
      if (req.url === '/scene' && live.behavior === 'accept') {
        Object.assign(state.scene, JSON.parse(text))
        live.push()
      }
      return void res.writeHead(204).end()
    }
    if (req.url === '/') return reply('text/html', page)
    if (req.url === '/harness.js') return reply('text/javascript', harness)
    if (req.url === '/output-url') return reply('text/plain', live.outputUrl)
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      clients.add(res)
      res.on('close', () => clients.delete(res))
      return send(res)
    }
    const asset = assets[req.url]
    if (!asset) return void res.writeHead(404).end()
    reply(asset[1], await readFile(asset[0]))
  })
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  live.port = server.address().port
  live.origin = 'http://127.0.0.1:' + live.port
  live.control = live.origin + '/#' + key
  live.close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
  return live
}

const results = []
const pass = (scenario, check) => { results.push({ scenario, check }); console.log(scenario + ': ' + check) }
const until = (locator, text) => locator.filter({ hasText: text }).waitFor({ timeout: 9000 })
const placementOf = async tab => [
  await tab.locator('#x').inputValue(), await tab.locator('#y').inputValue(), await tab.locator('#scale').inputValue()]
const stored = tab => tab.evaluate(() => localStorage.getItem('soullive.operator'))

async function permit(tab, name, setting) {
  const { targetInfo } = await (await tab.context().newCDPSession(tab)).send('Target.getTargetInfo')
  const session = await tab.context().browser().newBrowserCDPSession()
  await session.send('Browser.setPermission',
    { permission: { name }, setting, origin: new URL(tab.url()).origin, browserContextId: targetInfo.browserContextId })
}

/** Everything the page wrote, showed, stored or put in a request address must be free of the keys. */
function watch(tab) {
  const log = []
  tab.on('console', message => log.push(message.text() + JSON.stringify(message.location())))
  tab.on('pageerror', error => log.push('pageerror ' + error.message))
  tab.on('request', request => log.push(request.url().replace(/#.*/, '')))
  return async (...keys) => {
    const page = await tab.evaluate(() => {
      const { shadowRoot } = document.querySelector('#operator')
      return shadowRoot.innerHTML + [...shadowRoot.querySelectorAll('input')].map(input => input.value) +
        JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })
    })
    for (const key of keys) assert(!(log.join() + page).includes(key))
    assert(!log.some(line => line.startsWith('pageerror')), log.join('\n'))
  }
}

async function placement(browser) {
  const name = 'synthetic/placement'
  const context = await browser.newContext({ viewport: { width: 600, height: 1000 } })
  let live = await service('synthetic-key-1')
  let tab = await context.newPage()
  let clean = watch(tab)
  await tab.goto(live.control)
  await until(tab.locator('#link'), 'サービスに接続中')
  assert.equal(await tab.locator('#missing').count(), 0)

  // Keyboard only: focus the first field, type, move with Tab, submit with Enter.
  await tab.getByLabel('横位置（%）').focus()
  await tab.keyboard.press('ControlOrMeta+A')
  await tab.keyboard.type('12.5')
  await tab.keyboard.press('Tab')
  await tab.keyboard.press('ArrowDown')
  await tab.keyboard.press('Tab')
  await tab.keyboard.press('ControlOrMeta+A')
  await tab.keyboard.type('150')
  live.push()
  await tab.waitForTimeout(100)
  assert.deepEqual(await placementOf(tab), ['12.5', '-1', '150'])
  await tab.keyboard.press('Enter')
  await until(tab.locator('#scene-status'), '反映して保存しました。')
  const target = { x: 0.125, y: -0.01, scale: 1.5 }
  assert.deepEqual(live.state.scene, { id: 'default', ...target })
  assert.deepEqual(JSON.parse(await stored(tab)), { version: 1, placement: target })
  const order = []
  await tab.getByLabel('横位置（%）').focus()
  for (let i = 0; i < 6; i++) {
    order.push(await tab.evaluate(() => document.querySelector('#operator').shadowRoot.activeElement?.textContent || document.querySelector('#operator').shadowRoot.activeElement?.id))
    await tab.keyboard.press('Tab')
  }
  assert.deepEqual(order, ['x', 'y', 'scale', '反映して保存', '初期位置に戻す', 'url'])
  pass(name, 'キーボードだけで編集・反映・保存し、編集中の通知で入力を失わない')

  await tab.locator('#scale').fill('401')
  await tab.locator('#x').fill('')
  await tab.keyboard.press('Enter')
  assert.equal(await tab.locator('#x').getAttribute('aria-invalid'), 'true')
  await until(tab.locator('#scale-error'), '10～400')
  assert.equal(await tab.evaluate(() => document.querySelector('#operator').shadowRoot.activeElement.id), 'x')
  assert.deepEqual(live.state.scene, { id: 'default', ...target })
  await tab.screenshot({ path: dir + '/invalid.png' })
  pass(name, '範囲外と空欄を送らず、最初の誤りへ移動する')

  await tab.locator('#x').fill('20')
  await tab.locator('#scale').fill('150')
  live.behavior = 'reject'
  await tab.keyboard.press('Enter')
  await until(tab.locator('#scene-status'), '反映を確認できません。保存していません。')
  live.behavior = 'silent'
  await tab.locator('#scale').press('Enter')
  await until(tab.locator('#scene-status'), '反映しています。')
  await until(tab.locator('#scene-status'), '反映を確認できません。保存していません。')
  assert.equal((await placementOf(tab))[0], '20')
  assert.deepEqual(JSON.parse(await stored(tab)).placement, target)
  live.behavior = 'accept'
  pass(name, '拒否された変更と、受理されても状態に現れない変更を成功と表示しない')

  live.refuse = true
  live.drop()
  await until(tab.locator('#link'), '再接続を待っています')
  assert(await tab.getByText('反映して保存', { exact: true }).isDisabled())
  live.refuse = false
  await until(tab.locator('#link'), 'サービスに接続中')
  assert.equal((await placementOf(tab))[0], '20')
  pass(name, '切断中は反映を止め、同じサービスへの再接続後も編集を保つ')

  await tab.reload()
  await until(tab.locator('#link'), 'サービスに接続中')
  assert.deepEqual(await placementOf(tab), ['12.5', '-1', '150'])
  const { port } = live
  await live.close()
  live = await service('synthetic-key-2', port)
  await until(tab.locator('#link'), '新しい操作用 URL')
  assert(await tab.getByText('反映して保存', { exact: true }).isDisabled())
  await tab.getByText('発話を停止').click()
  await until(tab.locator('#live-status'), '新しい操作用 URL')
  assert.deepEqual(live.state.scene, { id: 'default', x: 0, y: 0, scale: 1 })
  await clean('synthetic-key-1', 'synthetic-key-2')
  await tab.close()
  tab = await context.newPage()
  clean = watch(tab)
  await tab.goto(live.control)
  await until(tab.locator('#scene-status'), '前回の位置と倍率を復元しました。')
  assert.deepEqual(live.state.scene, { id: 'default', ...target })
  await tab.screenshot({ path: dir + '/restored.png' })
  pass(name, 'サービス再起動後の古い画面は変更せず、新しい URL の画面が前回の設定を復元する')

  Object.assign(live.state.scene, { x: 0.3 })
  await tab.reload()
  await until(tab.locator('#link'), 'サービスに接続中')
  assert.deepEqual(await placementOf(tab), ['30', '-1', '150'])
  assert.equal(live.state.scene.x, 0.3)
  await tab.getByText('初期位置に戻す').click()
  await until(tab.locator('#scene-status'), '反映して保存しました。')
  assert.deepEqual(JSON.parse(await stored(tab)).placement, { x: 0, y: 0, scale: 1 })
  pass(name, '実行中のサービスの値を保存値で上書きせず、初期位置も保存する')

  await tab.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('', 'QuotaExceededError') } })
  await tab.locator('#x').fill('5')
  await tab.keyboard.press('Enter')
  await until(tab.locator('#scene-status'), '反映しましたが、保存できません。')
  assert.equal(live.state.scene.x, 0.05)
  pass(name, '保存だけの失敗を反映の成功と分けて示す')

  await tab.getByText('追跡', { exact: true }).click()
  await until(tab.locator('#live-status'), '追跡への切替の要求を受け付けました。')
  assert.equal(await tab.locator('[aria-pressed=true]').count(), 0)
  await tab.evaluate(() => operator.mode('tracking'))
  assert.equal(await tab.locator('[aria-pressed=true]').innerText(), '追跡')
  await tab.getByText('発話を停止').click()
  await until(tab.locator('#live-status'), '停止の要求を受け付けました。')
  live.behavior = 'reject'
  await tab.getByText('発話を停止').click()
  await until(tab.locator('#live-status'), '停止を確認できません。')
  pass(name, 'モードは通知された値だけを選択中にし、停止は受付と失敗を分ける')
  await clean('synthetic-key-1', 'synthetic-key-2')
  await context.close()
  await live.close()
}

async function storage(browser) {
  const name = 'synthetic/storage'
  const live = await service('synthetic-key-3')
  for (const text of ['{', '{"x":0.5,"y":0,"scale":1}', '{"version":1,"placement":{"x":9,"y":0,"scale":1}}']) {
    const context = await browser.newContext()
    await context.addInitScript(value => {
      if (!localStorage.getItem('soullive.operator')) localStorage.setItem('soullive.operator', value)
    }, text)
    const tab = await context.newPage()
    await tab.goto(live.control)
    await until(tab.locator('#link'), 'サービスに接続中')
    await until(tab.locator('#scene-status'), '保存された設定を読めない')
    assert.deepEqual(await placementOf(tab), ['0', '0', '100'])
    assert.equal(await stored(tab), text)
    await context.close()
  }
  pass(name, '破損・旧形式・範囲外の保存を使わず、初期位置で操作を続ける')
  const context = await browser.newContext()
  await context.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('', 'SecurityError') } })
  })
  const tab = await context.newPage()
  await tab.goto(live.control)
  await until(tab.locator('#link'), 'サービスに接続中')
  await until(tab.locator('#scene-status'), '設定を保存できません')
  await tab.locator('#x').fill('7')
  await tab.keyboard.press('Enter')
  await until(tab.locator('#scene-status'), '反映しましたが、保存できません。')
  pass(name, '保存領域が使えなくても反映できる')
  await context.close()
  await live.close()
}

async function outputAddress(browser) {
  const name = 'synthetic/url'
  const key = 'synthetic-key-4'
  const live = await service(key)
  const context = await browser.newContext()
  const tab = await context.newPage()
  const clean = watch(tab)
  for (const url of [live.control, 'http://127.0.0.1:17616/#' + key, 'http://127.0.0.1:17616/?key=' + key]) {
    live.outputUrl = url
    await tab.goto('about:blank')
    await tab.goto(live.control)
    await until(tab.locator('#url-status'), '出力 URL を取得できません。')
    assert.equal(await tab.locator('#url').inputValue(), '')
  }
  live.outputUrl = 'http://127.0.0.1:17616/'
  await tab.getByText('URL を再取得').click()
  await tab.getByText('URL をコピー').waitFor()
  await clean(key)
  pass(name, '操作 URL やキー付きの URL を表示せず、再取得で回復する')
  await context.close()
  await live.close()
}

async function product(browser) {
  const name = 'product'
  const context = await browser.newContext({ viewport: { width: 1080, height: 1100 } })
  let live = await start(0, 0)
  const { origin, port } = new URL(live.control)
  const key = new URL(live.control).hash.slice(1)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  await context.route('**/operator/*', async route => {
    const [path, contentType] = assets[new URL(route.request().url()).pathname]
    await route.fulfill({ body: await readFile(path, 'utf8'), contentType })
  })
  async function open() {
    const tab = await context.newPage()
    const clean = watch(tab)
    await tab.goto(live.control)
    await tab.evaluate(async () => {
      const { mountOperator, follow } = await import('/operator/panel.js')
      const host = document.createElement('section')
      host.id = 'operator'
      document.querySelector('.panel').append(host)
      const operator = mountOperator(host, { outputUrl: async () => (await fetch('/output-url')).text() })
      follow(new EventSource('/events'), operator)
    })
    await until(tab.locator('#link'), 'サービスに接続中')
    return { tab, clean }
  }
  let { tab, clean } = await open()
  await until(tab.locator('#missing'), '未接続：位置と倍率の配信画面への反映、発話の停止、モード切替、カメラ、マイク')
  assert.equal(await tab.getByText('発話を停止').count(), 0)
  await tab.locator('#x').fill('25')
  await tab.keyboard.press('Enter')
  await until(tab.locator('#scene-status'), '保存しました。配信画面には反映していません。')
  await tab.getByText('URL をコピー').click()
  await until(tab.locator('#url-status'), 'コピーしました。')
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), live.output)
  await tab.screenshot({ path: dir + '/product.png' })
  pass(name, '実サービスの出力 URL だけをコピーし、未接続の機能を明示する')

  await permit(tab, 'clipboard-write', 'denied')
  await tab.getByText('URL をコピー').click()
  await until(tab.locator('#url-status'), 'コピーできません。')
  assert.equal(await tab.evaluate(() => {
    const field = document.querySelector('#operator').shadowRoot.activeElement
    return field.value.slice(field.selectionStart, field.selectionEnd)
  }), live.output)
  pass(name, '権限拒否でコピーに失敗したら URL を選択して手動コピーへ移る')

  // The existing manual control and the panel do not touch each other.
  await tab.locator('#file').setInputFiles(model)
  await tab.locator('canvas').waitFor({ timeout: 20000 })
  const posts = []
  tab.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname) })
  await tab.getByText('開く', { exact: true }).click()
  await tab.waitForFunction(() => Number(document.querySelector('canvas').dataset.revision) === 2)
  await tab.getByText('初期位置に戻す').click()
  await until(tab.locator('#scene-status'), '保存しました。配信画面には反映していません。')
  await tab.locator('#x').fill('25')
  await tab.keyboard.press('Enter')
  await tab.getByText('URL をコピー').click()
  await tab.waitForTimeout(200)
  assert.deepEqual(posts, ['/mouth'])
  assert.equal(await tab.locator('#notice').innerText(), '')
  await tab.screenshot({ path: dir + '/product-model.png' })
  pass(name, '既存の口操作が動き、部品の操作は既存の変更要求を送らない')

  live.close()
  await until(tab.locator('#link'), '再接続を待っています')
  live = await start(Number(port), 0)
  const next = new URL(live.control).hash.slice(1)
  await until(tab.locator('#link'), '新しい操作用 URL')
  await tab.waitForFunction(url => document.querySelector('#operator').shadowRoot.querySelector('#url').value === url, live.output)
  await clean(key, next)
  ;({ tab, clean } = await open())
  assert.deepEqual(await placementOf(tab), ['25', '0', '100'])
  await clean(key, next)
  pass(name, '実サービスの切断・再起動を示し、新しい URL で開いた画面に保存値を戻す')
  await context.close()
  live.close()
}

async function devices(browser, fake) {
  const live = await service('synthetic-key-5')
  const context = await browser.newContext({ viewport: { width: 600, height: 1000 } })
  const tab = await context.newPage()
  const clean = watch(tab)
  await tab.goto(live.control)
  await until(tab.locator('#link'), 'サービスに接続中')
  if (!fake) {
    await permit(tab, 'camera', 'granted')
    await permit(tab, 'microphone', 'granted')
    await tab.getByText('カメラを開始').click()
    await until(tab.locator('#camera'), '機器が見つかりません')
    await tab.getByText('マイクを開始').click()
    await until(tab.locator('#microphone'), '機器が見つかりません')
    await tab.locator('#x').fill('3')
    await tab.keyboard.press('Enter')
    await until(tab.locator('#scene-status'), '反映して保存しました。')
    await tab.screenshot({ path: dir + '/no-device.png' })
    pass('devices/none', '機器なしを示し、位置の操作を続けられる')
  } else {
    const retry = tab.getByText('カメラを再試行')
    await permit(tab, 'camera', 'denied')
    await tab.getByText('カメラを開始').click()
    await until(tab.locator('#camera'), '使用が許可されていません')
    await permit(tab, 'camera', 'granted')
    await retry.click()
    await until(tab.locator('#camera'), '入力中')
    // Chromium ends the track by itself when the permission is taken back.
    await permit(tab, 'camera', 'denied')
    await until(tab.locator('#camera'), '接続が切れました')
    await tab.screenshot({ path: dir + '/device-lost.png' })
    await permit(tab, 'camera', 'granted')
    await retry.click()
    await until(tab.locator('#camera'), '入力中')
    pass('devices/fake', '権限拒否・切断から再試行で入力中へ戻る（ブラウザーの疑似カメラ）')
  }
  await clean('synthetic-key-5')
  await context.close()
  await live.close()
}

const plain = await chromium.launch({ channel: 'chromium', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
const fake = await chromium.launch({ channel: 'chromium', args: ['--use-fake-device-for-media-stream'] })
try {
  const outcomes = await Promise.allSettled([placement(plain), storage(plain), outputAddress(plain), product(plain),
    devices(plain, false), devices(fake, true)])
  const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason)
  failures.forEach(error => console.error(error))
  await writeFile(dir + '/result.json', JSON.stringify({
    time: new Date().toISOString(), node: process.version, browser: plain.version(),
    passed: results, failures: failures.map(String)
  }, null, 2) + '\n')
  if (failures.length) process.exitCode = 1
} finally {
  await Promise.all([plain.close(), fake.close()])
}
// A failed scenario leaves its service listening.
process.exit()
