import type { VoiceState } from '../contract.js'

/** How long a page may sound after asking, counted from when it sent the request. */
export const leaseMs = 3000
/** More than a page's sound can outlast its deadline: what its audio device still holds, and rounding of its clocks. */
export const guardMs = 500

/** Whether the page could sound: blocked by its browser's autoplay rule, or not on air. */
export type Ability = 'ready' | 'blocked' | 'hidden'

/**
 * Which output may sound. The operator selects one, and nobody does so by opening a page. Permission is a lease that the
 * page renews, because a lost connection does not prove that a page is silent. Another page gets one only after the last
 * one said that it is silent, or could not sound any longer.
 */
export class Turn {
  #now
  #selected: string | undefined
  #selectedAtMs = 0
  #ability: Ability = 'ready'
  #lease: { id: string, sinceMs: number, untilMs: number } | undefined
  /** The last request of each page. A delayed older one must not end a permission that a newer one was given. */
  #heard = new Map<string, number>()

  constructor(now: () => number) {
    this.#now = now
    // A page may still sound with the permission of a service that ran here a moment ago.
    this.#lease = { id: '', sinceMs: 0, untilMs: now() + leaseMs }
  }

  get selected() { return this.#selected }
  /** Who may sound, or could have a moment ago. */
  get holder() { return this.#lease?.id }

  select(id: string | undefined) {
    if (id === this.#selected) return
    this.#selected = id
    this.#selectedAtMs = this.#now()
    this.#ability = 'ready'
  }

  /**
   * An output asks for the voice. count increases by one per request of this output. sounding is false only if it is silent and stays so until this is answered. Returns
   * when its permission began. Only utterances that start later are its own.
   */
  ask(id: string, count: number, sounding: boolean, ability: Ability): { sinceMs: number } | undefined {
    if (count <= (this.#heard.get(id) ?? 0)) return
    this.#heard.set(id, count)
    const now = this.#now()
    if (this.#lease?.id === id && !sounding || this.#lease && now > this.#lease.untilMs + guardMs) this.#lease = undefined
    if (id !== this.#selected) return
    this.#ability = ability
    if (ability !== 'ready' || this.#lease && this.#lease.id !== id) return
    const sinceMs = this.#lease?.sinceMs ?? now
    this.#lease = { id, sinceMs, untilMs: now + leaseMs }
    return { sinceMs }
  }

  /** What the operator is told. */
  get state(): VoiceState {
    if (!this.#selected) return 'none'
    const now = this.#now()
    const held = this.#lease && now <= this.#lease.untilMs + guardMs ? this.#lease.id : undefined
    if (held && held !== this.#selected) return 'waiting'
    if (this.#ability !== 'ready') return this.#ability
    if (held) return 'ready'
    return now < this.#selectedAtMs + leaseMs ? 'waiting' : 'lost'
  }
}
