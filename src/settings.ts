import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { readCard } from './conversation/session.js'
import { modes, type Mode } from './contract.js'
import { defaultTuning, readChannels, readTuning, type FaceTuning } from './tracking/face.js'
import type { Channels } from './tracking/tracker.js'

export interface SavedSettings {
  version: 1
  mode: Mode
  tuning: FaceTuning
  neutral: Channels
  card?: string
}

export interface SettingsStore {
  load(): SavedSettings | undefined
  save(next: SavedSettings): boolean | void
}

const allowedKeys = new Set(['version', 'mode', 'tuning', 'neutral', 'card'])

/** Validates persisted service settings, filling omitted optional fields with defaults while rejecting invalid values. */
export function readSettings(input: unknown): SavedSettings | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  if (record.version !== 1) return undefined
  for (const key of Object.keys(record)) if (!allowedKeys.has(key)) return undefined

  let mode: Mode = 'ai'
  if (record.mode !== undefined) {
    if (typeof record.mode !== 'string' || !modes.includes(record.mode as Mode)) return undefined
    mode = record.mode as Mode
  }

  let tuning: FaceTuning = { sensitivity: defaultTuning.sensitivity, inverted: {} }
  if (record.tuning !== undefined) {
    const parsed = readTuning(record.tuning)
    if (!parsed || parsed.seq !== undefined || parsed.client !== undefined) return undefined
    tuning = {
      sensitivity: parsed.sensitivity ?? defaultTuning.sensitivity,
      inverted: parsed.inverted ? { ...parsed.inverted } : {}
    }
  }

  let neutral: Channels = {}
  if (record.neutral !== undefined) {
    const parsed = readChannels(record.neutral)
    if (!parsed) return undefined
    neutral = { ...parsed }
  }

  const card = readCard(record.card)
  if (Object.hasOwn(record, 'card') && card === undefined) return undefined
  return { version: 1, mode, tuning, neutral, ...card !== undefined && { card } }
}

/** Persists mode and face tracking calibration/tuning in a local JSON file using atomic rename. */
export function fileSettings(file: string): SettingsStore {
  return {
    load() {
      let text: string
      try {
        text = readFileSync(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        console.error('設定ファイルを読めません。', error)
        return undefined
      }
      try {
        const parsed = readSettings(JSON.parse(text))
        if (!parsed) console.error('設定ファイルの内容が不正なため既定値を使います。')
        return parsed
      } catch (error) {
        console.error('設定ファイルの JSON が壊れているため既定値を使います。', error)
        return undefined
      }
    },
    save(next: SavedSettings) {
      const valid = readSettings(next)
      if (!valid) return false
      try {
        mkdirSync(dirname(file), { recursive: true })
        const temp = `${file}.${process.pid}.tmp`
        writeFileSync(temp, JSON.stringify(valid, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        renameSync(temp, file)
        return true
      } catch (error) {
        console.error('設定ファイルを保存できません。', error)
        return false
      }
    }
  }
}
