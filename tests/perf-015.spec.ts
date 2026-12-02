import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { Computer, type CallContext, type Settings, type WindowInfo } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController } from '../src/overlay.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'
import type { UiElement } from '../src/target.js'
import { createTools } from '../src/tools.js'

const DISPLAY = { index: 0, x: 0, y: 0, width: 1920, height: 1080, workX: 0, workY: 0, workWidth: 1920, workHeight: 1040, dpi: 96, primary: true }
const WIN: WindowInfo = { hwnd: 501, pid: 601, exe: 'App.exe', title: '工作窗口', className: 'Window', path: 'C:\\App.exe', x: 200, y: 120, width: 900, height: 640, minimized: false, maximized: false, foreground: true }
const WIN2: WindowInfo = { hwnd: 502, pid: 602, exe: 'Other.exe', title: '另一窗口', className: 'Window', path: 'C:\\Other.exe', x: 200, y: 120, width: 900, height: 640, minimized: false, maximized: false, foreground: true }

function makeHarness(
  overrides: Partial<Settings>,
  handler: (cmd: string, args: Record<string, unknown>) => unknown,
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
  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: true, windowChangeGuard: false, ...overrides })
  const access = new AccessControl()
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, access, overlay, () => settings)
  const makeCall = (session = 's1'): CallContext => ({
    session, agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true,
  })
  const tools = createTools({
    computer,
    async saveImage(shot, name) {
      return { attachmentId: `att-${name}`, mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } as never
    },
    async context(exec) { return makeCall((exec as { session?: string } | undefined)?.session ?? 's1') },
  })
  return { calls, computer, tools, makeCall }
}

describe('0.15.0: Tiered UIA lookup, verified control patterns, adaptive feedback, and window-scoped settle', () => {
  it('uses native exactName PropertyCondition in ui_find for plain targets like "保存" without role prefix', async () => {
    const saveBtn: UiElement = { role: 'Button', name: '保存', runtimeId: '42,10', x: 400, y: 300, width: 80, height: 32, windowHwnd: WIN.hwnd }
    const { tools, calls } = makeHarness({ autoScreenshot: false }, (cmd, args) => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'ui_find' && args.name === '保存') return { ...WIN, elements: [saveBtn], truncated: false }
      if (cmd === 'act') return { performed: true, verified: true }
      return {}
    })
    const computerTool = tools.find(t => t.name === 'computer')!
    const out = await computerTool.execute({ action: 'left_click', target: '保存' }, {} as never) as { text: string }
    expect(out.text).toContain('Invoked')
    expect(calls.some(c => c.cmd === 'ui_find' && c.args.name === '保存')).toBe(true)
    // Never fell back to a full UIA tree dump!
    expect(calls.some(c => c.cmd === 'ui')).toBe(false)
  })

  it('does not trust truncated ui_find results for uniqueness and falls back to full UIA', async () => {
    const btnA: UiElement = { role: 'Button', name: '确定', runtimeId: '42,1', x: 300, y: 300, width: 60, height: 30, windowHwnd: WIN.hwnd }
    const btnB: UiElement = { role: 'Button', name: '确定', runtimeId: '42,2', x: 420, y: 300, width: 60, height: 30, windowHwnd: WIN.hwnd }
    const { tools, calls } = makeHarness({ autoScreenshot: false }, (cmd, args) => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'ui_find' && args.name === '确定') return { ...WIN, elements: [btnA], truncated: true }
      if (cmd === 'ui') return { ...WIN, elements: [btnA, btnB] }
      return {}
    })
    const computerTool = tools.find(t => t.name === 'computer')!
    await expect(computerTool.execute({ action: 'left_click', target: '确定' }, {} as never)).rejects.toThrow(/matches 2 controls/i)
    expect(calls.some(c => c.cmd === 'ui')).toBe(true)
  })

  it('skips settle and screenshot automatically on verified ui_action (feedback: auto), and captures when feedback: screenshot', async () => {
    const chk: UiElement = { role: 'CheckBox', name: '自动保存', runtimeId: '42,99', x: 320, y: 260, width: 24, height: 24, checked: false, windowHwnd: WIN.hwnd }
    const { tools, calls } = makeHarness({ autoScreenshot: true }, (cmd, args) => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'ui_find') return { ...WIN, elements: [chk], truncated: false }
      if (cmd === 'act' && args.action === 'set_checked') return { performed: true, changed: true, checked: true, toggleState: 'On', verified: true }
      if (cmd === 'settle') return { ms: 200, stable: true }
      if (cmd === 'screenshot') return { data: Buffer.from([1, 2, 3]).toString('base64'), width: 1280, height: 720 }
      return {}
    })
    const computerTool = tools.find(t => t.name === 'computer')!
    const fastOut = await computerTool.execute({ action: 'ui_action', target: 'checkbox:自动保存', operation: 'set_checked', checked: true }, {} as never) as { text: string; image?: unknown }
    expect(fastOut.text).toContain('verified via UIA; skipped screenshot')
    expect(fastOut.image).toBeUndefined()
    expect(calls.filter(c => c.cmd === 'screenshot')).toHaveLength(0)
    expect(calls.filter(c => c.cmd === 'settle')).toHaveLength(0)

    const visOut = await computerTool.execute({ action: 'ui_action', target: 'checkbox:自动保存', operation: 'set_checked', checked: true, feedback: 'screenshot' }, {} as never) as { text: string; image?: unknown }
    expect(visOut.image).toBeDefined()
    expect(calls.filter(c => c.cmd === 'screenshot')).toHaveLength(1)
  })

  it('supports feedback: "none" and feedback: "diff" to bypass screenshots on regular actions', async () => {
    const { tools, calls } = makeHarness({ autoScreenshot: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'keys') return {}
      if (cmd === 'ui') return { ...WIN, elements: [{ role: 'Button', name: '保存', runtimeId: '1', x: 300, y: 200, width: 80, height: 30 }] }
      return {}
    })
    const computerTool = tools.find(t => t.name === 'computer')!
    const noneOut = await computerTool.execute({ action: 'key', text: 'ctrl+s', feedback: 'none' }, {} as never) as { text: string; image?: unknown }
    expect(noneOut.image).toBeUndefined()
    expect(calls.filter(c => c.cmd === 'screenshot')).toHaveLength(0)

    const diffOut = await computerTool.execute({ action: 'key', text: 'ctrl+s', feedback: 'diff' }, {} as never) as { text: string; image?: unknown }
    expect(diffOut.image).toBeUndefined()
    expect(diffOut.text).toContain('App.exe:')
    expect(calls.filter(c => c.cmd === 'screenshot')).toHaveLength(0)
  })

  it('scopes repeat UIA click physical fallback by hwnd/session and protects non-idempotent buttons like 提交/删除', async () => {
    let activeWin = WIN
    let buttonName = '提交订单'
    const { computer, calls, makeCall } = makeHarness({ autoScreenshot: false, elementFirstClick: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return activeWin
      if (cmd === 'windows') return [activeWin]
      if (cmd === 'ui_point_click') return { ok: true, mechanism: 'invoke', role: 'Button', name: buttonName }
      if (cmd === 'click') return { x: 300, y: 300, repeat: 2 }
      return {}
    })
    // Non-idempotent "提交订单" must NEVER auto-fallback to physical click on retry
    await computer.run({ action: 'left_click', coordinate: [300, 300] }, makeCall('s-safe'))
    await computer.run({ action: 'left_click', coordinate: [300, 300] }, makeCall('s-safe'))
    expect(calls.filter(c => c.cmd === 'click')).toHaveLength(0)

    // Different window at the same coordinates must NOT trigger fallback from prior window
    buttonName = '通讯录'
    await computer.run({ action: 'left_click', coordinate: [400, 400] }, makeCall('s-tab'))
    activeWin = WIN2
    await computer.run({ action: 'left_click', coordinate: [400, 400] }, makeCall('s-tab'))
    expect(calls.filter(c => c.cmd === 'click')).toHaveLength(0)

    // Same window + same session + idempotent button DOES upgrade to physical click
    await computer.run({ action: 'left_click', coordinate: [400, 400] }, makeCall('s-tab'))
    expect(calls.filter(c => c.cmd === 'click')).toHaveLength(1)
  })

  it('scopes settle rect to the foreground target window instead of the entire display', async () => {
    const { computer, calls, makeCall } = makeHarness({ autoScreenshot: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'windows') return [WIN]
      if (cmd === 'settle') return { ms: 350, stable: true, changed: true }
      if (cmd === 'screenshot') return { data: Buffer.from([1, 2, 3]).toString('base64'), width: 1280, height: 720 }
      return {}
    })
    await computer.after([{ action: 'key', text: 'Return' }], makeCall('s-rect'))
    const settleCall = calls.find(c => c.cmd === 'settle')
    expect(settleCall?.args).toMatchObject({ x: WIN.x, y: WIN.y, width: WIN.width, height: WIN.height })
    expect(computer.timingSummary().samples).toBe(1)
  })
})
