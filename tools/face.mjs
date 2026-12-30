// Downloads MediaPipe's face model, or copies it from FILE. A file that differs from the pinned version is not written.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const url = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'
const hash = '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff'

const data = process.argv[2] ? await readFile(process.argv[2]) : await fetch(url).then(async response => {
  if (!response.ok) throw Error('face_landmarker.task HTTP ' + response.status)
  return new Uint8Array(await response.arrayBuffer())
})
if (createHash('sha256').update(data).digest('hex') !== hash) throw Error('face_landmarker.task SHA-256 不一致')
await mkdir('.runtime/face', { recursive: true })
await writeFile('.runtime/face/face_landmarker.task', data)
console.log(hash, '.runtime/face/face_landmarker.task')
