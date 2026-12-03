import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AccessControl } from '../src/access.js'
import { findCdpTarget } from '../src/cdp.js'
import { Computer, type CallContext, type Settings, type WindowInfo } from '../src/computer.js'
import type { HelperLike } from '../src/helper-client.js'
import { parseCuCommand, parseCuRevokeTarget } from '../src/index.js'
import { MacroStore, extractMacroParams, renderMacroActions } from '../src/macros.js'
import type { OverlayController } from '../src/overlay.js'
import { WINDOWS_ROUTE, windowsRoute } from '../src/routes.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'
import { SkillStore } from '../src/skills.js'
import { createTools } from '../src/tools.js'
import { checkForUpdate, compareSemver } from '../src/update-check.js'

const DISPLAY = { index: 0, x: 0, y: 0, width: 1280, height: 720, workX: 0, workY: 0, workWidth: 1280, workHeight: 680, dpi: 96, primary: true }
const WIN: WindowInfo = { hwnd: 101, pid: 202, exe: 'notepad.exe', title: 'notes.txt - 记事本', className: 'Notepad', path: 'C:\\Windows\\notepad.exe', x: 100, y: 100, width: 800, height: 600, minimized: false, maximized: false, foreground: true }

function makeOverlay(): OverlayController {
  return {
    controller: undefined,
    paused: false,
    async begin() {},
    async status() {},
    async yieldToUser() { return false },
    isRememberedWebWindow() { return false },
    isWorkTab() { return true },
    rememberWorkTab() {},
    userTypedSince() { return false },
  } as unknown as OverlayController
}

function makeCall(): CallContext {
  return { session: 'sess-011', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true }
}

function makeHarness(overrides: Partial<Settings>, handler: (cmd: string, args: Record<string, unknown>) => unknown) {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  const helper: HelperLike = {
    async call<T>(cmd: string, args: Record<string, unknown> = {}) {
      calls.push({ cmd, args })
      return handler(cmd, args) as T
    },
  }
  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: false, ...overrides })
  const access = new AccessControl()
  const computer = new Computer(helper, access, makeOverlay(), () => settings)
  return { calls, computer, access, helper }
}

describe('0.11.0 features: macros, update check, revoke, CDP, and passive windows', () => {
  it('saves, parameterizes, replays, and deletes action macros', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-macros-'))
    const store = new MacroStore(dir)
    expect(extractMacroParams([
      { action: 'type', target: '输入框:{{field}}', text: '{{value}}' },
      { action: 'left_click', target: '提交' },
    ])).toEqual(['field', 'value'])

    const saved = store.save({
      name: '快速填表',
      app: 'Chrome',
      description: '填写姓名并提交',
      actions: [
        { action: 'type', target: '{{field}}', text: '{{value}}', replace: true },
        { action: 'left_click', target: '提交' },
      ],
    })
    expect(saved.params).toEqual(['field', 'value'])
    expect(store.list()).toHaveLength(1)

    const rendered = renderMacroActions(saved.actions, { field: '姓名', value: '张三' })
    expect(rendered[0]).toMatchObject({ target: '姓名', text: '张三', replace: true })
    expect(() => renderMacroActions(saved.actions, { field: '姓名' })).toThrow(/missing required parameter.*value/i)

    expect(store.remove('快速填表')).toBe(true)
    expect(store.list()).toHaveLength(0)
  })

  it('compares semver and races npmjs + npmmirror concurrently', async () => {
    expect(compareSemver('0.11.0', '0.10.0')).toBeGreaterThan(0)
    expect(compareSemver('0.10.0', '0.10.0')).toBe(0)
    expect(compareSemver('0.9.9', '0.10.0')).toBeLessThan(0)

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes('npmjs.org')) throw new Error('timeout')
      return new Response(JSON.stringify({ version: '0.12.0' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const res = await checkForUpdate('0.11.0', mockFetch)
    expect(res).toEqual({ current: '0.11.0', latest: '0.12.0', hasUpdate: true, source: 'npmmirror' })
  })

  it('revokes granted apps by alias or wildcard and parses /cu stop & revoke', () => {
    const access = new AccessControl()
    access.grant('s1', ['notepad', 'chrome'])
    expect(access.revoke('s1', '记事本')).toEqual(['notepad'])
    expect(access.granted('s1')).toEqual(['chrome'])
    expect(access.revoke('s1', 'all')).toEqual(['chrome'])
    expect(access.granted('s1')).toEqual([])

    expect(parseCuCommand('stop')).toBe('stop')
    expect(parseCuCommand('revoke chrome')).toBe('revoke')
    expect(parseCuRevokeTarget('revoke 微信')).toBe('微信')
  })

  it('filters DSH host windows and supports query matching in passive windowsRoute', async () => {
    const helper: HelperLike = {
      async call<T>() {
        return [
          { ...WIN, exe: 'DeepSeek Harness.exe', title: 'DeepSeek Harness' },
          WIN,
          { ...WIN, hwnd: 102, pid: 303, exe: 'chrome.exe', title: 'GitHub - dsh-computer-use' },
        ] as T
      },
    }
    const handler = windowsRoute(helper)
    const req = Object.assign(new EventEmitter(), { method: 'GET', url: `${WINDOWS_ROUTE}?q=github` }) as unknown as IncomingMessage
    let raw = ''
    const res = {
      headersSent: false,
      writeHead() { this.headersSent = true; return this },
      end(b?: string) { raw = b ?? '' },
      destroy() {},
    } as unknown as ServerResponse
    await handler(req, res)
    const body = JSON.parse(raw) as { ok: boolean; windows: Array<{ exe: string; hwnd: number }> }
    expect(body.ok).toBe(true)
    expect(body.windows).toHaveLength(1)
    expect(body.windows[0]).toMatchObject({ exe: 'chrome.exe', hwnd: 102 })
  })

  it('skips protected harness tabs when probing CDP targets', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify([
      { id: '1', type: 'page', title: 'DeepSeek Harness', url: 'http://127.0.0.1:3456/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/1' },
      { id: '2', type: 'page', title: 'Dashboard', url: 'https://example.com/dash', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/2' },
    ]), { status: 200 })) as unknown as typeof fetch
    try {
      const hit = await findCdpTarget({ ports: [9222], harnessUrl: 'http://127.0.0.1:3456' })
      expect(hit?.target.id).toBe('2')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('0.11.0 Computer engine guards, Set-of-Marks, replace typing, and element-first click', () => {
  it('blocks automated typing into password fields (UIA/ES_PASSWORD)', async () => {
    const { computer } = makeHarness({ protectPasswords: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'password_focus') return { password: true, reason: 'win32_es_password', name: '密码' }
      return {}
    })
    await expect(computer.run({ action: 'type', text: 'super-secret' }, makeCall())).rejects.toThrow(/password/i)
  })

  it('selects all with Ctrl+A before typing when replace: true', async () => {
    const { calls, computer } = makeHarness({ protectPasswords: true, typingMode: 'type' }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return WIN
      if (cmd === 'password_focus') return { password: false }
      if (cmd === 'keys' || cmd === 'type') return {}
      return {}
    })
    const out = await computer.run({ action: 'type', text: 'new value', replace: true }, makeCall())
    expect(out.text).toContain('replaced existing text')
    expect(calls.some(c => c.cmd === 'keys')).toBe(true)
    expect(calls.some(c => c.cmd === 'type')).toBe(true)
  })

  it('uses element-first background UIA click before physical click, and passes restorePointer when falling back', async () => {
    const bg = makeHarness({ elementFirstClick: true, windowChangeGuard: false }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'ui_point_click') return { ok: true, mechanism: 'invoke', role: 'Button', name: '确定' }
      return {}
    })
    const res1 = await bg.computer.run({ action: 'left_click', coordinate: [400, 300] }, makeCall())
    expect(res1.text).toContain('Invoked Button "确定"')
    expect(bg.calls.some(c => c.cmd === 'click')).toBe(false)

    const phys = makeHarness({ elementFirstClick: true, restorePointer: true, windowChangeGuard: false }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'ui_point_click') return { ok: false, role: 'Text', name: '发表时间' }
      if (cmd === 'click') return { x: 400, y: 300, repeat: 1 }
      return {}
    })
    const fallback = await phys.computer.run({ action: 'left_click', coordinate: [400, 300] }, makeCall())
    expect(fallback.text).toContain('Text "发表时间"')
    const clickCall = phys.calls.find(c => c.cmd === 'click')
    expect(clickCall?.args.restorePointer).toBe(true)
  })

  it('guards coordinate clicks with WINDOW_CHANGED when foreground window moves or is occluded', async () => {
    let curWin = { ...WIN }
    let pointWin = { ...WIN }
    const { computer } = makeHarness({ windowChangeGuard: true, elementFirstClick: false }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return curWin
      if (cmd === 'window_at') return pointWin
      if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720 }
      if (cmd === 'click') return { x: 400, y: 300, repeat: 1 }
      return {}
    })
    await computer.takeScreenshot({ force: true })
    // Window moved by 120px since screenshot -> must refuse
    curWin = { ...WIN, x: WIN.x + 120 }
    await expect(computer.run({ action: 'left_click', coordinate: [400, 300] }, makeCall())).rejects.toThrow(/WINDOW_CHANGED.*moved or resized/i)

    // Window back in place, but a popup covers (400, 300) -> must refuse
    curWin = { ...WIN }
    pointWin = { ...WIN, hwnd: 999, pid: 888, exe: 'Toast.exe', title: '系统通知' }
    await expect(computer.run({ action: 'left_click', coordinate: [400, 300] }, makeCall())).rejects.toThrow(/WINDOW_CHANGED.*covered by Toast\.exe/i)
  })

  it('supports ui_elements({ marks: true }) and targeting "#2" plus macro replay through tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-tools-011-'))
    const macros = new MacroStore(join(dir, 'macros'))
    const skills = new SkillStore(join(dir, 'builtin'), join(dir, 'user'))
    const { calls, computer } = makeHarness({ elementFirstClick: false, windowChangeGuard: false }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return WIN
      if (cmd === 'marks') {
        return {
          ...WIN,
          data: Buffer.from('fake-jpeg').toString('base64'),
          width: 1280,
          height: 720,
          elements: [
            { role: 'Button', name: '取消', x: 200, y: 200, width: 80, height: 30, mark: 1 },
            { role: 'Button', name: '保存', x: 320, y: 200, width: 80, height: 30, mark: 2, runtimeId: '1,2' },
          ],
        }
      }
      if (cmd === 'act') return { performed: true }
      if (cmd === 'password_focus') return { password: false }
      if (cmd === 'keys' || cmd === 'type') return {}
      return {}
    })
    const tools = createTools({
      computer,
      skills,
      macros,
      async saveImage(shot, name) {
        return { attachmentId: 'att-marks', mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } as never
      },
      async context() { return makeCall() },
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const compTool = tools.find(t => t.name === 'computer')!
    const skillTool = tools.find(t => t.name === 'app_skill')!
    const batchTool = tools.find(t => t.name === 'computer_batch')!

    const marksOut = await uiTool.execute({ marks: true }, {} as never) as { text: string; image?: unknown }
    expect(marksOut.text).toContain('[#2] Button "保存"')
    expect(marksOut.image).toBeDefined()

    const clickOut = await compTool.execute({ action: 'left_click', target: '#2' }, {} as never) as { text: string }
    expect(clickOut.text).toContain('Invoked on Button "保存"')
    expect(calls.some(c => c.cmd === 'act')).toBe(true)

    const saveOut = await skillTool.execute({
      action: 'save_macro',
      macro: '问候',
      actions: [{ action: 'type', text: 'Hi {{who}}' }],
    }, {} as never) as { text: string }
    expect(saveOut.text).toContain('Saved macro "问候"')

    const replayOut = await batchTool.execute({ macro: '问候', params: { who: 'DSH' }, finish: 'none' }, {} as never) as { text: string }
    expect(replayOut.text).toContain('All 1 actions done')
    expect(calls.some(c => c.cmd === 'type' && c.args.text === 'Hi DSH')).toBe(true)
  })
})
