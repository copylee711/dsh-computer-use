/**
 * Replayable action macros: saved, parameterized `computer_batch` sequences
 * stored as readable JSON files under `~/.dsh/computer-use-macros/`.
 * Templates support `{{param}}` placeholders in `text`, `target`, and `until`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ActionInput } from './computer.js'

export const MAX_MACRO_ACTIONS = 30

export interface ActionMacro {
  id: string
  name: string
  app?: string
  description: string
  params: string[]
  actions: ActionInput[]
  updatedAt: number
}

export interface MacroInput {
  name: string
  app?: string
  description?: string
  actions: ActionInput[]
}

export function macroId(name: string): string {
  const id = name.trim().toLowerCase().replace(/[\\/:*?"<>|\s.]+/g, '-').replace(/^-+|-+$/g, '')
  return id.slice(0, 60) || 'macro'
}

/** Collect `{{param}}` placeholder names referenced across macro actions. */
export function extractMacroParams(actions: readonly ActionInput[]): string[] {
  const found = new Set<string>()
  const scan = (value: unknown): void => {
    if (typeof value !== 'string') return
    for (const match of value.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
      if (match[1]) found.add(match[1])
    }
  }
  for (const step of actions) {
    scan(step.target)
    scan(step.text)
    scan(step.until)
    scan(step.modifiers)
  }
  return [...found]
}

/** Substitute `{{param}}` placeholders into a fresh copy of `actions`. */
export function renderMacroActions(actions: readonly ActionInput[], params: Record<string, string | number | boolean> = {}): ActionInput[] {
  const missing = new Set<string>()
  const replace = (raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined
    return raw.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_whole, key: string) => {
      if (Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined) {
        return String(params[key])
      }
      missing.add(key)
      return `{{${key}}}`
    })
  }
  const rendered = actions.map(step => {
    const out: ActionInput = { ...step }
    if (step.text !== undefined) out.text = replace(step.text)!
    if (step.target !== undefined) out.target = replace(step.target)!
    if (step.until !== undefined) out.until = replace(step.until)!
    if (step.modifiers !== undefined) out.modifiers = replace(step.modifiers)!
    return out
  })
  if (missing.size > 0) {
    throw new Error(`Macro is missing required parameter(s): ${[...missing].join(', ')}.`)
  }
  return rendered
}

export class MacroStore {
  constructor(
    readonly dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'computer-use-macros'),
  ) {}

  list(): ActionMacro[] {
    if (!existsSync(this.dir)) return []
    const out: ActionMacro[] = []
    for (const file of readdirSync(this.dir)) {
      if (!file.toLowerCase().endsWith('.json')) continue
      try {
        const path = join(this.dir, file)
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ActionMacro>
        if (!Array.isArray(parsed.actions) || parsed.actions.length === 0) continue
        const id = macroId(file.slice(0, -5))
        out.push({
          id,
          name: typeof parsed.name === 'string' && parsed.name.trim() !== '' ? parsed.name.trim() : id,
          ...(typeof parsed.app === 'string' && parsed.app.trim() !== '' ? { app: parsed.app.trim() } : {}),
          description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
          params: extractMacroParams(parsed.actions),
          actions: parsed.actions,
          updatedAt: statSync(path).mtimeMs,
        })
      } catch { /* skip unreadable macro */ }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  get(nameOrId: string): ActionMacro | undefined {
    const wanted = macroId(nameOrId)
    return this.list().find(item => item.id === wanted || item.name.toLowerCase() === nameOrId.trim().toLowerCase())
  }

  save(input: MacroInput): ActionMacro {
    const name = input.name.trim()
    if (name === '') throw new Error('Macro name is required.')
    if (!Array.isArray(input.actions) || input.actions.length === 0) throw new Error('Macro actions must be a non-empty array.')
    if (input.actions.length > MAX_MACRO_ACTIONS) throw new Error(`A macro may contain at most ${MAX_MACRO_ACTIONS} actions.`)
    const id = macroId(name)
    const payload = {
      version: 1,
      name,
      ...(input.app?.trim() ? { app: input.app.trim() } : {}),
      description: (input.description ?? '').trim().slice(0, 160),
      actions: input.actions,
    }
    mkdirSync(this.dir, { recursive: true })
    const path = join(this.dir, `${id}.json`)
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    renameSync(tmp, path)
    return this.get(id)!
  }

  remove(nameOrId: string): boolean {
    const existing = this.get(nameOrId)
    const id = existing?.id ?? macroId(nameOrId)
    const path = join(this.dir, `${id}.json`)
    if (!existsSync(path)) return false
    unlinkSync(path)
    return true
  }
}
