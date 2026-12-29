import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { defaultScene, maxBytes, type Snapshot } from './contract.js'
import { inspect } from './model/inspect.js'

const shared = new Map([
  ['/view.js', 'dist/src/view.js'],
  ['/model/player.js', 'web/model/player.js'],
  ['/runtime/nicxlive.js', '.runtime/nicxlive.js'],
  ['/runtime/nicxlive.wasm', '.runtime/nicxlive.wasm'],
  ['/runtime/webgl_backend.js', '.runtime/webgl_backend.js'],
  ['/runtime/LICENSE', '.runtime/LICENSE'],
  ['/style.css', 'web/style.css']
])
const contentTypes: Record<string, string> = {
  html: 'text/html', js: 'text/javascript', css: 'text/css', wasm: 'application/wasm'
}

async function body(req: IncomingMessage, limit: number) {
  const length = Number(req.headers['content-length'])
  if (!Number.isInteger(length) || length <= 0 || length > limit) throw Error()
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

export async function start(controlPort = 17615, outputPort = 17616) {
  const key = randomBytes(32).toString('hex')
  const started = performance.now()
  const state: Snapshot = {
    version: 1, sessionId: randomUUID(), revision: 0, atMs: 0, scene: defaultScene, actor: null
  }
  let model: Buffer | undefined
  const clients = new Set<ServerResponse>()
  const packet = () => 'data: ' + JSON.stringify(state) + '\n\n'

  async function listen(port: number, control: boolean) {
    const routes = new Map(shared)
    routes.set('/', control ? 'web/control.html' : 'web/output.html')
    if (control) {
      routes.set('/control.js', 'dist/src/control.js')
      routes.set('/control.css', 'web/control.css')
      routes.set('/contract.js', 'dist/src/contract.js')
      routes.set('/model/inspect.js', 'dist/src/model/inspect.js')
    }
    const server = createServer(async (req, res) => {
      const url = req.url ?? ''
      const fail = (status: number) => { res.writeHead(status).end() }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
      if (req.headers.host !== host) return fail(403)
      if (req.method === 'GET') {
        if (control && url === '/output-url') {
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end(output.url)
          return
        }
        if (url === '/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(packet())
          clients.add(res)
          res.on('close', () => clients.delete(res))
          return
        }
        if (model && state.actor && url === '/model/' + state.actor.model.id) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(model)
          return
        }
        const file = routes.get(url)
        if (!file) return fail(404)
        try {
          const data = await readFile(file)
          const mime = contentTypes[file.split('.').pop()!] ?? 'text/plain'
          res.writeHead(200, { 'Content-Type': mime }).end(data)
        } catch {
          fail(500)
        }
        return
      }
      if (!control || req.method !== 'POST') return fail(405)
      if (req.headers.origin !== 'http://' + host || req.headers['x-control-key'] !== key) return fail(403)
      try {
        if (url === '/model/inp' || url === '/model/inx') {
          const bytes = await body(req, maxBytes)
          const mouth = inspect(bytes)
          const digest = createHash('sha256').update(bytes).digest('hex')
          const format = url === '/model/inp' ? 'inp' : 'inx'
          state.actor = { model: { id: `sha256:${digest}`, format, mouth }, mouth: mouth.rest }
          model = bytes
        } else if (url === '/mouth') {
          const { modelId, value } = JSON.parse((await body(req, 256)).toString())
          if (!state.actor || modelId !== state.actor.model.id) return fail(409)
          const { min, max } = state.actor.model.mouth
          if (!Number.isFinite(value) || value < min || value > max) return fail(400)
          state.actor.mouth = value
        } else return fail(404)
      } catch {
        return fail(400)
      }
      state.revision++
      state.atMs = performance.now() - started
      for (const client of clients) {
        if (!client.write(packet())) client.destroy()
      }
      res.writeHead(204).end()
    })
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('起動できません。')
    const host = '127.0.0.1:' + address.port
    return { server, url: 'http://' + host + '/' }
  }

  const output = await listen(outputPort, false)
  try {
    const control = await listen(controlPort, true)
    return {
      control: control.url + '#' + key,
      output: output.url,
      close() {
        for (const { server } of [control, output]) {
          server.close()
          server.closeAllConnections()
        }
      }
    }
  } catch (error) {
    output.server.close()
    throw error
  }
}
