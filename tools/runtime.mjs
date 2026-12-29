import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const base = 'https://raw.githubusercontent.com/geekjapan/AIVTuber/b8911d8d07902617967ee93a5acd3707015d3e9d/vendor/nicxlive/'
const hashes = {
  LICENSE: '67b9e131c694cb3af3dc7d055b951c11ff71a9273d668431e7d2600b7764767c',
  'nicxlive.js': 'd58d03b95009e325d838bca9f47b3c375792e3d6586d9bfc75cdaf29d8e9ebe0',
  'nicxlive.wasm': '3d64ab50dd1ac9f3926302837270e7fa029d338d39869e63e50370ce906388f7',
  'webgl_backend.js': '370dee27111a6b61c3fb50bdfa4f9ad49cf4e07f3de281e94740785b12856233'
}

const check = process.argv[2] === '--check'
const local = check ? '.runtime' : process.argv[2]
if (!check) await mkdir('.runtime', { recursive: true })
for (const [name, hash] of Object.entries(hashes)) {
  const data = local ? await readFile(join(local, name)) : await fetch(base + name).then(async response => {
    if (!response.ok) throw Error(name + ' HTTP ' + response.status)
    return new Uint8Array(await response.arrayBuffer())
  })
  if (createHash('sha256').update(data).digest('hex') !== hash) throw Error(name + ' SHA-256 不一致')
  if (!check) {
    await writeFile(join('.runtime', name), data)
    console.log(hash, name)
  }
}
