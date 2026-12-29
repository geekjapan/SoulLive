import type { VoiceState } from '../contract.js'

/** How long a page may sound after asking, counted from when it sent the request. */
export const leaseMs = 3000
/** More than a page's sound can outlast its deadline while its process runs. */
export const guardMs = 500

/** Whether the page could sound: blocked by its browser's autoplay rule, or not on air. */
export type Ability = 'ready' | 'blocked' | 'hidden'

interface Permission { id: string, sinceMs: number }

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
  #lease: Permission | undefined
  #unkept = false
  /** The last request of each page. A delayed older one must not end a permission that a newer one was given. */
  #counts = new Map<string, number>()

  /**
   * keep writes down who may sound, for the next service, and returns whether it could. previous is the holder that the
   * last service left behind. It may still sound, so it has to say that it is silent as well.
   */
  constructor(now: () => number, keep: (id: string | undefined) => boolean = () => true, previous?: string) {
    this.#now = now
    this.#keep = keep
    if (previous) this.#lease = { id: previous, sinceMs: 0 }
  }

  get selected() { return this.#selected }
  /** Who may sound, or could not yet be shown to be silent. */
  get holder() { return this.#lease?.id }
  /** The last change of the holder did not happen, because it could not be written down. */
  get unkept() { return this.#unkept }

  /** Changes the holder only once that is written down, so that not even a crash loses who may sound. */
  #hand(lease?: Permission) {
    this.#unkept = lease?.id !== this.#lease?.id && !this.#keep(lease?.id)
    if (!this.#unkept) this.#lease = lease
    return !this.#unkept
  }

  select(id: string | undefined) {
    if (id === this.#selected) return
    this.#unkept = false
    this.#selected = id
    this.#heardAtMs = this.#now()
    this.#ability = 'ready'
  }

  /**
   * An output asks for the voice. count increases by one per request of this output. sounding is false only if it is
   * silent and stays so until this is answered. Returns when its permission began. Only utterances that start later are
   * its own. What could not be written down has not happened, and the next request tries it again.
   */
  ask(id: string, count: number, sounding: boolean, ability: Ability): { sinceMs: number } | undefined {
    if (count <= (this.#counts.get(id) ?? 0)) return
    this.#counts.set(id, count)
    const now = this.#now()
    const held = this.#lease?.id === id
    if (id === this.#selected) {
      this.#heardAtMs = now
      this.#ability = ability
      if (ability === 'ready' && (held || !this.#lease)) {
        const sinceMs = held && sounding ? this.#lease!.sinceMs : now
        return this.#hand({ id, sinceMs }) ? { sinceMs } : undefined
      }
    }
    if (held && !sounding) this.#hand()
  }

  /** What the operator is told. */
  get state(): VoiceState {
    if (!this.#selected) return 'none'
    if (this.holder && this.holder !== this.#selected) return 'waiting'
    if (this.#now() > this.#heardAtMs + leaseMs + guardMs) return 'lost'
    if (this.#ability !== 'ready') return this.#ability
    return this.holder ? 'ready' : 'waiting'
  }
}
