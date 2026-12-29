// Downloads the speech and language models, or copies them from DIRECTORY. The runtime's catalog pins each file's
// Hugging Face revision, size and SHA-256, and a file that differs is not written.
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fetchModel, resolve } from 'chibi-runtime'

const from = process.argv[2] && pathToFileURL(process.argv[2]).href
for (const name of ['chibi-asr:int4', 'chibi-llm:int4', 'chibi-tts:int4', 'chibi-yomi:int4', 'chibi-yomi:words']) {
  const { entry, file } = resolve(name)
  const path = join('.runtime/chibi', entry.name, file.file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, await fetchModel(name, { cache: false, ...from && { base: from } }))
  console.log(file.sha256, path)
}
