import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { Computer, type CallContext, type Settings, type WindowInfo } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController, REPLY_HANDOFF_MS } from '../src/overlay.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'
import { createTools } from '../src/tools.js'

const DISPLAY = { index: 0, x: 0, y: 0, width: 2560, height: 1600, workX: 0, workY: 0, workWidth: 2560, workHeight: 1520, dpi: 192, primary: true }
const WIN: WindowInfo = { hwnd: 501, pid: 601, exe: 'chrome.exe', title: '工单系统 - Chrome', className: 'Chrome_WidgetWin_1', path: 'C:\\Chrome\\chrome.exe', x: 0, y: 0, width: 2560, height: 1600, minimized: false, maximized: true, foreground: true }

function makeHarness(overrides: Partial<Settings> = {}) {
  const listeners = new Set<(event: HelperEvent) => void>()
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  const helper: HelperLike = {
    async call<T>(cmd: string, args: Record<string, unknown> = {}) {
      calls.push({ cmd, args })
      if (cmd === 'displays') return [DISPLAY] as T
      if (cmd === 'foreground' || cmd === 'window_at') return WIN as T
      if (cmd === 'windows') return [WIN] as T
      if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 800 } as T
      if (cmd === 'click') return { x: 100, y: 100, repeat: 1 } as T
      if (cmd === 'settle') return { ms: 20 } as T
      return {} as T
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {},
  }
  const emit = (event: HelperEvent) => { for (const fn of listeners) fn(event) }
  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: false, userIdleMs: 300, windowChangeGuard: false, elementFirstClick: false, ...overrides })
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, new AccessControl(), overlay, () => settings)
  const call: CallContext = { session: 'takeover-test', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true }
  return { calls, emit, overlay, computer, call }
}

describe('Real-time user takeover sensing & semantic feedback (0.12.0)', () => {
  it('buffers user mouse clicks, upgrades double-clicks, coalesces typing bursts, and drains once', () => {
    const { emit, overlay } = makeHarness()

    emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 620, y: 184, exe: 'chrome.exe', title: '工单系统', role: 'TabItem', name: '已审批' } })
    emit({ event: 'user_action', data: { kind: 'double_click', button: 'left', x: 622, y: 185, exe: 'chrome.exe', title: '工单系统', role: 'TabItem', name: '已审批' } })
    emit({ event: 'user_action', data: { kind: 'type', keys: 3, exe: 'chrome.exe', title: '工单系统', role: 'Edit', name: '搜索' } })
    emit({ event: 'user_action', data: { kind: 'type', keys: 5, exe: 'chrome.exe', title: '工单系统', role: 'Edit', name: '搜索' } })

    expect(overlay.hasUserActions()).toBe(true)
    const drained = overlay.drainUserActions()
    expect(drained).toHaveLength(2)
    expect(drained[0]).toMatchObject({ kind: 'double_click', role: 'TabItem', name: '已审批' })
    expect(drained[1]).toMatchObject({ kind: 'type', keys: 8, role: 'Edit', name: '搜索' })
    expect(overlay.hasUserActions()).toBe(false)
  })

  it('skips planned action and reports screenshot-scaled user click semantics back to the model', async () => {
    const { calls, emit, overlay, computer, call } = makeHarness()
    await computer.takeScreenshot({ force: true })

    // Simulate user clicking a tab physically while the overlay is active (even after userIdleMs elapsed).
    await overlay.begin(undefined, '操作中')
    emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 620, y: 184, exe: 'chrome.exe', title: '工单系统', role: 'TabItem', name: '已审批' } })
    // Simulate idle elapsed so we exercise the between-steps takeover catch too.
    overlay.lastUserInput = Date.now() - 5000

    const outcome = await computer.run({ action: 'left_click', coordinate: [400, 400] }, call)
    expect(outcome.skipped).toBe(true)
    expect(outcome.image).toBeDefined()
    expect(outcome.text).toContain('the user intervened on the desktop')
    expect(outcome.text).toContain('Left-clicked TabItem "已审批" at (310, 92) in chrome.exe ("工单系统")')
    expect(calls.some(c => c.cmd === 'click')).toBe(false)
    expect(overlay.hasUserActions()).toBe(false)
  })

  it('masks password fields in user takeover reports and respects reportUserActions: false', async () => {
    const h1 = makeHarness({ reportUserActions: true })
    await h1.computer.takeScreenshot({ force: true })
    await h1.overlay.begin(undefined, '操作中')
    h1.emit({ event: 'user_action', data: { kind: 'type', keys: 10, exe: 'chrome.exe', title: '登录', role: 'PasswordField', password: true } })
    h1.overlay.lastUserInput = Date.now() - 5000

    const res1 = await h1.computer.run({ action: 'left_click', coordinate: [200, 200] }, h1.call)
    expect(res1.skipped).toBe(true)
    expect(res1.text).toContain('Typed (10 keys) into PasswordField in chrome.exe ("登录")')

    const h2 = makeHarness({ reportUserActions: false })
    await h2.computer.takeScreenshot({ force: true })
    await h2.overlay.begin(undefined, '操作中')
    h2.emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 500, y: 500, exe: 'chrome.exe', role: 'Button', name: '取消' } })
    h2.overlay.lastUserInput = Date.now() - 5000

    const res2 = await h2.computer.run({ action: 'left_click', coordinate: [200, 200] }, h2.call)
    expect(res2.skipped).toBeUndefined()
    expect(res2.text).not.toContain('Recent user actions')
  })

  it('reports user mouse takeover details when stopping computer_batch', async () => {
    const { emit, overlay, computer, call } = makeHarness()
    await computer.takeScreenshot({ force: true })
    await overlay.begin(undefined, '批量操作')
    const tools = createTools({
      computer,
      async saveImage(shot, name) {
        return { attachmentId: 'att-batch', mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } as never
      },
      async context() { return call },
    })
    const batch = tools.find(t => t.name === 'computer_batch')!

    emit({ event: 'user_action', data: { kind: 'click', button: 'right', x: 1000, y: 600, exe: 'chrome.exe', title: '工单系统', role: 'ListItem', name: '高优先级工单' } })
    overlay.lastUserInput = Date.now() - 5000

    const out = await batch.execute({
      actions: [
        { action: 'left_click', coordinate: [200, 200] },
        { action: 'left_click', coordinate: [300, 300] },
      ],
      finish: 'none',
    }, {} as never) as { text: string }

    expect(out.text).toContain('Stopped:')
    expect(out.text).toContain('Right-clicked ListItem "高优先级工单" at (500, 300)')
  })

  it('forwards petSize (compact / standard / detailed) to overlay_show and defaults safely', async () => {
    expect(resolveConfig({}).petSize).toBe('bar')
    // The old default card moves to the top bar once; a card chosen since then (petStyle "card") stays.
    expect(resolveConfig({ petSize: 'standard' }).petSize).toBe('bar')
    expect(resolveConfig({ petStyle: 'card', petSize: 'standard' }).petSize).toBe('standard')
    expect(resolveConfig({ petStyle: 'bar', petSize: 'detailed' }).petSize).toBe('bar')
    expect(resolveConfig({ petSize: 'detailed' }).petSize).toBe('detailed')
    expect(resolveConfig({ petSize: 'compact' }).petSize).toBe('compact')
    expect(resolveConfig({ petSize: 'detailed' }).petSize).toBe('detailed')
    expect(resolveConfig({ petSize: 'invalid' as never }).petSize).toBe('bar')

    const { calls, overlay } = makeHarness({ petSize: 'detailed', showOverlay: true })
    await overlay.begin(undefined, '操作中')
    const showCall = calls.find(c => c.cmd === 'overlay_show')
    expect(showCall?.args.petSize).toBe('detailed')
  })

  it('keeps brief mid-turn reply text inside Pet card without flashing DSH back to front', async () => {
    const { calls, overlay } = makeHarness({ hostWindow: 'pet', overlay: true })
    const agent = { cancel() {} }
    await overlay.begin(agent, '打开 DeepSeek')

    // 1-2 brief sentences before returning to thinking or calling another tool
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'text-delta', text: '网页已经打开，下面我先发起第一轮问题。' } })
    await new Promise(r => setTimeout(r, 120))
    // Must NOT hide overlay / pop DSH back!
    expect(calls.some(c => c.cmd === 'overlay_hide')).toBe(false)
    expect(calls.filter(c => c.cmd === 'pet_update').at(-1)?.args).toMatchObject({
      reply: '网页已经打开，下面我先发起第一轮问题。',
    })

    // When reasoning resumes, reply clears smoothly with zero window flicker
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '继续定位输入框' } })
    await new Promise(r => setTimeout(r, 120))
    const latest = calls.filter(c => c.cmd === 'pet_update').at(-1)?.args
    expect(latest?.thinking).toBe('继续定位输入框')
    expect(latest?.reply).toBeUndefined()
    expect(calls.some(c => c.cmd === 'overlay_hide')).toBe(false)
  })

  it('hands a reply that keeps streaming back to DSH before it ends, but not a note followed by a tool call', async () => {
    const { calls, overlay } = makeHarness({ hostWindow: 'pet', overlay: true })
    const agent = { cancel() {} }
    await overlay.begin(agent, '打开 DeepSeek')
    // A note, then the next tool call starts streaming: stays on the card.
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'text-delta', text: '网页已经打开，接下来我点发送按钮，然后等它的回答出来再看看情况。' } })
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'tool-call-delta', name: 'computer' } })
    await new Promise(r => setTimeout(r, REPLY_HANDOFF_MS + 300))
    expect(calls.some(c => c.cmd === 'overlay_hide')).toBe(false)
    // A reply that keeps going: back to DSH while it is still streaming.
    overlay.stream(agent, { type: 'start' })
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'text-delta', text: '已经帮你在 Chrome 里和 DeepSeek 聊了三个回合，' } })
    await new Promise(r => setTimeout(r, 500))
    expect(calls.some(c => c.cmd === 'overlay_hide')).toBe(false)
    overlay.stream(agent, { type: 'chunk', chunk: { type: 'text-delta', text: '它的回答挺有意思：第一回合它说二进制里 1+1=10，第二回合被我拆台后它……' } })
    await new Promise(r => setTimeout(r, REPLY_HANDOFF_MS))
    expect(calls.some(c => c.cmd === 'overlay_hide')).toBe(true)
  }, 10_000)

  it('preserves fresh screenshot image when computer_batch stops on a skipped takeover step', async () => {
    const { emit, overlay, computer, call } = makeHarness({ autoScreenshot: false })
    await computer.takeScreenshot({ force: true })
    await overlay.begin(undefined, '处理任务')
    const tools = createTools({
      computer,
      async saveImage(shot, name) {
        return { attachmentId: 'att-skip', mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } as never
      },
      async context() { return call },
    })
    const batch = tools.find(t => t.name === 'computer_batch')!

    emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 500, y: 300, exe: 'chrome.exe', title: '工单系统', role: 'Button', name: '刷新' } })
    overlay.lastUserInput = Date.now() - 5000

    const out = await batch.execute({
      actions: [{ action: 'left_click', coordinate: [200, 200] }],
      finish: 'screenshot',
    }, {} as never) as { text: string; image?: unknown }

    expect(out.text).toContain('Stopped:')
    expect(out.image).toBeDefined()
  })

  it('re-shows the pet bar and restores no-go zones after the helper exits mid-control', async () => {
    const { emit, overlay, calls } = makeHarness({ hostWindow: 'pet' })
    await overlay.begin(undefined, '打开网页')
    await overlay.setNoGo([{ x: 10, y: 20, width: 100, height: 40 }])
    const showsBefore = calls.filter(c => c.cmd === 'overlay_show').length
    expect(showsBefore).toBe(1)

    emit({ event: 'helper_exit', reason: 'killed' })
    await new Promise(r => setTimeout(r, 20))
    await overlay.begin(undefined, '继续操作')

    expect(calls.filter(c => c.cmd === 'overlay_show').length).toBeGreaterThanOrEqual(2)
    const lastShowIdx = calls.map(c => c.cmd).lastIndexOf('overlay_show')
    const afterShow = calls.slice(lastShowIdx + 1).map(c => c.cmd)
    expect(afterShow).toContain('nogo_show')
    expect(afterShow).toContain('pet_update')
  })
})
