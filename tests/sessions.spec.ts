import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply, parseCuCommand } from '../src/index.js'
import { sessionRoute, SESSION_ROUTE } from '../src/routes.js'
import { SessionGate, parentSessionChain, type AgentLineageLike, type AgentRegistryLike } from '../src/sessions.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'

function mockReq(method: string, url: string, payload?: unknown): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage & { method: string; url: string }
  emitter.method = method
  emitter.url = url
  const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')]
  ;(emitter as unknown as { [Symbol.asyncIterator]: () => AsyncGenerator<Buffer> })[Symbol.asyncIterator] = async function* () {
    for (const chunk of chunks) yield chunk
  }
  return emitter
}

function mockRes(): { res: ServerResponse; status: () => number; json: () => Record<string, unknown> } {
  let code = 0
  let raw = ''
  const res = {
    headersSent: false,
    writeHead(status: number) { code = status; this.headersSent = true; return this },
    end(body?: string) { raw = body ?? '' },
    destroy() {},
  } as unknown as ServerResponse
  return { res, status: () => code, json: () => JSON.parse(raw) as Record<string, unknown> }
}

describe('SessionGate (#14)', () => {
  it('defaults to disabled, persists explicit decisions across reloads, and supports clearing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-sessions-'))
    const file = join(dir, 'sessions.json')
    const gate = new SessionGate(file)

    expect(gate.isEnabled('s1')).toBe(false)
    expect(gate.isEnabled('s1', { defaultEnabled: true })).toBe(true)

    gate.set('s1', true)
    gate.set('s2', false)
    await gate.flush()

    const reloaded = new SessionGate(file)
    expect(reloaded.isEnabled('s1', { defaultEnabled: false })).toBe(true)
    expect(reloaded.isEnabled('s2', { defaultEnabled: true })).toBe(false)
    expect(reloaded.status('s1')).toEqual({ sessionId: 's1', enabled: true, explicit: true, inherited: false, defaultEnabled: false, alwaysOn: false })
    expect(reloaded.isEnabled('s2', { alwaysOn: true })).toBe(true)
    expect(reloaded.status('s2', { alwaysOn: true })).toEqual({ sessionId: 's2', enabled: true, explicit: false, inherited: false, defaultEnabled: true, alwaysOn: true })

    reloaded.clear('s1')
    expect(reloaded.isEnabled('s1')).toBe(false)
  })

  it('preserves the registry receiver when resolving runtime ownership', () => {
    const parent = { session: { id: 'parent', header: { parentSession: 'root' } } }
    const child = { id: 'child-agent', session: { id: 'child-session' } }
    class Registry implements AgentRegistryLike {
      readonly store = new Map([[child.id, parent]])
      list() { return [child, parent] }
      isOwnedBy(id: string, owner: AgentLineageLike) { return this.store.get(id) === owner }
    }

    expect(parentSessionChain(child, new Registry())).toEqual(['parent', 'root'])
  })

  it('inherits ancestor decisions for subagents and forks while allowing explicit child overrides', () => {
    const root: AgentLineageLike = { id: 'root', session: { id: 'root' } }
    const child: AgentLineageLike = { id: 'child', session: { id: 'child', header: { parentSession: 'root' } } }
    const grandChild: AgentLineageLike = { id: 'grand', session: { id: 'grand' } }
    const registry: AgentRegistryLike = {
      get: id => [root, child, grandChild].find(a => a.session.id === id),
      list: () => [root, child, grandChild],
      isOwnedBy: (id, owner) => id === 'grand' && owner === child,
    }

    expect(parentSessionChain(grandChild, registry)).toEqual(['child', 'root'])

    const gate = new SessionGate(null)
    gate.set('root', true)
    expect(gate.isEnabled('grand', { defaultEnabled: false, parentIds: parentSessionChain(grandChild, registry) })).toBe(true)
    expect(gate.status('grand', { defaultEnabled: false, parentIds: parentSessionChain(grandChild, registry) })).toMatchObject({
      enabled: true, explicit: false, inherited: true,
    })

    gate.set('child', false)
    expect(gate.isEnabled('grand', { defaultEnabled: false, parentIds: parentSessionChain(grandChild, registry) })).toBe(false)
  })

  it('reads and updates per-session state over HTTP and triggers live sync', async () => {
    const gate = new SessionGate(null)
    let synced = 0
    const handler = sessionRoute(gate, () => DEFAULTS, () => [], () => { synced++ })

    const get1 = mockRes()
    await handler(mockReq('GET', `${SESSION_ROUTE}?sessionId=sess-1`), get1.res)
    expect(get1.status()).toBe(200)
    expect(get1.json()).toMatchObject({ ok: true, sessionId: 'sess-1', enabled: false, explicit: false })

    const post = mockRes()
    await handler(mockReq('POST', SESSION_ROUTE, { sessionId: 'sess-1', enabled: true }), post.res)
    expect(post.status()).toBe(200)
    expect(post.json()).toMatchObject({ ok: true, sessionId: 'sess-1', enabled: true, explicit: true })
    expect(synced).toBe(1)

    const get2 = mockRes()
    await handler(mockReq('GET', `${SESSION_ROUTE}?sessionId=sess-1`), get2.res)
    expect(get2.json()).toMatchObject({ ok: true, sessionId: 'sess-1', enabled: true, explicit: true, alwaysOn: false, showPill: true })

    // Always-on mode forces enabled=true and hides the composer pill (showPill=false).
    const alwaysHandler = sessionRoute(gate, () => ({ ...DEFAULTS, sessionMode: 'always', defaultSessionEnabled: true }), () => [], () => { synced++ })
    gate.set('sess-off', false)
    const getAlways = mockRes()
    await alwaysHandler(mockReq('GET', `${SESSION_ROUTE}?sessionId=sess-off`), getAlways.res)
    expect(getAlways.json()).toMatchObject({ ok: true, sessionId: 'sess-off', enabled: true, alwaysOn: true, showPill: false })

    // Legacy defaultSessionEnabled maps cleanly into sessionMode.
    expect(resolveConfig({}).sessionMode).toBe('off')
    expect(resolveConfig({ defaultSessionEnabled: true })).toMatchObject({ sessionMode: 'on', defaultSessionEnabled: true })
    expect(resolveConfig({ sessionMode: 'always' })).toMatchObject({ sessionMode: 'always', defaultSessionEnabled: true })
  })

  it('parses /cu slash command arguments', () => {
    expect(parseCuCommand('')).toBe('status')
    expect(parseCuCommand('status')).toBe('status')
    expect(parseCuCommand('on')).toBe('on')
    expect(parseCuCommand('enable')).toBe('on')
    expect(parseCuCommand('OFF')).toBe('off')
    expect(parseCuCommand('toggle')).toBe('toggle')
    expect(parseCuCommand('reset')).toBe('reset')
    expect(parseCuCommand('nonsense')).toBe('invalid')
  })
})

describe.skipIf(process.platform !== 'win32')('per-session host integration (#14)', () => {
  it('restricts tool schemas, guards stale calls, skips prompt section when off, and syncs live without restart', async () => {
    const root = new Context()
    const registeredTools = new Set<string>()
    const guards: Array<(exec: { name: string; agent?: unknown }) => string | undefined> = []
    let promptSection: { text: string | ((ctx: unknown) => string) } | undefined
    let sessionHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    let cuCommand: { handler: (inv: { rawInput: string; agent?: unknown }) => { kind: string; text: string } } | undefined

    interface FakeAgent {
      id: string
      session: { id: string; header?: { parentSession?: string } }
      denied: Set<string>
      ctx: { tools: { restrict(filter: { deny: readonly string[] }): () => void } }
      cancel(): void
    }
    const liveAgents: FakeAgent[] = []
    const makeAgent = (id: string, parentSession?: string): FakeAgent => {
      const denied = new Set<string>()
      const agent: FakeAgent = {
        id,
        session: parentSession ? { id, header: { parentSession } } : { id },
        denied,
        ctx: {
          tools: {
            restrict(filter) {
              for (const name of filter.deny) denied.add(name)
              return () => { for (const name of filter.deny) denied.delete(name) }
            },
          },
        },
        cancel() {},
      }
      liveAgents.push(agent)
      return agent
    }

    root.provide('tools', {
      register(def: { name: string }) {
        registeredTools.add(def.name)
        return () => { registeredTools.delete(def.name) }
      },
      guard(fn: (exec: { name: string; agent?: unknown }) => string | undefined) {
        guards.push(fn)
        return () => {
          const i = guards.indexOf(fn)
          if (i >= 0) guards.splice(i, 1)
        }
      },
    } as never)
    root.provide('attachments', {} as never)
    root.provide('agents', {
      get: (id: string) => liveAgents.find(a => a.session.id === id),
      list: () => [...liveAgents],
      isOwnedBy: () => false,
    } as never)
    root.provide('systemPrompt', {
      section(sec: { text: string | ((ctx: unknown) => string) }) {
        promptSection = sec
        return () => { promptSection = undefined }
      },
    } as never)
    root.provide('webServer', {
      register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
        if (entry.path === SESSION_ROUTE) sessionHandler = entry.handler
        return () => {}
      },
    } as never)
    root.provide('commands' as never, {
      register(cmd: { name: string; handler: (inv: { rawInput: string; agent?: unknown }) => { kind: string; text: string } }) {
        if (cmd.name === 'cu') cuCommand = cmd
        return () => { if (cuCommand === cmd) cuCommand = undefined }
      },
    } as never)

    const fiber = root.plugin({ name: 'test-cu', inject: ['tools', 'attachments'], apply }, { defaultSessionEnabled: false })
    await new Promise(resolve => setTimeout(resolve, 20))

    try {
      expect(registeredTools.has('computer')).toBe(true)
      expect(promptSection).toBeDefined()
      expect(sessionHandler).toBeDefined()

      const sessionA = makeAgent(`test-sess-a-${Date.now()}`)
      const childOfA = makeAgent(`test-sess-child-${Date.now()}`, sessionA.session.id)
      const sessionB = makeAgent(`test-sess-b-${Date.now()}`)

      // Trigger agent/created for both sessions.
      await root.serial('agent/created', { agent: sessionA as never, source: 'startup' })
      await root.serial('agent/created', { agent: childOfA as never, source: 'startup' })
      await root.serial('agent/created', { agent: sessionB as never, source: 'startup' })

      // Default off: all plugin tools hidden via restrict(), guard denies calls, system prompt section empty.
      expect(sessionA.denied.has('computer')).toBe(true)
      expect(sessionA.denied.has('open_application')).toBe(true)
      expect(childOfA.denied.has('computer')).toBe(true)
      expect(guards.some(g => g({ name: 'computer', agent: sessionA }) !== undefined)).toBe(true)
      expect(guards.some(g => g({ name: 'unrelated_tool', agent: sessionA }) !== undefined)).toBe(false)
      const renderPrompt = (agent: FakeAgent) => typeof promptSection!.text === 'function' ? promptSection!.text({ agent }) : promptSection!.text
      expect(renderPrompt(sessionA)).toBe('')

      // agent/pre-step is a waterfall and must preserve next().
      const decision = await root.waterfall(
        'agent/pre-step',
        { agent: sessionA as never, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }),
      )
      expect(decision).toEqual({ kind: 'enter', messages: [] })

      // Toggle sessionA ON through the HTTP route (simulating clicking the composer pill).
      const enableRes = mockRes()
      await sessionHandler!(mockReq('POST', SESSION_ROUTE, { sessionId: sessionA.session.id, enabled: true }), enableRes.res)
      expect(enableRes.json()).toMatchObject({ ok: true, enabled: true })

      // Session A AND its child inherit ON immediately; Session B stays OFF.
      expect(sessionA.denied.size).toBe(0)
      expect(childOfA.denied.size).toBe(0)
      expect(sessionB.denied.has('computer')).toBe(true)
      expect(guards.some(g => g({ name: 'computer', agent: sessionA }) !== undefined)).toBe(false)
      expect(guards.some(g => g({ name: 'computer', agent: childOfA }) !== undefined)).toBe(false)
      expect(guards.some(g => g({ name: 'computer', agent: sessionB }) !== undefined)).toBe(true)
      expect(renderPrompt(sessionA)).toContain('# Computer use')
      expect(renderPrompt(childOfA)).toContain('# Computer use')
      expect(renderPrompt(sessionB)).toBe('')

      // Toggle sessionA OFF again: schemas hidden and guard blocks again without restart.
      const disableRes = mockRes()
      await sessionHandler!(mockReq('POST', SESSION_ROUTE, { sessionId: sessionA.session.id, enabled: false }), disableRes.res)
      expect(sessionA.denied.has('computer')).toBe(true)
      expect(childOfA.denied.has('computer')).toBe(true)
      expect(guards.some(g => g({ name: 'computer', agent: sessionA }) !== undefined)).toBe(true)
      expect(renderPrompt(sessionA)).toBe('')

      // Toggle via /cu slash command and verify live sync.
      expect(cuCommand).toBeDefined()
      expect(cuCommand!.handler({ rawInput: 'on', agent: sessionA })).toMatchObject({ kind: 'success' })
      expect(sessionA.denied.size).toBe(0)
      expect(childOfA.denied.size).toBe(0)
      expect(cuCommand!.handler({ rawInput: 'toggle', agent: sessionA })).toMatchObject({ kind: 'success' })
      expect(sessionA.denied.has('computer')).toBe(true)
      expect(cuCommand!.handler({ rawInput: 'badarg', agent: sessionA })).toMatchObject({ kind: 'error' })

      // Disposal lifts active restriction cleanly.
      root.emit('agent/disposed', { agent: sessionA as never })
      expect(sessionA.denied.size).toBe(0)
    } finally {
      await fiber.dispose()
    }
  })
})
