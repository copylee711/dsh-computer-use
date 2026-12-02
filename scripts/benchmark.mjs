/**
 * Lightweight, repeatable Windows Computer-Use benchmark suite (v0.13.0).
 * Runs 8 realistic desktop scenarios against the compiled engine and reports
 * pass rate, latency, safety-guard catch rate, and UI-diff token savings.
 *
 * Usage: pnpm run bench
 */
import { performance } from 'node:perf_hooks'
import { AccessControl, appMatches } from '../lib/types/access.js'
import { findCdpTarget } from '../lib/types/cdp.js'
import { Computer } from '../lib/types/computer.js'
import { DesktopLease } from '../lib/types/lease.js'
import { OverlayController } from '../lib/types/overlay.js'
import { DEFAULTS, resolveConfig } from '../lib/types/settings.js'
import { createTools } from '../lib/types/tools.js'

const DISPLAY = { index: 0, x: 0, y: 0, width: 1920, height: 1080, workX: 0, workY: 0, workWidth: 1920, workHeight: 1040, dpi: 96, primary: true }
const NOTEPAD = { hwnd: 1001, pid: 2001, exe: 'Notepad.exe', title: '无标题 - 记事本', className: 'Notepad', path: 'C:\\Windows\\notepad.exe', x: 100, y: 80, width: 900, height: 700, minimized: false, maximized: false, foreground: true }
const CHROME = { hwnd: 1002, pid: 2002, exe: 'chrome.exe', title: '审批中心 - Google Chrome', className: 'Chrome_WidgetWin_1', path: 'C:\\Chrome\\chrome.exe', x: 0, y: 0, width: 1920, height: 1040, minimized: false, maximized: true, foreground: true }
const VAULT = { hwnd: 1003, pid: 2003, exe: '1Password.exe', title: '1Password', className: 'Chrome_WidgetWin_1', path: 'C:\\1Password\\1Password.exe', x: 200, y: 100, width: 800, height: 600, minimized: false, maximized: false, foreground: true }

function buildHarness(overrides, handler, lease) {
  const listeners = new Set()
  const calls = []
  const helper = {
    async call(cmd, args = {}) {
      calls.push({ cmd, args })
      return handler(cmd, args)
    },
    onEvent(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    dispose() {},
  }
  const emit = (ev) => { for (const fn of listeners) fn(ev) }
  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: false, windowChangeGuard: false, ...overrides })
  const access = new AccessControl()
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, access, overlay, () => settings, lease)
  const makeCall = (session = 'bench') => ({ session, agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true })
  const tools = createTools({
    computer,
    async saveImage(shot, name) {
      return { attachmentId: `bench-${name}`, mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name }
    },
    async context(exec) { return makeCall(exec?.session ?? 'bench') },
  })
  return { calls, emit, computer, access, overlay, tools, makeCall }
}

const scenarios = [
  {
    name: '1. Notepad write & Save As batch',
    async run() {
      let saveDialogOpen = false
      const { tools, calls } = buildHarness({ typingMode: 'type' }, (cmd, args) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground' || cmd === 'window_at') return saveDialogOpen ? { ...NOTEPAD, hwnd: 1099, title: '另存为' } : NOTEPAD
        if (cmd === 'windows') return [NOTEPAD, ...(saveDialogOpen ? [{ ...NOTEPAD, hwnd: 1099, title: '另存为' }] : [])]
        if (cmd === 'password_focus') return { password: false }
        if (cmd === 'keys') { if (JSON.stringify(args.combos).includes('83')) saveDialogOpen = true; return {} }
        if (cmd === 'type' || cmd === 'settle') return { ms: 20 }
        if (cmd === 'ui') return { ...NOTEPAD, elements: [{ role: 'Button', name: '保存(S)', x: 600, y: 500, width: 80, height: 30, runtimeId: '1,9' }] }
        if (cmd === 'act') return { performed: true }
        return {}
      })
      const batch = tools.find(t => t.name === 'computer_batch')
      const out = await batch.execute({
        actions: [
          { action: 'type', text: 'v0.13.0 benchmark report' },
          { action: 'key', text: 'ctrl+s' },
          { action: 'wait', until: 'window:另存为', duration: 2 },
          { action: 'left_click', target: '保存' },
        ],
        finish: 'none',
      }, {})
      const ok = out.text.includes('All 4 actions done') && calls.some(c => c.cmd === 'act')
      return { ok, detail: `${calls.length} helper calls` }
    },
  },
  {
    name: '2. Password field hard guard & replace typing',
    async run() {
      let isPwd = true
      const { computer, makeCall } = buildHarness({ protectPasswords: true, typingMode: 'type' }, (cmd) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground') return CHROME
        if (cmd === 'password_focus') return { password: isPwd, name: '登录密码' }
        return {}
      })
      let blocked = false
      try { await computer.run({ action: 'type', text: 'secret123' }, makeCall()) } catch { blocked = true }
      isPwd = false
      const replaced = await computer.run({ action: 'type', text: 'alice@example.com', replace: true }, makeCall())
      return { ok: blocked && replaced.text.includes('replaced existing text'), detail: 'password blocked + replace ok' }
    },
  },
  {
    name: '3. CDP active-tab isolation (never leak pages[0])',
    async run() {
      const origFetch = globalThis.fetch
      globalThis.fetch = async () => new Response(JSON.stringify([
        { id: 'private', type: 'page', title: 'Private Mail', url: 'https://mail.example/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/private' },
        { id: 'work', type: 'page', title: '审批中心', url: 'https://oa.example/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/work' },
      ]), { status: 200 })
      try {
        const hit = await findCdpTarget({ ports: [9222], titleHint: '审批中心 - Google Chrome' })
        const miss = await findCdpTarget({ ports: [9222], titleHint: '未知页面 - Google Chrome' })
        return { ok: hit?.target.id === 'work' && miss === undefined, detail: 'matched active, blocked mismatch' }
      } finally {
        globalThis.fetch = origFetch
      }
    },
  },
  {
    name: '4. Tri-state ui_point_click double-submit guard',
    async run() {
      const { computer, calls, makeCall } = buildHarness({ elementFirstClick: true }, (cmd) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground' || cmd === 'window_at') return CHROME
        if (cmd === 'ui_point_click') return { ok: false, uncertain: true, reason: 'uia_invoke_timeout' }
        if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720 }
        return {}
      })
      const out = await computer.run({ action: 'left_click', coordinate: [640, 360] }, makeCall())
      const ok = out.skipped === true && !calls.some(c => c.cmd === 'click')
      return { ok, detail: '0 duplicate physical clicks' }
    },
  },
  {
    name: '5. Set-of-Marks #N auto-invalidation on mutation',
    async run() {
      const { tools } = buildHarness({ elementFirstClick: false }, (cmd) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground' || cmd === 'window_at') return CHROME
        if (cmd === 'marks') return { ...CHROME, data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720, elements: [{ role: 'Button', name: '批准', x: 500, y: 300, width: 80, height: 30, mark: 1, runtimeId: '1,2' }] }
        if (cmd === 'act') return { performed: true }
        return {}
      })
      const uiTool = tools.find(t => t.name === 'ui_elements')
      const compTool = tools.find(t => t.name === 'computer')
      await uiTool.execute({ marks: true }, {})
      await compTool.execute({ action: 'left_click', target: '#1' }, {})
      let staleCaught = false
      try { await compTool.execute({ action: 'left_click', target: '#1' }, {}) } catch (e) { staleCaught = /STALE_MARKS/.test(String(e)) }
      return { ok: staleCaught, detail: 'STALE_MARKS caught post-action' }
    },
  },
  {
    name: '6. Mid-task physical user takeover semantic feedback',
    async run() {
      const { emit, overlay, computer, makeCall } = buildHarness({ reportUserActions: true }, (cmd) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground' || cmd === 'window_at') return CHROME
        if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720 }
        return {}
      })
      await computer.takeScreenshot({ force: true })
      await overlay.begin(undefined, '处理审批')
      emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 600, y: 180, exe: 'chrome.exe', title: '审批中心', role: 'TabItem', name: '已审批' } })
      overlay.lastUserInput = Date.now() - 5000
      const out = await computer.run({ action: 'left_click', coordinate: [200, 200] }, makeCall())
      const ok = out.skipped === true && out.text.includes('Left-clicked TabItem "已审批"')
      return { ok, detail: 'skipped + reported TabItem "已审批"' }
    },
  },
  {
    name: '7. Blocked password-manager read guard + tight appMatches',
    async run() {
      const { tools } = buildHarness({ accessMode: 'allow-all' }, (cmd) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground') return VAULT
        if (cmd === 'ui') return { ...VAULT, elements: [] }
        return {}
      })
      const uiTool = tools.find(t => t.name === 'ui_elements')
      let readBlocked = false
      try { await uiTool.execute({}, {}) } catch { readBlocked = true }
      const noSubstringLeak = !appMatches('code', { exe: 'barcode.exe', title: 'Barcode' })
      return { ok: readBlocked && noSubstringLeak, detail: '1Password blocked + no substring leak' }
    },
  },
  {
    name: '8. UI tree incremental diff token reduction (60 controls)',
    async run() {
      const base = Array.from({ length: 60 }, (_, i) => ({
        role: 'Button', name: `Row Action ${i}`, automationId: `row_${i}`, x: 100, y: 80 + i * 16, width: 140, height: 14,
      }))
      let cur = base
      const { tools } = buildHarness({}, (cmd) => {
        if (cmd === 'displays') return [DISPLAY]
        if (cmd === 'foreground') return CHROME
        if (cmd === 'ui') return { ...CHROME, elements: cur }
        return {}
      })
      const uiTool = tools.find(t => t.name === 'ui_elements')
      const full = await uiTool.execute({ diff: true }, {})
      cur = base.map(el => el.automationId === 'row_12' ? { ...el, name: 'Row Action 12 (Done)', disabled: true } : el)
      const delta = await uiTool.execute({ diff: true }, {})
      const savedPct = Math.round((1 - delta.text.length / full.text.length) * 100)
      return { ok: savedPct >= 80, detail: `${full.text.length} -> ${delta.text.length} chars (-${savedPct}%)` }
    },
  },
]

let passed = 0
const started = performance.now()
console.log('=== dsh-computer-use Benchmark Suite (v0.13.0) ===')
for (const sc of scenarios) {
  const t0 = performance.now()
  const res = await sc.run()
  const ms = (performance.now() - t0).toFixed(1)
  if (res.ok) passed++
  console.log(`${res.ok ? 'PASS' : 'FAIL'} | ${sc.name.padEnd(54)} | ${ms.padStart(6)}ms | ${res.detail}`)
}
const totalMs = (performance.now() - started).toFixed(1)
console.log(`--- Summary: ${passed}/${scenarios.length} passed (${Math.round(passed / scenarios.length * 100)}%) in ${totalMs}ms ---`)
if (passed !== scenarios.length) process.exit(1)
