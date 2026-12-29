import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'

/** What the next start of the service has to know about the output pages. */
export interface Kept {
  /** The highest number that was given to a page. A page keeps its number, so nobody else may get it. */
  last: number
  /** The output that may sound, or could not yet be shown to be silent. */
  holder?: { id: string, number: number }
}
export interface Memory {
  load(): Kept | undefined
  /** Throws when it could not be written. What was kept before is then still there. */
  save(kept: Kept): void
}

/** One run of the computer. boot names it where the system does. upS is how long it had lasted. */
export interface Run { boot?: string, upS: number }
function currentRun(): Run {
  const name = '/proc/sys/kernel/random/boot_id'
  return { ...existsSync(name) && { boot: readFileSync(name, 'utf8').trim() }, upS: uptime() }
}
/** Whether the computer has certainly started again since. The time of day proves nothing, because it can be set. */
function restarted(then: Run | undefined, { boot, upS }: Run) {
  if (!then) return false
  return then.boot && boot ? then.boot !== boot : upS < then.upS
}

/**
 * Keeps it in a file. A failed write leaves the last one whole, because it goes to another file first. No browser
 * survives a restart of the computer, so the holder from before one is forgotten.
 */
export function fileMemory(path: string, run = currentRun): Memory {
  return {
    load() {
      if (!existsSync(path)) return undefined
      const text = readFileSync(path, 'utf8')
      // The first version kept only the id. Its pages had other numbers.
      let kept: Kept & { run?: Run } = { last: 1, holder: { id: text.trim(), number: 1 } }
      try {
        const { last, holder, run } = JSON.parse(text)
        if (Number.isInteger(last) && (!holder || typeof holder.id === 'string' && Number.isInteger(holder.number))) {
          kept = { last, holder, run }
        }
      } catch {}
      const { last, holder } = kept
      return { last, ...holder && !restarted(kept.run, run()) && { holder } }
    },
    save(kept) {
      writeFileSync(path + '.new', JSON.stringify({ ...kept, run: run() }), { flush: true })
      renameSync(path + '.new', path)
    }
  }
}
