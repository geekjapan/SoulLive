import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'

/** What the next start of the service has to know about the output pages. */
export interface Kept {
  /** The highest number that was given to a page. A page keeps its number, so nobody else may get it. */
  last: number
  /** The output that may sound, or could not yet be shown to be silent. */
  holder?: { id: string, number: number }
}
/** Some output may sound, but the record does not tell which. No page has this id, so only a restart of the computer ends it. */
export const somebody = { id: 'somebody', number: 0 }

export interface Memory {
  /** Nothing when there is no record. One that makes no sense gives somebody. Throws when it could not be read. */
  load(): Kept | undefined
  /** Throws when it could not be written. What was kept before is then still there. */
  save(kept: Kept): void
}

/** One run of the computer. boot names it where the system does. upS is how long it had lasted. */
export interface Run { boot?: string, upS: number }

/**
 * What the system itself calls this run of the computer, or nothing when it does not tell. Asks only the system: no
 * network, no other rights, and always the same command at its fixed place.
 */
export function bootName(platform = process.platform, read = (path: string) => readFileSync(path, 'utf8'),
  run = (file: string, args: string[]) =>
    execFileSync(file, args, { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })) {
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
  try {
    const [name, form] =
      platform === 'linux' ? [read('/proc/sys/kernel/random/boot_id'), uuid] :
      platform === 'darwin' ? [run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']), uuid] :
      // When wininit.exe began. It runs in the kernel's session from the start of Windows to its end, and unlike the time
      // of the last start that Windows reports, this one stays as it was when somebody sets the clock.
      platform === 'win32' ? [run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance -ClassName Win32_Process -Filter "Name='wininit.exe'").CreationDate.ToFileTimeUtc()`]), /^\d{17,19}$/] :
      ['', uuid]
    return form.test(name.trim()) ? name.trim() : undefined
  } catch {
    return undefined
  }
}
/** Looks the name up once, because it cannot change while this process runs. */
function currentRun() {
  const boot = bootName()
  if (!boot) console.log('この PC では起動の識別子を取得できません。PC の再起動を見分けられない場合の手順は README の「声」にあります。')
  return (): Run => ({ ...boot && { boot }, upS: uptime() })
}
/** Whether the computer has certainly started again since. The time of day proves nothing, because it can be set. */
function restarted(then: Run | undefined, { boot, upS }: Run) {
  if (!then) return false
  return then.boot && boot ? then.boot !== boot : upS < then.upS
}

/** Reads what this or an earlier version wrote. Throws when it is something else. */
function parse(text: string): Kept & { run?: Run } {
  // The first version kept only the id. Its pages had other numbers.
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\s*$/.test(text)) return { last: 1, holder: { id: text.trim(), number: 1 } }
  const { last, holder, run } = JSON.parse(text)
  if (!Number.isInteger(last) || last < 0 || holder !== undefined && !(typeof holder?.id === 'string' && Number.isInteger(holder.number)) ||
      run !== undefined && !(Number.isFinite(run?.upS) && ['string', 'undefined'].includes(typeof run.boot))) throw Error('記録の形式が違います。')
  return { last, holder, run }
}

/**
 * Keeps it in a file. A failed write leaves the last one whole, because it goes to another file first. No browser
 * survives a restart of the computer, so the holder from before one is forgotten.
 */
export function fileMemory(path: string, run = currentRun()): Memory {
  return {
    load() {
      let text
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
      try {
        const { last, holder, run: then } = parse(text)
        return { last, ...holder && !restarted(then, run()) && { holder } }
      } catch (error) {
        console.error('音声の担当の記録が壊れています。', error)
        return { last: 0, holder: somebody }
      }
    },
    save(kept) {
      writeFileSync(path + '.new', JSON.stringify({ ...kept, run: run() }), { flush: true })
      renameSync(path + '.new', path)
    }
  }
}
