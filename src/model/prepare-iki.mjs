// Prepare local browser modules from the exact MIT distributions, never from the uploaded file.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const packages = join(process.argv[2] ?? 'node_modules', '@ikijs')
const target = 'dist/src/model'
async function checked(path, hash) {
  const bytes = await readFile(join(packages, path))
  if (createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw Error(path + ' の SHA-256 が一致しません。')
  }
  return bytes.toString()
}

const licenseHash = '37aa85d1101b357d8140be03cccc00db752bb5e07f4f651194d30bae2ca423f0'
const license = await checked('engine/LICENSE', licenseHash)
await checked('format/LICENSE', licenseHash)
const format = await checked('format/dist/index.mjs',
  'ffbe46ebf86ce2d975fae3ccd69eb7a359daa6d3749c778be7d98fff5962f25d')
const engine = await checked('engine/dist/index.mjs',
  '4ac2489a6915e20d879929bd495bd83e9c0c085c8c9cd3f86b1ba7feb34ea7e1')

await mkdir(target, { recursive: true })
const notice = '/*\n' + license + '*/\n'
// Keep default-src 'self'. The upstream fetch(data:) needs a broader connect-src.
const localEngine = engine
  .replaceAll('from "@ikijs/format"', 'from "./iki-format.js"')
  .replace('const blob = await (await fetch(source)).blob();', `
  const raw = atob(source.slice("data:image/png;base64,".length));
  const pixels = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) pixels[i] = raw.charCodeAt(i);
  const blob = new Blob([pixels], { type: "image/png" });`)
if (localEngine.includes('fetch(source)')) throw Error('Iki の画像デコーダーを確認してください。')
await writeFile(join(target, 'iki-format.js'), notice + format)
await writeFile(join(target, 'iki-engine.js'), notice + localEngine)
