import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { DiagnosticsLog, buildDiagnosticSnapshot, formatDiagnosticText, summarizeToolAction } from '../src/diagnostics.js'
import { DIAGNOSTICS_ROUTE, diagnosticsRoute } from '../src/routes.js'
import { DEFAULTS } from '../src/settings.js'
import type { HelperLike } from '../src/helper-client.js'

function mockReq(url: string): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage & { method: string; url: string }
  emitter.method = 'GET'
  emitter.url = url
  return emitter
}

function mockRes(): { res: ServerResponse; status: () => number; headers: () => Record<string, string>; body: () => string } {
  let code = 0
  let hdrs: Record<string, string> = {}
  let raw = ''
  const res = {
    headersSent: false,
    writeHead(status: number, h?: Record<string, string>) { code = status; hdrs = h ?? {}; this.headersSent = true; return this },
    end(body?: string) { raw = body ?? '' },
    destroy() {},
  } as unknown as ServerResponse
  return { res, status: () => code, headers: () => hdrs, body: () => raw }
}

describe('diagnostics', () => {
  it('summarizes tool actions without leaking typed text, clipboard content, or URLs', () => {
    expect(summarizeToolAction('computer', { action: 'type', text: 'super-secret-password' })).toBe('type len=21')
    expect(summarizeToolAction('computer', { action: 'screenshot', detail: 'low', force: true })).toBe('screenshot detail=low force=true')
    expect(summarizeToolAction('computer_batch', { actions: [{ action: 'key' }, { action: 'wait' }], finish: 'text' })).toBe('batch(2) finish=text')
    expect(summarizeToolAction('clipboard', { action: 'write', text: 'private clipboard' })).toBe('write')
    expect(summarizeToolAction('ui_elements', { ocr: true })).toBe('ocr')
    expect(summarizeToolAction('open_application', { name: 'https://secret.internal/token=123' })).toBe('url')
    expect(summarizeToolAction('open_application', { name: 'Notepad' })).toBe('app')
  })

  it('keeps a bounded ring buffer of the latest 30 calls and formats sanitized text', () => {
    const log = new DiagnosticsLog()
    for (let i = 0; i < 35; i++) {
      log.record({ tool: 'computer', action: `step-${i}`, durationMs: i * 10, ok: i % 2 === 0, ...(i === 34 ? { error: 'line1\nline2' } : {}) })
    }
    const recent = log.recent()
    expect(recent).toHaveLength(30)
    expect(recent[0]?.action).toBe('step-5')
    expect(recent.at(-1)?.error).toBe('line1 line2')

    const snap = buildDiagnosticSnapshot({
      pluginVersion: '0.10.0',
      settings: { ...DEFAULTS, blockedApps: ['alipay', 'bank'], harnessUrl: 'http://127.0.0.1:3080' },
      displays: [{ x: 0, y: 0, width: 2560, height: 1600, primary: true, dpi: 192, name: 'D1' }],
      helperStatus: 'ready',
      nativeAvailable: true,
      recentCalls: recent,
    })
    const text = formatDiagnosticText(snap)
    expect(text).toContain('Plugin: 0.10.0')
    expect(text).toContain('blockedAppsCount')
    expect(text).not.toContain('alipay')
    expect(text).not.toContain('127.0.0.1:3080')
  })

  it('serves both plain-text attachment and JSON via diagnosticsRoute', async () => {
    const log = new DiagnosticsLog()
    log.record({ tool: 'ui_elements', action: 'ocr', durationMs: 42, ok: true })
    const helper: HelperLike & { available: boolean } = {
      available: true,
      call: async <T>(cmd: string) => (cmd === 'displays' ? [{ x: 0, y: 0, width: 1920, height: 1080, primary: true, dpi: 96, name: 'D1' }] : null) as T,
      onEvent: () => () => {},
      dispose: () => {},
    }
    const handler = diagnosticsRoute(helper, () => DEFAULTS, log, '0.10.0')

    const txtRes = mockRes()
    await handler(mockReq(DIAGNOSTICS_ROUTE), txtRes.res)
    expect(txtRes.status()).toBe(200)
    expect(txtRes.headers()['content-type']).toContain('text/plain')
    expect(txtRes.headers()['content-disposition']).toContain('dsh-computer-use-diagnostics-')
    expect(txtRes.body()).toContain('ui_elements:ocr')

    const jsonRes = mockRes()
    await handler(mockReq(`${DIAGNOSTICS_ROUTE}?format=json`), jsonRes.res)
    expect(jsonRes.status()).toBe(200)
    const parsed = JSON.parse(jsonRes.body()) as { ok: boolean; pluginVersion: string; recentCalls: unknown[] }
    expect(parsed.ok).toBe(true)
    expect(parsed.pluginVersion).toBe('0.10.0')
    expect(parsed.recentCalls).toHaveLength(1)
  })
})
