import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { Computer, type Settings, type WorkMode } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController } from '../src/overlay.js'
import { promptText } from '../src/prompt.js'
import { resolveConfig } from '../src/settings.js'
import { createTools } from '../src/tools.js'

const SETTINGS = {
  accessMode: 'allow-all', defaultSessionEnabled: false, blockedApps: [], overlay: true, overlayLabel: 'DeepSeek Harness', hostWindow: 'keep', cardOpacity: 80,
  maxLongEdge: 1280, maxPixels: 1_150_000, jpegQuality: 80, autoScreenshot: true, autoScreenshotDetail: 'standard', settleMs: 0, pauseOnUserInput: true, userIdleMs: 50,
  typingMode: 'paste', quickSteps: false, nativeHelper: true, handOff: true, elementFirstClick: true, workMode: 'quiet',
} as Settings
/** The agent's work window, behind the user's. */
const WORK = { hwnd: 11, exe: 'notepad.exe', title: 'notes', pid: 1, className: 'Notepad', path: '', x: 0, y: 0, width: 1200, height: 800, minimized: false, maximized: false }
/** The user's own window in front, covering it. */
const USER = { hwnd: 22, exe: 'code.exe', title: 'mine', pid: 2, className: 'Chrome_WidgetWin_1', path: '', x: 0, y: 0, width: 2560, height: 1600, minimized: false, maximized: true }

class FakeHelper implements HelperLike {
  calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  extra: Record<string, unknown> = {}
  fg: typeof WORK = USER
  async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ cmd, args })
    if (cmd in this.extra) { const v = this.extra[cmd]; return (typeof v === 'function' ? v(args) : v) as T }
    if (cmd === 'focus') { this.fg = Number(args.hwnd) === WORK.hwnd ? WORK : USER; return { ...this.fg, focused: true } as T }
    const answers: Record<string, unknown> = {
      displays: [{ x: 0, y: 0, width: 2560, height: 1600, primary: true, dpi: 96, name: 'D1' }],
      screenshot: { data: Buffer.from('jpeg').toString('base64'), width: args.outWidth, height: args.outHeight },
      foreground: this.fg,
      windows: [USER, WORK],
      window_at: this.fg,
      cursor: { x: 5, y: 6 },
    }
    return (answers[cmd] ?? null) as T
  }
  onEvent(_listener: (event: HelperEvent) => void): () => void { return () => {} }
  dispose(): void {}
}

function setup(workMode: WorkMode) {
  const helper = new FakeHelper()
  const settings = { ...SETTINGS, workMode }
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, new AccessControl(), overlay, () => settings)
  const agent = { cancel: () => {} }
  const tools = createTools({
    computer,
    saveImage: async shot => ({ attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 4, width: shot.width, height: shot.height }) as never,
    context: async () => ({ session: 's1', agent, signal: new AbortController().signal, vision: false }),
  })
  const run = (name: string, args: unknown) => tools.find(t => t.name === name)!.execute(args, {} as never) as Promise<{ text: string }>
  computer.setWork(WORK)
  return { helper, computer, run, cmds: () => helper.calls.map(c => c.cmd) }
}

describe('work mode setting', () => {
  it('defaults to efficient and keeps the four known modes', () => {
    expect(resolveConfig({}).workMode).toBe('efficient')
    expect(resolveConfig({ workMode: 'nope' }).workMode).toBe('efficient')
    for (const mode of ['collab', 'efficient', 'quiet', 'background'] as const) expect(resolveConfig({ workMode: mode }).workMode).toBe(mode)
  })

  it('tells the model how each mode works', () => {
    expect(promptText('per-app', { workMode: 'efficient' })).not.toMatch(/Work mode is/)
    expect(promptText('per-app', { workMode: 'quiet' })).toMatch(/Work mode is quiet[\s\S]*borrow the foreground/)
    expect(promptText('per-app', { workMode: 'background' })).toMatch(/NEEDS_FOREGROUND[\s\S]*foreground: true/)
    expect(promptText('per-app', { workMode: 'collab' })).toMatch(/Collaboration mode is on/)
  })
})

describe('quiet and background modes', () => {
  it('clicks a control in the covered work window in the background', async () => {
    const t = setup('quiet')
    t.helper.extra.act_bg = { performed: true, mechanism: 'invoke', role: 'Button', name: '保存' }
    const res = await t.run('computer', { action: 'left_click', coordinate: [100, 100], feedback: 'none' })
    expect(res.text).toMatch(/in the background/)
    const bg = t.helper.calls.find(c => c.cmd === 'act_bg')!
    expect(bg.args).toMatchObject({ hwnd: WORK.hwnd, action: 'click' })
    expect(t.cmds()).not.toContain('click')
    expect(t.cmds()).not.toContain('focus')
  })

  it('types into the field a background click picked', async () => {
    const t = setup('quiet')
    t.helper.extra.act_bg = (args: Record<string, unknown>) => args.action === 'click'
      ? { performed: true, mechanism: 'field', role: 'Edit', editable: true }
      : { performed: true, mechanism: 'value', role: 'Edit', verified: true }
    await t.run('computer', { action: 'left_click', coordinate: [100, 100], feedback: 'none' })
    const res = await t.run('computer', { action: 'type', text: 'hello', feedback: 'none' })
    expect(res.text).toMatch(/Typed 5 characters .* in the background/)
    const typed = t.helper.calls.filter(c => c.cmd === 'act_bg').at(-1)!
    expect(typed.args).toMatchObject({ hwnd: WORK.hwnd, action: 'type', text: 'hello' })
    expect(t.cmds()).not.toContain('paste')
  })

  it('draws the covered work window into screenshots', async () => {
    const t = setup('quiet')
    await t.computer.screenshot()
    expect(t.helper.calls.find(c => c.cmd === 'screenshot')!.args.printHwnd).toBe(WORK.hwnd)
  })

  it('does not draw it in efficient mode', async () => {
    const t = setup('efficient')
    await t.computer.screenshot()
    expect(t.helper.calls.find(c => c.cmd === 'screenshot')!.args.printHwnd).toBeUndefined()
  })

  it('borrows the foreground in quiet mode for keys and gives it back', async () => {
    const t = setup('quiet')
    const res = await t.run('computer', { action: 'key', text: 'ctrl+s', feedback: 'none' })
    expect(res.text).toMatch(/Borrowed the foreground/)
    const order = t.helper.calls.filter(c => ['focus', 'keys', 'move'].includes(c.cmd)).map(c => `${c.cmd}${c.args.hwnd ?? ''}`)
    expect(order).toEqual(['focus11', 'keys', 'move', 'focus22'])
  })

  it('refuses the foreground in background mode until the user allows it for the turn', async () => {
    const t = setup('background')
    await expect(t.run('computer', { action: 'key', text: 'ctrl+s', feedback: 'none' })).rejects.toThrow(/NEEDS_FOREGROUND/)
    expect(t.cmds()).not.toContain('keys')
    expect(t.cmds()).not.toContain('focus')

    t.helper.extra.act_bg = { performed: false }
    await expect(t.run('computer', { action: 'left_click', coordinate: [100, 100], feedback: 'none' })).rejects.toThrow(/NEEDS_FOREGROUND/)
    expect(t.cmds()).not.toContain('click')

    const granted = await t.run('request_access', { foreground: true })
    expect(granted.text).toMatch(/rest of this turn/)
    expect(t.computer.mode('s1')).toBe('collab')
    await t.run('computer', { action: 'key', text: 'ctrl+s', feedback: 'none' })
    expect(t.cmds()).toContain('keys')

    t.computer.endTurn('s1')
    expect(t.computer.mode('s1')).toBe('background')
  })

  it('does not send background input to a fully covered Chromium window (it pauses its page)', async () => {
    const t = setup('background')
    t.computer.setWork({ ...WORK, className: 'Chrome_WidgetWin_1', exe: 'msedge.exe' })
    t.helper.extra.windows = [USER, { ...WORK, className: 'Chrome_WidgetWin_1', exe: 'msedge.exe' }]
    t.helper.extra.occluded = { occluded: true }
    t.helper.extra.act_bg = { performed: true, mechanism: 'invoke' }
    await expect(t.run('computer', { action: 'left_click', coordinate: [100, 100], feedback: 'none' })).rejects.toThrow(/NEEDS_FOREGROUND.*Chromium-based/)
    expect(t.cmds()).not.toContain('act_bg')
  })

  it('lets the user type and click elsewhere without pausing the agent', async () => {
    const t = setup('quiet')
    t.helper.extra.act_bg = { performed: true, mechanism: 'invoke', role: 'Button', name: 'OK' }
    t.helper.extra.idle = { ms: 0 }
    const res = await t.run('computer', { action: 'left_click', coordinate: [100, 100], feedback: 'none' })
    expect(res.text).not.toMatch(/Not done/)
  })
})
