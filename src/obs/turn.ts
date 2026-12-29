import type { VoiceState } from '../contract.js'

/** How long a page may sound after asking, counted from when it sent the request. */
export const leaseMs = 3000
/** More than a page's sound can outlast its deadline while its process runs. */
export const guardMs = 500

/** Whether the page could sound: blocked by its browser's autoplay rule, or not on air. */
export type Ability = 'ready' | 'blocked' | 'hidden'

/**
 * Which output may sound. The operator selects one, and nobody does so by opening a page. Another page gets the voice
 * only after the last one said that it is silent, or the operator confirmed that it has ended. Neither a lost connection
 * nor time proves that: a browser that stands still keeps sound in its buffers and lets it out when it goes on. The
 * deadline only makes a page silence itself when the service cannot reach it.
 */
export class Turn {
  #now
  #selected: string | undefined
  #ability: Ability = 'ready'
  /** When the selected page was last heard, or selected. */
  #heardAtMs = 0
  #lease: { id: string, sinceMs: number, untilMs: number } | undefined
  /** The last request of each page. A delayed older one must not end a permission that a newer one was given. */
  #counts = new Map<string, number>()

  constructor(now: () => number) {
    this.#now = now
    // A page may still sound with the permission of a service that ran here a moment ago. Nobody could confirm its end.
    this.#lease = { id: '', sinceMs: 0, untilMs: now() + leaseMs }
  }

  get selected() { return this.#selected }
  /** Who may sound, or could not yet be shown to be silent. */
  get holder() { return this.#lease?.id || undefined }

  select(id: string | undefined) {
    if (id === this.#selected) return
    this.#selected = id
    this.#heardAtMs = this.#now()
    this.#ability = 'ready'
  }

  /**
   * An output asks for the voice. count increases by one per request of this output. sounding is false only if it is
   * silent and stays so until this is answered. Returns when its permission began. Only utterances that start later are
   * its own.
   */
  ask(id: string, count: number, sounding: boolean, ability: Ability): { sinceMs: number } | undefined {
    if (count <= (this.#counts.get(id) ?? 0)) return
    this.#counts.set(id, count)
    const now = this.#now()
    if (this.#lease?.id === id && !sounding || this.#lease?.id === '' && this.#overdue) this.#lease = undefined
    if (id !== this.#selected) return
    this.#heardAtMs = now
    this.#ability = ability
    if (ability !== 'ready' || this.#lease && this.#lease.id !== id) return
    const sinceMs = this.#lease?.sinceMs ?? now
    this.#lease = { id, sinceMs, untilMs: now + leaseMs }
    return { sinceMs }
  }

  /** Whether the holder could not sound any longer if its process still ran. */
  get #overdue() { return !!this.#lease && this.#now() > this.#lease.untilMs + guardMs }

  /** Whether the operator may confirm that the holder has ended. gone tells that it closed its connection itself. */
  mayEnd(gone: boolean) { return gone && !!this.holder && this.#overdue }
  /** The operator saw that the holder has ended. */
  end() { this.#lease = undefined }

  /** What the operator is told. */
  get state(): VoiceState {
    if (!this.#selected) return 'none'
    if (this.holder && this.holder !== this.#selected) return 'waiting'
    if (this.#now() > this.#heardAtMs + leaseMs + guardMs) return 'lost'
    if (this.#ability !== 'ready') return this.#ability
    return this.holder ? 'ready' : 'waiting'
  }
}
