export const expressions = ['neutral', 'smile', 'surprised', 'sad', 'angry', 'thinking'] as const
export const gazes = ['center', 'left', 'right', 'up', 'down'] as const
export const gestures = ['none', 'nod', 'shake', 'tilt', 'wave'] as const

export interface Performance {
  expression: typeof expressions[number]
  gaze: typeof gazes[number]
  gesture: typeof gestures[number]
}
export type Allowed = { readonly [K in keyof Performance]: readonly Performance[K][] }

export const everything: Allowed = { expression: expressions, gaze: gazes, gesture: gestures }
export const rest: Performance = { expression: 'neutral', gaze: 'center', gesture: 'none' }

const slots = Object.keys(everything) as (keyof Performance)[]
const tags = new Map(slots.flatMap(slot => everything[slot].map(name => [name as string, slot] as const)))

// The first matching row of a slot wins.
const rules: { readonly [K in keyof Performance]: readonly (readonly [RegExp, Performance[K]])[] } = {
  expression: [
    [/ごめん|すみません|残念|悲し|かなし|寂し|さみし|さびし/, 'sad'],
    [/ひどい|許さ|怒っ|むかつ/, 'angry'],
    [/えっ|びっくり|まさか|[!！][?？]|[?？][!！]/, 'surprised'],
    [/うーん|ええと|えっと|そうだなあ/, 'thinking'],
    [/嬉し|うれし|楽し|たのし|ありがと|大好き|よかった|えへへ|ふふ|[!！]/, 'smile']
  ],
  gaze: [
    [/うーん|ええと|えっと|そうだなあ/, 'up'],
    [/ごめん|すみません|残念|悲し|かなし|寂し|さみし|さびし/, 'down']
  ],
  gesture: [
    [/こんにちは|おはよう|こんばんは|はじめまして|またね|バイバイ|おやすみ/, 'wave'],
    [/^(ううん|いいえ|いや[、。])|違う|ちがう|だめ/, 'shake'],
    [/^(うん|はい|そうだね|なるほど)|わかった|もちろん/, 'nod'],
    [/[?？]$/, 'tilt']
  ]
}

/** One line of at most `max` characters: control characters and runs of spaces become one space. */
export function clean(text: string, max = 200) {
  return [...text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()].slice(0, max).join('').trim()
}

/** `performance` with every value outside `allowed` put back to rest. */
export function permit(performance: Partial<Performance>, allowed: Allowed = everything): Performance {
  const pick = <K extends keyof Performance>(slot: K): Performance[K] => {
    const value = performance[slot]
    return value !== undefined && everything[slot].includes(value) && allowed[slot].includes(value) ? value : rest[slot]
  }
  return { expression: pick('expression'), gaze: pick('gaze'), gesture: pick('gesture') }
}

/**
 * The text to speak and the performance of a reply. `[smile]` or `<nod>` in the reply names a value; every bracketed
 * piece is cut from the text whether it names one or not. A slot without a tag is chosen from the words of the reply.
 * Nothing but the three slots is ever read from the reply, and each is limited to `allowed`.
 */
export function select(reply: string, allowed: Allowed = everything): { text: string, performance: Performance } {
  const chosen: Partial<Record<keyof Performance, string>> = {}
  const text = clean(reply.replace(/\[[^[\]]{0,40}\]|<[^<>]{0,40}>/g, piece => {
    const name = piece.slice(1, -1).trim().toLowerCase()
    const slot = tags.get(name)
    if (slot) chosen[slot] ??= name
    return ' '
  }))
  for (const slot of slots) chosen[slot] ??= rules[slot].find(([pattern]) => pattern.test(text))?.[1]
  return { text, performance: permit(chosen as Partial<Performance>, allowed) }
}
