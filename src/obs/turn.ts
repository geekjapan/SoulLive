import type { VoiceState } from '../contract.js'

/** How long a page may sound after asking, counted from when it sent the request. */
export const leaseMs = 3000
/** More than a page's sound can outlast its deadline while its process runs. */
export const guardMs = 500
/** How long the way from the page to its listener takes to open. See voice.ts. */
export const settleMs = 1500
/** Maximum page count records kept in memory; selected and holder entries are never evicted. */
const maxCounts = 1024

/** Whether the page could sound: blocked by its browser's autoplay rule, or not on air. */
export type Ability = 'ready' | 'blocked' | 'hidden'

/**
 * Which output may sound. The operator selects one, and nobody does so by opening a page. This is the only place that
 * decides when another page gets the voice: once the last one said that it is silent, or when there was none. The record
 * for the next service follows the same rule, and only a restart of the computer clears it otherwise. See memory.ts.
 * Neither a lost connection nor time nor the operator's word is enough: a browser that stands still keeps sound in its
 * buffers and lets it out when it goes on. The deadline only makes a page silence itself when nothing reaches it.
 */
export class Turn {
  #now
  #keep
  #selected: string | undefined
  #ability: Ability = 'ready'
  /** When the selected page was last heard, or selected. */
  #heardAtMs = 0
  /** Who may sound, or could not yet be shown to be silent. */
  #holder: string | undefined
  #unkept = false
  /** The holder said that it is silent, but that could not be written down yet. */
  #silent = false
  /** The last request of each page. A delayed older one must not end a permission that a newer one was given. */
  #counts = new Map<string, number>()

  /** keep writes down who may sound, for the next service, and returns whether it could. */
  constructor(now: () => number, keep: (id: string | undefined) => boolean = () => true) {
    this.#now = now
    this.#keep = keep
  }

  get selected() { return this.#selected }
  get holder() { return this.#holder }
  /** The last change of the holder did not happen, because it could not be written down. */
  get unkept() { return this.#unkept || this.#silent }

  /** Changes the holder only once that is written down, so that not even a crash loses who may sound. */
  #hand(id?: string) {
    this.#unkept = id !== this.#holder && !this.#keep(id)
    if (!this.#unkept) {
      this.#holder = id
      this.#silent = false
    }
    return !this.#unkept
  }

  /**
   * Call now and then. The page that said it is silent may be gone, so what could not be written down then is tried again
   * from here. Returns whether the voice has become free.
   */
  settle() { return this.#silent && this.#hand() }

  /** The holder that the last service left behind. It may still sound, so it has to say that it is silent as well. */
  recall(id: string | undefined) {
    this.#holder = id
    this.#silent = false
  }

  select(id: string | undefined) {
    if (id === this.#selected) return
    this.#unkept = false
    this.#selected = id
    this.#heardAtMs = this.#now()
    this.#ability = 'ready'
  }

  /** Drops count history for a page that is no longer tracked, unless it is still selected or holds the voice. */
  forget(id: string) {
    if (id !== this.#selected && id !== this.#holder) this.#counts.delete(id)
  }

  /**
   * An output asks for the voice. count increases by one per request of this output. sounding is false only if it is
   * silent and stays so until this is answered. Returns whether it may sound for leaseMs. What could not be written down
   * has not happened, and the next request tries it again.
   */
  ask(id: string, count: number, sounding: boolean, ability: Ability): boolean {
    if (count <= (this.#counts.get(id) ?? 0)) return false
    this.#counts.delete(id)
    this.#counts.set(id, count)
    if (this.#counts.size > maxCounts) {
      for (const known of this.#counts.keys()) {
        if (this.#counts.size <= maxCounts) break
        if (known !== this.#selected && known !== this.#holder) this.#counts.delete(known)
      }
    }
    const now = this.#now()
    const held = this.#holder === id
    if (id === this.#selected) {
      this.#heardAtMs = now
      this.#ability = ability
      if (ability === 'ready' && (held || !this.#holder)) return this.#hand(id)
    }
    if (held) this.#silent = !sounding && !this.#hand()
    return false
  }

  /** What the operator is told. */
  get state(): VoiceState {
    if (!this.#selected) return 'none'
    if (this.#holder && this.#holder !== this.#selected) return 'waiting'
    if (this.#now() > this.#heardAtMs + leaseMs + guardMs) return 'lost'
    if (this.#ability !== 'ready') return this.#ability
    return this.#holder ? 'ready' : 'waiting'
  }
}
