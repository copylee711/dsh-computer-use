/**
 * Per-session toggle for computer-use tools and system prompt guidance.
 *
 * Each session remembers its explicit on/off choice on disk so restarts and
 * resumed sessions keep the user's decision. Subagents and forked sessions
 * inherit their ancestor's choice unless overridden. New sessions without an
 * explicit decision fall back to `defaultEnabled` (off by default).
 */
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { sweepTempFiles, writeFileAtomic } from './atomic-file.js'

interface Entry {
  enabled: boolean
  updatedAt: number
}

export interface SessionResolveOptions {
  defaultEnabled?: boolean
  alwaysOn?: boolean
  parentIds?: readonly string[]
}

export interface SessionToggleStatus {
  sessionId: string
  enabled: boolean
  explicit: boolean
  inherited: boolean
  defaultEnabled: boolean
  alwaysOn: boolean
}

export interface AgentLineageLike {
  readonly id?: string
  readonly session: {
    readonly id: string
    readonly header?: { readonly parentSession?: string }
  }
}

export interface AgentRegistryLike {
  get?(id: string): AgentLineageLike | undefined
  list?(): readonly AgentLineageLike[]
  isOwnedBy?(id: string, owner: AgentLineageLike): boolean
}

const MAX_ENTRIES = 500

export function defaultSessionsFile(): string {
  return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'dsh-computer-use', 'sessions.json')
}

/**
 * Walk an agent's parent chain (nearest ancestor first), combining durable
 * `session.header.parentSession` with runtime parent ownership for subagents.
 */
export function parentSessionChain(agent: AgentLineageLike | undefined, registry?: AgentRegistryLike): string[] {
  if (!agent) return []
  const chain: string[] = []
  const seen = new Set<string>([agent.session.id])
  let current: AgentLineageLike | undefined = agent

  for (let depth = 0; depth < 16 && current; depth++) {
    let parentId: string | undefined = current.session.header?.parentSession
    let parentAgent: AgentLineageLike | undefined = parentId ? registry?.get?.(parentId) : undefined

    if (!parentId && registry?.list && registry.isOwnedBy) {
      const currentId: string = current.id ?? current.session.id
      const isOwnedBy = registry.isOwnedBy.bind(registry)
      const owner: AgentLineageLike | undefined = registry.list().find(candidate => candidate !== current && isOwnedBy(currentId, candidate))
      if (owner) {
        parentAgent = owner
        parentId = owner.session.id
      }
    }

    if (!parentId || seen.has(parentId)) break
    seen.add(parentId)
    chain.push(parentId)
    current = parentAgent
  }

  return chain
}

export class SessionGate {
  private readonly entries = new Map<string, Entry>()
  private saving: Promise<void> = Promise.resolve()

  constructor(
    /** Disk path for persistence; pass `null` for an in-memory store (tests). */
    private readonly storeFile: string | null = defaultSessionsFile(),
    private readonly log: (message: string) => void = () => {},
  ) {
    if (this.storeFile !== null) this.loadSync(this.storeFile)
  }

  /** Explicit decision stored for `sessionId`, or undefined when unset. */
  explicit(sessionId: string): boolean | undefined {
    return this.entries.get(sessionId)?.enabled
  }

  /** Effective enabled state for `sessionId`, inheriting ancestors before falling back to `defaultEnabled`. */
  isEnabled(sessionId: string | undefined, options: SessionResolveOptions = {}): boolean {
    if (options.alwaysOn === true) return true
    if (sessionId) {
      const own = this.entries.get(sessionId)
      if (own !== undefined) return own.enabled
    }
    if (options.parentIds) {
      for (const parentId of options.parentIds) {
        const inherited = this.entries.get(parentId)
        if (inherited !== undefined) return inherited.enabled
      }
    }
    return options.defaultEnabled === true
  }

  /** Inspect the resolved state plus whether it came from an explicit choice or ancestor inheritance. */
  status(sessionId: string, options: SessionResolveOptions = {}): SessionToggleStatus {
    const alwaysOn = options.alwaysOn === true
    if (alwaysOn) {
      return { sessionId, enabled: true, explicit: false, inherited: false, defaultEnabled: true, alwaysOn: true }
    }
    const defaultEnabled = options.defaultEnabled === true
    const own = this.entries.get(sessionId)
    if (own !== undefined) {
      return { sessionId, enabled: own.enabled, explicit: true, inherited: false, defaultEnabled, alwaysOn: false }
    }
    if (options.parentIds) {
      for (const parentId of options.parentIds) {
        const inherited = this.entries.get(parentId)
        if (inherited !== undefined) {
          return { sessionId, enabled: inherited.enabled, explicit: false, inherited: true, defaultEnabled, alwaysOn: false }
        }
      }
    }
    return { sessionId, enabled: defaultEnabled, explicit: false, inherited: false, defaultEnabled, alwaysOn: false }
  }

  /** Persist an explicit on/off choice for `sessionId`. */
  set(sessionId: string, enabled: boolean): void {
    const id = sessionId.trim()
    if (id === '') return
    this.entries.set(id, { enabled, updatedAt: Date.now() })
    this.trim()
    this.persist()
  }

  /** Remove an explicit choice so the session falls back to inheritance / default. */
  clear(sessionId: string): void {
    if (this.entries.delete(sessionId)) this.persist()
  }

  /** Wait for any pending write to settle (used by tests). */
  flush(): Promise<void> {
    return this.saving
  }

  private trim(): void {
    if (this.entries.size <= MAX_ENTRIES) return
    const sorted = [...this.entries.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    this.entries.clear()
    for (const [id, entry] of sorted.slice(0, MAX_ENTRIES)) this.entries.set(id, entry)
  }

  private loadSync(file: string): void {
    void sweepTempFiles(file)
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { sessions?: Record<string, unknown> }
      const map = raw?.sessions
      if (!map || typeof map !== 'object') return
      for (const [id, value] of Object.entries(map)) {
        if (typeof value === 'boolean') {
          this.entries.set(id, { enabled: value, updatedAt: 0 })
        } else if (value && typeof value === 'object' && typeof (value as Entry).enabled === 'boolean') {
          const updatedAt = typeof (value as Entry).updatedAt === 'number' && Number.isFinite((value as Entry).updatedAt)
            ? (value as Entry).updatedAt
            : 0
          this.entries.set(id, { enabled: (value as Entry).enabled, updatedAt })
        }
      }
      this.trim()
    } catch {
      // Missing or unreadable file: start empty.
    }
  }

  private persist(): void {
    const file = this.storeFile
    if (file === null) return
    const snapshot = Object.fromEntries(this.entries)
    this.saving = this.saving.then(async () => {
      await mkdir(dirname(file), { recursive: true })
      await writeFileAtomic(file, JSON.stringify({ version: 1, sessions: snapshot }))
    }).catch(error => this.log(`session toggle save: ${String(error)}`))
  }
}
