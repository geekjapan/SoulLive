import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { SpeechPacket } from '../src/contract.js'
import { connect } from '../src/live.js'
import { start } from '../src/server.js'
import { header } from './header.js'

/** A stand-in for chibi-runtime. The words it hears choose how its worker behaves. */
const llm = `
import { existsSync, writeFileSync } from 'node:fs'
const once = new URL('../crashed', import.meta.url)
export const load = async () => ({
  reply(card, messages) {
    const { content } = messages.at(-1)
    if (content === '一度だけ落ちる' && !existsSync(once)) {
      writeFileSync(once, '')
      process.exit(1)
    }
    if (content === '必ず落ちる') process.exit(1)
    while (content === '戻らない') {}
    const end = Date.now() + (content === '遅い' ? 300 : 0)
    while (Date.now() < end) {}
    return messages.length + '件目'
  }
})`
const asr = `export const load = async () => ({ recognize: samples => JSON.stringify({ sel: '音声' + samples.length }) })`

async function open(t: TestContext, timeoutMs?: number) {
  const runtime = await mkdtemp(join(tmpdir(), 'soullive-live-'))
  await mkdir(join(runtime, 'js'))
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ name: 'chibi-runtime', version: '0.6.0' }))
  await writeFile(join(runtime, 'js/llm.mjs'), llm)
  await writeFile(join(runtime, 'js/asr.mjs'), asr)
  const live = await start(0, 0)
  const joined = connect(live, { runtime, models: runtime, ...timeoutMs && { timeoutMs } })
  t.after(async () => {
    joined.close()
    live.close()
    await rm(runtime, { recursive: true })
  })
  const { origin, hash } = new URL(live.control)
  const headers = { Origin: origin, 'X-Control-Key': hash.slice(1) }
  const post = (path: string, body: object | Uint8Array, auth: Record<string, string> = headers) => fetch(new URL(path, origin),
    { method: 'POST', headers: auth, body: body instanceof Uint8Array ? body as BodyInit : JSON.stringify(body) })
  const talk = async (text: string) => (await post('/talk', { text })).json()
  const speech: SpeechPacket[] = []
  live.onSpeech(packet => { speech.push(packet) })
  return { ...joined, live, origin, runtime, headers, post, talk, speech }
}

test('操作側だけから会話し、返答を発話として1件ずつ発行する', async t => {
  const { live, origin, headers, post, talk, speech } = await open(t)
  const first = await talk(' こんにちは ')
  assert.deepEqual([first.status, first.heard, first.reply.text, first.reply.source], ['replied', 'こんにちは', '1件目', 'ai'])
  const heard = await (await post('/hear', new Uint8Array(Int16Array.of(1, -2, 3).buffer))).json()
  assert.deepEqual([heard.heard, heard.reply.text], ['音声3', '3件目'])
  const said = await (await post('/say', { text: '手動です' })).json()
  assert.equal(said.source, 'manual')
  assert.deepEqual(speech.map(({ kind, seq }) => kind + seq), ['start1', 'end2', 'start3', 'end4', 'start5', 'end6'])
  assert.deepEqual(speech.filter(packet => packet.kind === 'start').map(packet => packet.caption), ['1件目', '3件目', '手動です'])

  for (const path of ['/talk', '/hear', '/say', '/stop']) {
    assert.equal((await post(path, { text: 'x' }, { ...headers, 'X-Control-Key': 'x' })).status, 403)
    assert.equal((await post(new URL(path, live.output).href, { text: 'x' })).status, 405)
    assert.equal((await fetch(origin + path)).status, 404)
  }
  assert.equal((await post('/talk', { text: 'あ'.repeat(2000) })).status, 413)
  assert.equal((await post('/hear', new Uint8Array(640002))).status, 413)
  for (const [path, body] of [['/talk', {}], ['/say', { text: ' ' }], ['/say', { text: 1 }], ['/hear', new Uint8Array(3)]] as const) {
    assert.equal((await post(path, body)).status, 400)
  }
  assert.equal(speech.length, 6)
  for (const path of ['talk.js', 'capture.js', 'conversation/audio.js']) {
    assert.equal((await fetch(`${origin}/${path}`)).status, 200)
    assert.equal((await fetch(live.output + path)).status, 404)
  }
})

test('worker が落ちても同じセッションと履歴のまま作り直し、次の発話へ続ける', async t => {
  const { live, conversation, talk, speech } = await open(t)
  await talk('こんにちは')
  const { sessionId } = live.snapshot()
  // The request that ended the worker is asked again. The count shows that the history went with it.
  const again = await talk('一度だけ落ちる')
  assert.deepEqual([again.status, again.reply.text, again.reply.sessionId], ['replied', '3件目', sessionId])
  assert.equal((await talk('続き')).reply.text, '5件目')
  assert.equal(conversation.history().length, 6)
  assert.equal(live.snapshot().sessionId, sessionId)
  assert.equal(speech.filter(({ kind }) => kind === 'start').length, 3)
})

test('作り直せない間も手動の発話と操作が続き、直れば履歴ごと会話に戻る', async t => {
  const { live, runtime, conversation, post, talk, speech } = await open(t)
  await talk('こんにちは')
  assert.deepEqual(await talk('必ず落ちる'), { status: 'disconnected', reason: 'failed' })
  await rename(join(runtime, 'package.json'), join(runtime, 'away'))
  for (let i = 0; i < 2; i++) assert.deepEqual(await talk('聞こえる？'), { status: 'disconnected', reason: 'failed' })

  assert.equal((await (await post('/say', { text: '手動で続けます' })).json()).text, '手動で続けます')
  const bytes = header()
  const { modelId } = await (await post('/model/inx', bytes)).json()
  assert.equal((await post('/model/commit', { modelId })).status, 204)
  assert.equal((await post('/manual', { modelId, part: 'mouth', value: 1 })).status, 204)
  assert.equal(live.snapshot().actor?.pose.mouth?.value, 1)
  assert.deepEqual(speech.map(({ kind }) => kind), ['start', 'end', 'start', 'end'])

  await rename(join(runtime, 'away'), join(runtime, 'package.json'))
  assert.equal((await talk('戻った？')).reply.text, '3件目')
  assert.deepEqual(conversation.history().map(({ content }) => content), ['こんにちは', '1件目', '戻った？', '3件目'])
})

test('時間切れでは止まらない推論を捨てて、次の発話に答える', async t => {
  const { talk } = await open(t, 500)
  await talk('こんにちは')
  assert.deepEqual(await talk('戻らない'), { status: 'disconnected', reason: 'timeout' })
  assert.equal((await talk('次')).reply.text, '3件目')
})

test('停止で返答待ちを捨て、次の世代だけを通す', async t => {
  const { live, post, talk, speech } = await open(t)
  await talk('こんにちは')
  const pending = [talk('遅い'), talk('その次')]
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await post('/stop', {})).status, 204)
  assert.deepEqual(await Promise.all(pending), Array(2).fill({ status: 'dropped', reason: 'stale' }))
  assert.equal(live.snapshot().speech.epoch, 1)
  const next = await talk('続き')
  assert.deepEqual([next.reply.epoch, next.reply.text], [1, '3件目'])
  assert.deepEqual(speech.map(({ kind, epoch }) => kind + epoch), ['start0', 'end0', 'cancelAll1', 'start1', 'end1'])
})
