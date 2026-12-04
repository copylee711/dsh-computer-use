import { describe, expect, it, vi } from 'vitest'
import { AccessControl } from '../src/access.js'
import { findCdpTarget } from '../src/cdp.js'
import { Computer, type CallContext, type Settings, type WindowInfo } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { DesktopLease } from '../src/lease.js'
import { OverlayController } from '../src/overlay.js'
import { promptText } from '../src/prompt.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'
import type { UiElement } from '../src/target.js'
import { createTools } from '../src/tools.js'
import { UiDiffTracker } from '../src/ui-diff.js'

const DISPLAY = { index: 0, x: 0, y: 0, width: 1920, height: 1080, workX: 0, workY: 0, workWidth: 1920, workHeight: 1040, dpi: 96, primary: true }
const WIN: WindowInfo = { hwnd: 301, pid: 401, exe: 'Settings.exe', title: '系统设置', className: 'ApplicationFrameWindow', path: 'C:\\Windows\\Settings.exe', x: 100, y: 100, width: 1000, height: 700, minimized: false, maximized: false, foreground: true }
const WORD: WindowInfo = { hwnd: 302, pid: 402, exe: 'WINWORD.EXE', title: '报告.docx - Word', className: 'OpusApp', path: 'C:\\Office\\WINWORD.EXE', x: 100, y: 100, width: 1200, height: 800, minimized: false, maximized: false, foreground: true }

function makeHarness(
  overrides: Partial<Settings>,
  handler: (cmd: string, args: Record<string, unknown>) => unknown,
  options: { lease?: DesktopLease; hasOfficePlugin?: () => boolean } = {},
) {
  const listeners = new Set<(e: HelperEvent) => void>()
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  const helper: HelperLike = {
    async call<T>(cmd: string, args: Record<string, unknown> = {}) {
      calls.push({ cmd, args })
      return handler(cmd, args) as T
    },
    onEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    dispose() {},
  }
  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: false, windowChangeGuard: false, ...overrides })
  const access = new AccessControl()
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, access, overlay, () => settings, options.lease)
  const makeCall = (session = 's1'): CallContext => ({
    session, agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true,
  })
  const tools = createTools({
    computer,
    ...(options.hasOfficePlugin ? { hasOfficePlugin: options.hasOfficePlugin } : {}),
    async saveImage(shot, name) {
      return { attachmentId: `att-${name}`, mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } as never
    },
    async context(exec) { return makeCall((exec as { session?: string } | undefined)?.session ?? 's1') },
  })
  const emit = (e: HelperEvent) => { for (const fn of listeners) fn(e) }
  return { calls, computer, access, overlay, tools, makeCall, emit }
}

describe('0.14.0: Complete DesktopLease coverage, scoped UiDiff, and CDP duplicate guard', () => {
  it('enforces DesktopLease across open_application, windows mutations, and switch_display', async () => {
    const lease = new DesktopLease(5_000, 80)
    const { tools } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY, { ...DISPLAY, index: 1, x: 1920, primary: false }]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'focus') return { ...WIN, focused: true }
      return {}
    }, { lease })

    let unlock!: () => void
    const held = new Promise<void>(r => { unlock = r })
    const owner = lease.withLease('sess-owner', undefined, async () => { await held })

    const openTool = tools.find(t => t.name === 'open_application')!
    const winTool = tools.find(t => t.name === 'windows')!
    const dispTool = tools.find(t => t.name === 'switch_display')!

    await expect(openTool.execute({ name: 'Settings' }, { session: 'sess-other' } as never)).rejects.toThrow(/DESKTOP_BUSY.*sess-owner/)
    await expect(winTool.execute({ action: 'focus', hwnd: WIN.hwnd }, { session: 'sess-other' } as never)).rejects.toThrow(/DESKTOP_BUSY.*sess-owner/)
    await expect(dispTool.execute({ index: 1 }, { session: 'sess-other' } as never)).rejects.toThrow(/DESKTOP_BUSY.*sess-owner/)

    unlock()
    await owner
    lease.release('sess-owner')

    const switched = await dispTool.execute({ index: 1 }, { session: 'sess-other' } as never) as { text: string }
    expect(switched.text).toContain('Switched to display 1')
  })

  it('isolates UiDiffTracker by sessionId + queryProfile and matches stably by runtimeId', () => {
    const tracker = new UiDiffTracker()
    const base: UiElement[] = [
      { role: 'CheckBox', name: '自动保存', runtimeId: '42,100', x: 100, y: 100, width: 120, height: 24, checked: false },
      { role: 'Button', name: '确定', runtimeId: '42,101', x: 200, y: 200, width: 80, height: 30 },
    ]
    const sA1 = tracker.diff({ sessionId: 'A', hwnd: 301, pid: 401, queryProfile: '0:120' }, '设置', base)
    expect(sA1.isBaseline).toBe(true)

    // Session B on the exact same HWND MUST get its own baseline (not diffed against Session A!)
    const sB1 = tracker.diff({ sessionId: 'B', hwnd: 301, pid: 401, queryProfile: '0:120' }, '设置', base)
    expect(sB1.isBaseline).toBe(true)

    // Different queryProfile in Session A MUST get its own baseline
    const sAInc = tracker.diff({ sessionId: 'A', hwnd: 301, pid: 401, queryProfile: '1:120' }, '设置', base)
    expect(sAInc.isBaseline).toBe(true)

    // Moving + toggling control with same runtimeId is tracked as "changed" (NOT remove+add!)
    const moved: UiElement[] = [
      { role: 'CheckBox', name: '自动保存', runtimeId: '42,100', x: 400, y: 500, width: 120, height: 24, checked: true },
      { role: 'Button', name: '确定', runtimeId: '42,101', x: 200, y: 200, width: 80, height: 30 },
    ]
    const sA2 = tracker.diff({ sessionId: 'A', hwnd: 301, pid: 401, queryProfile: '0:120' }, '设置', moved)
    expect(sA2.isBaseline).toBe(false)
    expect(sA2.added).toHaveLength(0)
    expect(sA2.removed).toHaveLength(0)
    expect(sA2.changed).toHaveLength(1)
    expect(sA2.changed[0]?.changes).toContain('unchecked -> checked')
    expect(sA2.changed[0]?.changes).toContain('moved')

    tracker.clearSession('A')
    expect(tracker.diff({ sessionId: 'A', hwnd: 301, pid: 401, queryProfile: '0:120' }, '设置', moved).isBaseline).toBe(true)
  })

  it('refuses to pick between duplicate-titled CDP tabs', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify([
      { id: 'doc1', type: 'page', title: '未命名文档', url: 'https://docs.example/1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/doc1' },
      { id: 'doc2', type: 'page', title: '未命名文档', url: 'https://docs.example/2', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/doc2' },
    ]), { status: 200 })) as unknown as typeof fetch
    try {
      const hit = await findCdpTarget({ ports: [9222], titleHint: '未命名文档 - Google Chrome' })
      expect(hit).toBeUndefined()
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('0.14.0: C# targeted ui_find, idempotent ui_action, and dsh-office synergy', () => {
  it('uses fast C# ui_find for ui_elements({ query, role }) and targeted automationId/role lookups', async () => {
    const { calls, tools } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'ui_find') {
        return {
          ...WIN,
          elements: [
            { role: 'CheckBox', name: '自动保存', automationId: 'AutoSaveToggle', runtimeId: '42,100', x: 200, y: 200, width: 120, height: 24, checked: false },
          ],
        }
      }
      if (cmd === 'act') return { performed: true, changed: true, checked: true }
      return {}
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const compTool = tools.find(t => t.name === 'computer')!

    const found = await uiTool.execute({ query: '自动保存', role: 'CheckBox' }, {} as never) as { text: string }
    expect(found.text).toContain('1 matching elements (role=CheckBox, query="自动保存")')
    expect(found.text).toContain('CheckBox "自动保存"')
    expect(calls.some(c => c.cmd === 'ui_find')).toBe(true)
    expect(calls.some(c => c.cmd === 'ui')).toBe(false)

    // Idempotent set_checked via ui_action
    const actOut = await compTool.execute({
      action: 'ui_action',
      target: 'id:AutoSaveToggle',
      operation: 'set_checked',
      checked: true,
    }, {} as never) as { text: string }
    expect(actOut.text).toContain('Set checked on CheckBox "自动保存"')
    const actCall = calls.find(c => c.cmd === 'act')
    expect(actCall?.args).toMatchObject({ action: 'set_checked', checked: true, runtimeId: '42,100' })
  })

  it('refuses ui_action set_value on password fields', async () => {
    const { tools } = makeHarness({ protectPasswords: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'ui_find') {
        return {
          ...WIN,
          elements: [
            { role: 'Edit', name: '密码', automationId: 'PwdBox', runtimeId: '42,999', x: 200, y: 260, width: 160, height: 28, password: true },
          ],
        }
      }
      return {}
    })
    const compTool = tools.find(t => t.name === 'computer')!
    await expect(compTool.execute({
      action: 'ui_action',
      target: 'id:PwdBox',
      operation: 'set_value',
      value: 'top-secret',
    }, {} as never)).rejects.toThrow(/password/i)
  })

  it('injects @copylee/dsh-office COM synergy hint only when dsh-office is active', async () => {
    expect(promptText('allow-all', { hasOfficePlugin: false })).not.toContain('@copylee/dsh-office')
    expect(promptText('allow-all', { hasOfficePlugin: true })).toContain('@copylee/dsh-office')
    expect(promptText('allow-all')).toContain('do not need to call list_granted_applications')

    const { tools } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WORD
      if (cmd === 'windows') return [WORD]
      if (cmd === 'focus') return { ...WORD, focused: true }
      return {}
    }, { hasOfficePlugin: () => true })
    const openTool = tools.find(t => t.name === 'open_application')!
    const out = await openTool.execute({ name: 'Word' }, {} as never) as { text: string }
    expect(out.text).toContain('@copylee/dsh-office COM tools are active')
  })
})

describe('0.14.0: Skip-wait early wakeup and stop-control return to DSH', () => {
  it('wakes wait({ duration }) immediately on skip_wait event and toggles overlay_waiting', async () => {
    const { computer, calls, makeCall, emit } = makeHarness({}, async cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'settle') {
        // Simulate a long settle loop that hasn't settled yet
        await new Promise(r => setTimeout(r, 5_000))
        return { ms: 5_000 }
      }
      return {}
    })
    const started = Date.now()
    const pending = computer.run({ action: 'wait', duration: 20 }, makeCall('s-skip-1'))
    await new Promise(r => setTimeout(r, 80))
    emit({ event: 'skip_wait', reason: 'button' })
    const res = await pending
    expect(Date.now() - started).toBeLessThan(1500)
    expect(res.text).toMatch(/Wait skipped early by the user/i)
    const waitingCalls = calls.filter(c => c.cmd === 'overlay_waiting').map(c => c.args.waiting)
    expect(waitingCalls).toEqual([true, false])
  })

  it('keeps the pill counting across back-to-back waits, and restarts after another action', async () => {
    const { computer, calls, makeCall } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'settle') return { ms: 900, changed: true }
      return {}
    })
    await computer.run({ action: 'wait', duration: 1 }, makeCall('s-chain'))
    await computer.run({ action: 'wait', duration: 1 }, makeCall('s-chain'))
    await computer.run({ action: 'screenshot' }, makeCall('s-chain')).catch(() => {})
    await computer.run({ action: 'wait', duration: 1 }, makeCall('s-chain'))
    await computer.run({ action: 'key', text: 'a' }, makeCall('s-chain')).catch(() => {})
    await computer.run({ action: 'wait', duration: 1 }, makeCall('s-chain'))
    const starts = calls.filter(c => c.cmd === 'overlay_waiting' && c.args.waiting === true).map(c => c.args.continued === true)
    expect(starts).toEqual([false, true, true, false])
  })

  it('wakes wait({ until: text:..., gone: true }) immediately on skip_wait without throwing Cancelled', async () => {
    const { computer, calls, makeCall, emit } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'text') return { ...WIN, text: '正在思考中...', source: 'uia', truncated: false }
      return {}
    })
    const started = Date.now()
    const pending = computer.run({ action: 'wait', until: 'text:正在思考', gone: true, duration: 60 }, makeCall('s-skip-2'))
    await new Promise(r => setTimeout(r, 120))
    emit({ event: 'skip_wait', reason: 'button' })
    const res = await pending
    expect(Date.now() - started).toBeLessThan(1500)
    expect(res.text).toMatch(/Wait for "正在思考" skipped early by the user/i)
    const waitingCalls = calls.filter(c => c.cmd === 'overlay_waiting').map(c => c.args.waiting)
    expect(waitingCalls).toEqual([true, false])
  })

  it('stop button stops computer control and returns to DSH without cancelling the agent, then re-enables on idle', async () => {
    let cancelled = 0
    const agent = { cancel() { cancelled++ } }
    const { computer, overlay, calls, emit } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'text') return { ...WIN, text: '正在思考中...', source: 'uia', truncated: false }
      return {}
    })
    const call: CallContext = { session: 's-stop', agent, signal: new AbortController().signal, vision: true, autoApprove: true }
    const pending = computer.run({ action: 'wait', until: 'text:正在思考', gone: true, duration: 60 }, call)
    await new Promise(r => setTimeout(r, 100))
    emit({ event: 'stop', reason: 'button' })
    await expect(pending).rejects.toThrow(/stopped computer control and returned to DeepSeek Harness/i)
    expect(cancelled).toBe(0)
    expect(calls.some(c => c.cmd === 'overlay_hide')).toBe(true)
    // Subsequent desktop actions in the same turn are refused cleanly
    await expect(computer.run({ action: 'screenshot' }, call)).rejects.toThrow(/stopped computer control and returned to DeepSeek Harness/i)
    // Clearing on idle allows the next user turn to control the computer again
    overlay.clearControlStopped(agent)
    const nextRes = await computer.run({ action: 'cursor_position' }, call)
    expect(nextRes.text).toMatch(/Cursor at/i)
  })
})

describe('0.14.1: Repeat UIA invoke physical-click fallback & waitForChange settle', () => {
  it('upgrades a retried left_click at the same spot from silent UIA invoke to a physical click', async () => {
    const { computer, calls, makeCall } = makeHarness({ uiaPointClick: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'ui_point_click') return { ok: true, mechanism: 'invoke', role: 'Button', name: '通讯录' }
      if (cmd === 'click') return { x: 160, y: 184, repeat: 2 }
      return {}
    })
    const first = await computer.run({ action: 'left_click', coordinate: [160, 184] }, makeCall('s-wechat'))
    expect(first.text).toContain('Invoked Button "通讯录"')
    expect(calls.filter(c => c.cmd === 'ui_point_click')).toHaveLength(1)
    expect(calls.filter(c => c.cmd === 'click')).toHaveLength(0)

    // Retrying the same spot within 30s bypasses ui_point_click and executes a real physical click.
    const second = await computer.run({ action: 'left_click', coordinate: [162, 185] }, makeCall('s-wechat'))
    expect(second.text).toContain('physical click after prior UIA invoke')
    expect(calls.filter(c => c.cmd === 'ui_point_click')).toHaveLength(1)
    expect(calls.filter(c => c.cmd === 'click')).toHaveLength(1)
  })

  it('passes waitForChange: true for long waits (>=4s) and false/omitted for short waits (<4s)', async () => {
    const { computer, calls, makeCall } = makeHarness({}, (cmd, args) => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'settle') {
        return args.waitForChange ? { ms: 4200, stable: true, changed: true } : { ms: 900, stable: true, changed: false }
      }
      return {}
    })
    const longRes = await computer.run({ action: 'wait', duration: 10 }, makeCall('s-wait-long'))
    const shortRes = await computer.run({ action: 'wait', duration: 2 }, makeCall('s-wait-short'))
    const settles = calls.filter(c => c.cmd === 'settle')
    expect(settles[0]?.args.waitForChange).toBe(true)
    expect(settles[0]?.args.quietMs).toBe(700)
    expect(settles[0]?.args.checkpointMs).toBe(3500)
    expect(settles[0]?.args.noChangeMaxMs).toBe(3000)
    expect(longRes.text).toMatch(/screen updated and settled/i)
    expect(settles[1]?.args.waitForChange).toBeUndefined()
    expect(shortRes.text).toMatch(/settled early/i)
  })

  it('reports progress checkpoint when the screen keeps updating during a long wait', async () => {
    const { computer, makeCall } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'settle') return { ms: 3800, stable: false, changed: true, checkpoint: true }
      return {}
    })
    const res = await computer.run({ action: 'wait', duration: 25 }, makeCall('s-wait-ckpt'))
    expect(res.text).toMatch(/progress checkpoint while still changing/i)
  })

  it('awaits overlay_waiting(true) before settle starts and exposes awaitingModel LLM phase', async () => {
    const order: string[] = []
    const agent = { cancel() {} }
    const { computer, overlay, calls } = makeHarness({}, async (cmd, args) => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'overlay_waiting' && args.waiting === true) {
        await new Promise(r => setTimeout(r, 40))
        order.push('waiting_true_done')
        return {}
      }
      if (cmd === 'settle') {
        order.push('settle_started')
        return { ms: 700, stable: true, changed: true }
      }
      return {}
    })
    const call: CallContext = { session: 's-order', agent, signal: new AbortController().signal, vision: true, autoApprove: true }
    await computer.run({ action: 'wait', duration: 6 }, call)
    expect(order).toEqual(['waiting_true_done', 'settle_started'])

    overlay.awaitingModel(agent)
    expect(calls.some(c => c.cmd === 'overlay_phase' && c.args.phase === 'llm')).toBe(true)
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'checking screen' } })
    expect(calls.some(c => c.cmd === 'overlay_phase' && c.args.phase === '')).toBe(true)
  })
})
