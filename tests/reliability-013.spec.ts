import { describe, expect, it, vi } from 'vitest'
import { AccessControl, appMatches } from '../src/access.js'
import { findCdpTarget, isLocalCdpWsUrl, normalizeBrowserTitle } from '../src/cdp.js'
import { Computer, type CallContext, type Settings, type WindowInfo } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { DesktopLease } from '../src/lease.js'
import { OverlayController } from '../src/overlay.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'
import type { UiElement } from '../src/target.js'
import { createTools } from '../src/tools.js'
import { UiDiffTracker } from '../src/ui-diff.js'

const DISPLAY = { index: 0, x: 0, y: 0, width: 1920, height: 1080, workX: 0, workY: 0, workWidth: 1920, workHeight: 1040, dpi: 96, primary: true }
const CHROME: WindowInfo = { hwnd: 201, pid: 301, exe: 'chrome.exe', title: '工单详情 - Google Chrome', className: 'Chrome_WidgetWin_1', path: 'C:\\Chrome\\chrome.exe', x: 100, y: 80, width: 1200, height: 800, minimized: false, maximized: false, foreground: true }
const BITWARDEN: WindowInfo = { hwnd: 202, pid: 302, exe: 'Bitwarden.exe', title: 'Bitwarden Vault', className: 'Chrome_WidgetWin_1', path: 'C:\\Bitwarden\\Bitwarden.exe', x: 200, y: 120, width: 900, height: 700, minimized: false, maximized: false, foreground: true }

function makeHarness(
  overrides: Partial<Settings>,
  handler: (cmd: string, args: Record<string, unknown>) => unknown,
  lease?: DesktopLease,
) {
  const listeners = new Set<(e: HelperEvent) => void>()
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  const helper: HelperLike = {
    async call<T>(cmd: string, args: Record<string, unknown> = {}) {
      calls.push({ cmd, args })
      return handler(cmd, args) as T
    },
    onEvent(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    dispose() {},
  }
  const emit = (e: HelperEvent) => { for (const fn of listeners) fn(e) }
  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: false, windowChangeGuard: false, ...overrides })
  const access = new AccessControl()
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, access, overlay, () => settings, lease)
  const makeCall = (session = 'sess-a'): CallContext => ({
    session,
    agent: undefined,
    signal: new AbortController().signal,
    vision: true,
    autoApprove: true,
  })
  const tools = createTools({
    computer,
    async saveImage(shot, name) {
      return { attachmentId: `att-${name}`, mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } as never
    },
    async context(exec) {
      const s = (exec as { session?: string } | undefined)?.session ?? 'sess-a'
      return makeCall(s)
    },
  })
  return { calls, emit, computer, access, overlay, tools, makeCall }
}

describe('0.13.0 P0: CDP strict active-tab matching, WS validation, and toggle', () => {
  it('strips browser suffixes and refuses to fall back to pages[0] on mismatch or ambiguity', async () => {
    expect(normalizeBrowserTitle('GitHub - dsh-computer-use - Google Chrome')).toBe('github - dsh-computer-use')
    expect(normalizeBrowserTitle('Dashboard - Microsoft\u200b Edge - Work')).toBe('dashboard')
    expect(isLocalCdpWsUrl('ws://127.0.0.1:9222/devtools/page/1', 9222)).toBe(true)
    expect(isLocalCdpWsUrl('ws://localhost:9222/1', 9222)).toBe(true)
    expect(isLocalCdpWsUrl('ws://127.0.0.1:9999/1', 9222)).toBe(false)
    expect(isLocalCdpWsUrl('ws://evil.example.com:9222/1', 9222)).toBe(false)
    expect(isLocalCdpWsUrl('wss://127.0.0.1:9222/1', 9222)).toBe(false)

    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify([
      { id: 'bank', type: 'page', title: 'Online Banking', url: 'https://bank.example/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/bank' },
      { id: 'ticket', type: 'page', title: '工单详情', url: 'https://tickets.example/42', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/ticket' },
      { id: 'bad-ws', type: 'page', title: 'Spoofed', url: 'https://spoof.example/', webSocketDebuggerUrl: 'ws://evil.example:9222/spoof' },
    ]), { status: 200 })) as unknown as typeof fetch
    try {
      // Exact match after stripping " - Google Chrome"
      const matched = await findCdpTarget({ ports: [9222], titleHint: '工单详情 - Google Chrome' })
      expect(matched?.target.id).toBe('ticket')

      // Mismatched titleHint MUST return undefined instead of leaking pages[0] ("Online Banking")!
      const missed = await findCdpTarget({ ports: [9222], titleHint: '完全不匹配的页面 - Google Chrome' })
      expect(missed).toBeUndefined()

      // Non-loopback WS URL MUST be rejected
      const spoofed = await findCdpTarget({ ports: [9222], titleHint: 'Spoofed' })
      expect(spoofed).toBeUndefined()

      // Multiple pages without titleHint MUST return undefined instead of guessing pages[0]
      const ambiguous = await findCdpTarget({ ports: [9222] })
      expect(ambiguous).toBeUndefined()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('keeps CDP disabled by default unless cdpEnabled is true or cdpPort > 0', async () => {
    expect(resolveConfig({}).cdpEnabled).toBe(false)
    expect(resolveConfig({ cdpPort: 9222 }).cdpEnabled).toBe(true)
    expect(resolveConfig({ cdpEnabled: true }).cdpEnabled).toBe(true)
    expect(resolveConfig({ cdpEnabled: false, cdpPort: 9222 }).cdpEnabled).toBe(false)

    const { tools } = makeHarness({ cdpEnabled: false, cdpPort: 0 }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return CHROME
      return {}
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const out = await uiTool.execute({ cdp: true }, {} as never) as { text: string }
    expect(out.text).toContain('disabled in settings')
  })
})

describe('0.13.0 P1: Tri-state ui_point_click prevents double-submit on timeout/uncertain', () => {
  it('never falls back to physical click when ui_point_click times out or returns uncertain', async () => {
    // Case 1: helper reports uncertain: true (Invoke started and blocked on modal dialog)
    const h1 = makeHarness({ elementFirstClick: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return CHROME
      if (cmd === 'ui_point_click') return { ok: false, uncertain: true, reason: 'uia_invoke_timeout' }
      if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720 }
      if (cmd === 'click') return { x: 400, y: 300, repeat: 1 }
      return {}
    })
    const res1 = await h1.computer.run({ action: 'left_click', coordinate: [400, 300] }, h1.makeCall())
    expect(res1.skipped).toBe(true)
    expect(res1.text).toContain('Uncertain')
    expect(res1.text).toContain('uia_invoke_timeout')
    expect(res1.image).toBeDefined()
    expect(h1.calls.some(c => c.cmd === 'click')).toBe(false)

    // Case 2: helper call throws / times out
    const h2 = makeHarness({ elementFirstClick: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return CHROME
      if (cmd === 'ui_point_click') throw new Error('computer-use helper timed out on "ui_point_click"')
      if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720 }
      if (cmd === 'click') return { x: 400, y: 300, repeat: 1 }
      return {}
    })
    const res2 = await h2.computer.run({ action: 'left_click', coordinate: [400, 300] }, h2.makeCall())
    expect(res2.skipped).toBe(true)
    expect(res2.text).toContain('Physical click was NOT performed')
    expect(h2.calls.some(c => c.cmd === 'click')).toBe(false)
  })
})

describe('0.13.0 P1: Auto-invalidating Set-of-Marks (#N)', () => {
  it('expires #N after any mutating action or window title/geometry change', async () => {
    let curWin = { ...CHROME }
    const { tools } = makeHarness({ elementFirstClick: false }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground' || cmd === 'window_at') return curWin
      if (cmd === 'marks') {
        return {
          ...curWin,
          data: Buffer.from('jpg').toString('base64'),
          width: 1280,
          height: 720,
          elements: [
            { role: 'Button', name: '提交', x: 300, y: 300, width: 80, height: 30, mark: 1, runtimeId: '1,1' },
          ],
        }
      }
      if (cmd === 'act') return { performed: true }
      return {}
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const compTool = tools.find(t => t.name === 'computer')!

    // Take marks -> click #1 works once
    await uiTool.execute({ marks: true }, {} as never)
    const first = await compTool.execute({ action: 'left_click', target: '#1' }, {} as never) as { text: string }
    expect(first.text).toContain('Invoked on Button "提交"')

    // Reusing #1 after a mutating action MUST fail with STALE_MARKS
    await expect(compTool.execute({ action: 'left_click', target: '#1' }, {} as never)).rejects.toThrow(/STALE_MARKS/)

    // Refresh marks, then change window title -> #1 MUST fail with STALE_MARKS
    await uiTool.execute({ marks: true }, {} as never)
    curWin = { ...CHROME, title: '提交成功 - Google Chrome' }
    await expect(compTool.execute({ action: 'left_click', target: '#1' }, {} as never)).rejects.toThrow(/STALE_MARKS/)
  })
})

describe('0.13.0 P0/P1: Tighter appMatches and unified read/observe access control', () => {
  it('rejects false-positive substring matches while preserving product/separator matches', () => {
    expect(appMatches('code', { exe: 'Code.exe', title: 'VS Code' })).toBe(true)
    expect(appMatches('code', { exe: 'barcode.exe', title: 'Barcode Scanner' })).toBe(false)
    expect(appMatches('code', { exe: 'encode.exe', title: 'Encoder' })).toBe(false)
    expect(appMatches('app', { exe: 'WhatsApp.exe', title: 'WhatsApp' })).toBe(false)
    expect(appMatches('word', { exe: 'wordpad.exe', title: 'WordPad' })).toBe(false)
    expect(appMatches('Adobe Photoshop', { exe: 'Photoshop.exe', title: 'Photoshop' })).toBe(true)
    expect(appMatches('Clash Verge', { exe: 'clash-verge.exe', title: 'Clash Verge' })).toBe(true)
  })

  it('refuses ui_elements, OCR, text, and clipboard reads on blocked password managers', async () => {
    const { tools } = makeHarness({ accessMode: 'allow-all' }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return BITWARDEN
      if (cmd === 'ui') return { ...BITWARDEN, elements: [] }
      if (cmd === 'ocr') return { ...BITWARDEN, language: 'en', text: 'secret', lines: [] }
      if (cmd === 'text') return { ...BITWARDEN, text: 'secret', length: 6, truncated: false, source: 'text' }
      if (cmd === 'clipboard_get') return { text: 'p@ssword123' }
      return {}
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const clipTool = tools.find(t => t.name === 'clipboard')!

    await expect(uiTool.execute({}, {} as never)).rejects.toThrow(/blocked/i)
    await expect(uiTool.execute({ ocr: true }, {} as never)).rejects.toThrow(/blocked/i)
    await expect(uiTool.execute({ text: true }, {} as never)).rejects.toThrow(/blocked/i)
    await expect(clipTool.execute({ action: 'read' }, {} as never)).rejects.toThrow(/blocked/i)
  })

  it('enforces per-app session grant on clipboard read and CDP DOM reads', async () => {
    const { tools, access } = makeHarness({ accessMode: 'per-app', cdpEnabled: true }, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return CHROME
      if (cmd === 'clipboard_get') return { text: 'hello' }
      return {}
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const clipTool = tools.find(t => t.name === 'clipboard')!

    await expect(clipTool.execute({ action: 'read' }, {} as never)).rejects.toThrow(/not granted/i)
    await expect(uiTool.execute({ cdp: true }, {} as never)).rejects.toThrow(/not granted/i)

    access.grant('sess-a', ['chrome'])
    const clip = await clipTool.execute({ action: 'read' }, {} as never) as { text: string }
    expect(clip.text).toContain('hello')
  })
})

describe('0.13.0 P1: Multi-session DesktopLease isolation', () => {
  it('blocks a competing session while another holds the lease and hands off immediately on release', async () => {
    const lease = new DesktopLease(5_000, 120)
    let releaseWork!: () => void
    const workHeld = new Promise<void>(r => { releaseWork = r })

    const p1 = lease.withLease('sess-1', undefined, async () => {
      await workHeld
      return 'done-1'
    })

    // While sess-1 is actively executing, sess-2 times out with DESKTOP_BUSY
    await expect(lease.withLease('sess-2', undefined, async () => 'done-2')).rejects.toThrow(/DESKTOP_BUSY.*sess-1/)

    releaseWork()
    expect(await p1).toBe('done-1')

    // Explicitly releasing sess-1 lets sess-2 acquire immediately
    lease.release('sess-1')
    expect(await lease.withLease('sess-2', undefined, async () => 'done-2')).toBe('done-2')
  })
})

describe('0.13.0 Performance: Incremental UI tree diff (ui_elements diff: true)', () => {
  it('returns only added/changed/removed controls on subsequent calls and slashes payload size', async () => {
    const tracker = new UiDiffTracker()
    const base: UiElement[] = Array.from({ length: 40 }, (_, i) => ({
      role: 'Button', name: `Item ${i}`, automationId: `btn_${i}`, x: 100, y: 100 + i * 20, width: 120, height: 18,
    }))
    const first = tracker.diff(500, 'App', base)
    expect(first.isBaseline).toBe(true)
    expect(first.added).toHaveLength(40)

    const next = base.slice(0, 39).map(el => el.automationId === 'btn_5' ? { ...el, name: 'Item 5 (已保存)', disabled: true } : el)
    next.push({ role: 'Dialog', name: '保存成功', automationId: 'dlg_ok', x: 400, y: 300, width: 200, height: 100 })
    const second = tracker.diff(500, 'App - 已保存', next)
    expect(second.isBaseline).toBe(false)
    expect(second.titleChanged).toBe(true)
    expect(second.added).toHaveLength(1)
    expect(second.changed).toHaveLength(1)
    expect(second.removed).toHaveLength(1)
    expect(second.unchangedCount).toBe(38)

    // Verify end-to-end through ui_elements tool
    let currentElements = base
    const { tools } = makeHarness({}, cmd => {
      if (cmd === 'displays') return [DISPLAY]
      if (cmd === 'foreground') return CHROME
      if (cmd === 'ui') return { ...CHROME, elements: currentElements }
      return {}
    })
    const uiTool = tools.find(t => t.name === 'ui_elements')!
    const full = await uiTool.execute({ diff: true }, {} as never) as { text: string }
    expect(full.text).toContain('baseline captured')

    currentElements = next
    const delta = await uiTool.execute({ diff: true }, {} as never) as { text: string }
    expect(delta.text).toContain('+1 added, ~1 changed, -1 removed (38 unchanged omitted)')
    expect(delta.text).toContain('+ Dialog "保存成功"')
    expect(delta.text).toContain('~ Button "Item 5 (已保存)"')
    expect(delta.text).toContain('- Button "Item 39"')
    expect(delta.text.length).toBeLessThan(full.text.length * 0.25)
  })
})
