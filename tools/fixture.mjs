// Original layered artwork for a local Soul2D round trip. No downloaded textures.
import { chromium } from 'playwright'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'

const core = process.argv[2]
if (!core) throw Error('npm run fixture -- /path/to/soul2d-core')
await mkdir('.pilot', { recursive: true })
const dir = await mkdtemp(resolve('.pilot/orbit-'))
const browser = await chromium.launch({ chromiumSandbox: true })
const page = await browser.newPage()
const layers = await page.evaluate(() => {
  const parts = []
  const ink = '#20233e', snow = '#fff9ec', mint = '#4fe1ce'
  function part(name, x, y, w, h, paint) {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const c = canvas.getContext('2d')
    c.translate(w / 2, h / 2)
    c.lineJoin = 'round'
    function shape(path, fill, border = 0) {
      c.fillStyle = fill
      c.fill(path)
      if (border) {
        c.lineWidth = border
        c.strokeStyle = ink
        c.stroke(path)
      }
    }
    function oval(x, y, rx, ry, fill, border) {
      const p = new Path2D()
      p.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2)
      shape(p, fill, border)
    }
    paint(oval, (path, ...args) => shape(new Path2D(path), ...args))
    parts.push({ name, x, y, png: canvas.toDataURL().split(',')[1] })
  }
  part('coat', 0, 145, 290, 184, (oval, path) => {
    path('M-136 84 Q-129 -85 0 -85 Q129 -85 136 84Z', '#4268c8', 9)
    path('M-94 82 L-69 20 L-60 82 M94 82 L69 20 L60 82', ink)
    path('M-12 15 H12 V87 H-12Z', mint)
  })
  part('collar', 0, 108, 260, 96, oval => oval(0, 0, 122, 40, '#fb795a', 8))
  part('badge', 0, 154, 66, 66, (oval, path) => {
    oval(0, 0, 28, 28, '#ffd369', 6)
    path('M0 -22 Q3 -4 20 0 Q3 4 0 22 Q-3 4 -20 0 Q-3 -4 0 -22', ink)
  })
  for (const side of [-1, 1]) {
    part('ear' + side, side * 107, -144, 142, 170, (oval, path) => {
      path('M-63 72 Q-40 -72 0 -78 Q40 -72 63 72Z', '#4268c8', 9)
      path('M-38 48 Q0 -116 38 48Z', mint)
    })
  }
  part('helmet', 0, -36, 402, 328, oval => {
    oval(0, 0, 193, 156, '#4268c8', 10)
    oval(0, 10, 176, 136, snow, 7)
    oval(-42, -104, 32, 7, 'white')
  })
  for (const side of [-1, 1]) {
    part('receiver' + side, side * 181, -24, 70, 134, oval => {
      oval(0, 0, 29, 60, mint, 8)
      oval(side * 6, -10, 8, 28, snow)
    })
    part('cheek' + side, side * 105, 5, 76, 32, oval => oval(0, 0, 34, 13, '#ffa697'))
    part('eye' + side, side * 73, -39, 74, 96, oval => {
      oval(0, 0, 30, 43, ink)
      oval(2, 16, 22, 19, '#0c8586')
      oval(-7, -15, 11, 12, 'white')
      oval(12, 12, 5, 5, snow)
    })
  }
  part('mouth', 0, 24, 108, 84, (oval, path) => {
    path('M-48 -31 Q0 -22 48 -31 Q44 36 0 36 Q-44 36 -48 -31', '#562638', 7)
    oval(0, 16, 26, 14, '#ff8893')
    path('M-30 -25 Q0 -20 30 -25 L26 -13 Q0 -9 -26 -13Z', snow)
  })
  return parts
}).finally(() => browser.close())

const paths = []
for (const layer of layers) {
  const path = resolve(dir, layer.name + '.png')
  await writeFile(path, Buffer.from(layer.png, 'base64'))
  paths.push(path)
}
const child = spawn(core, [], { stdio: ['pipe', 'pipe', 'inherit'] })
const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
async function call(tool, args = {}) {
  child.stdin.write(JSON.stringify({ tool, arguments: args }) + '\n')
  const reply = JSON.parse((await replies.next()).value)
  if (!reply.succeeded) throw Error(tool + ' ' + JSON.stringify(reply.error))
  return reply.result
}
const path = resolve(dir, 'orbit.inx')
try {
  const { created } = await call('merge_images', { paths })
  const ids = {}
  for (const [i, { name, x, y }] of layers.entries()) {
    ids[name] = created[i]
    await call('node_transform', { id: ids[name], translation: [x, y, 0], zsort: -i })
  }
  const mouth = await call('parameter_create', { dimensions: 1, name: 'ParamMouthOpenY', min: [0, 0], max: [1, 0] })
  for (const index of [0, 1]) {
    const dy = index ? 0 : 37
    await call('binding_set_deform', {
      parameter: mouth.uuid, nodes: [ids.mouth], key: [index, 0],
      values: [0, dy, 0, -dy, 0, dy, 0, -dy]
    })
  }
  for (const [key, id] of [['L', ids['eye-1']], ['R', ids.eye1]]) {
    const blink = await call('parameter_create', { dimensions: 1, name: 'Blink' + key, min: [0, 0], max: [1, 0] })
    await call('binding_set_trs', { parameter: blink.uuid, nodes: [id], key: [1, 0], scale: [1, 0.08] })
  }
  await call('save', { path })
} finally {
  child.stdin.end()
}
const exportPath = resolve(dir, 'orbit.inp')
execFileSync(core, ['convert', path, exportPath], { stdio: 'inherit' })
console.log(exportPath)
