import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { Computer, typedTextLanded, type Settings } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController } from '../src/overlay.js'
import { capObservation, createTools, screenChange, usesScreenCoordinates } from '../src/tools.js'

const SETTINGS = {
  accessMode: 'allow-all', defaultSessionEnabled: false, blockedApps: [], overlay: true, overlayLabel: 'DeepSeek Harness', hostWindow: 'keep', cardOpacity: 80,
  maxLongEdge: 1366, maxPixels: 1_150_000, jpegQuality: 80, autoScreenshot: true, autoScreenshotDetail: 'standard', settleMs: 0, pauseOnUserInput: true, userIdleMs: 50, typingMode: 'paste', quickSteps: false, nativeHelper: true,
  keepScreenshots: 2,
} as unknown as Settings
const NOTEPAD = { hwnd: 11, exe: 'notepad.exe', title: '无标题 - 记事本', pid: 1, className: 'Notepad', path: '', x: 0, y: 0, width: 2560, height: 1504, minimized: false, maximized: true }
const DIALOG = { ...NOTEPAD, hwnd: 33, title: '另存为', className: '#32770' }

class Helper implements HelperLike {
  calls: string[] = []
  fg = NOTEPAD
  field: { readable: boolean; value: string } | null = null
  onClick?: () => void
  async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push(cmd)
    if (cmd === 'click' || cmd === 'keys') this.onClick?.()
    const answers: Record<string, unknown> = {
      displays: [{ x: 0, y: 0, width: 2560, height: 1600, primary: true, dpi: 192, name: 'D1' }],
      screenshot: { data: Buffer.from('jpeg').toString('base64'), width: args.outWidth, height: args.outHeight },
      foreground: this.fg, window_at: this.fg, windows: [this.fg], cursor: { x: 1, y: 1 }, focus: { focused: true },
      focused_value: this.field,
      ui_point_click: { ok: false },
    }
    return (answers[cmd] ?? null) as T
  }
  onEvent(_l: (e: HelperEvent) => void): () => void { return () => {} }
  dispose(): void {}
}

function setup(withBrowser = false) {
  const helper = new Helper()
  const settings = { ...SETTINGS }
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, new AccessControl(), overlay, () => settings)
  const tools = createTools({
    computer,
    ...(withBrowser ? { browser: {} as never } : {}),
    saveImage: async shot => ({ attachmentId: 'att', mediaType: 'image/jpeg', bytes: 4, width: shot.width, height: shot.height }) as never,
    context: async () => ({ session: 's1', agent: { cancel() {} }, signal: new AbortController().signal, vision: true, autoApprove: true }),
  })
  const run = (name: string, args: unknown) => tools.find(t => t.name === name)!.execute(args, {} as never) as Promise<{ text: string }>
  return { helper, run, tools }
}

describe('batch stops before stale coordinates', () => {
  it('classifies coordinate mouse actions', () => {
    expect(usesScreenCoordinates({ action: 'left_click', coordinate: [1, 2] })).toBe(true)
    expect(usesScreenCoordinates({ action: 'left_click', coordinate: [1, 2], target: '保存' })).toBe(false)
    expect(usesScreenCoordinates({ action: 'type', text: 'x', coordinate: [1, 2] })).toBe(false)
    expect(usesScreenCoordinates({ action: 'key', text: 'ctrl+s' })).toBe(false)
  })

  it('reports a new foreground window and a browser navigation, not a same-window title change', () => {
    expect(screenChange(NOTEPAD, DIALOG)).toMatch(/new window or dialog/)
    expect(screenChange(NOTEPAD, { ...NOTEPAD, title: '*无标题 - 记事本' })).toBeUndefined()
    const chrome = { ...NOTEPAD, exe: 'chrome.exe', title: 'A - Google Chrome' }
    expect(screenChange(chrome, { ...chrome, title: 'B - Google Chrome' })).toMatch(/navigated/)
  })

  it('stops a batch when a dialog takes the foreground before a coordinate click', async () => {
    const t = setup()
    t.helper.onClick = () => { t.helper.fg = DIALOG }
    const out = await t.run('computer_batch', { actions: [{ action: 'key', text: 'ctrl+s' }, { action: 'left_click', coordinate: [100, 100] }, { action: 'left_click', coordinate: [200, 200] }] })
    expect(out.text).toMatch(/#2 left_click not run: the foreground switched to notepad\.exe \("另存为"\)/)
    expect(t.helper.calls.filter(c => c === 'click')).toHaveLength(0)
  })
})

describe('typed text is read back', () => {
  it('matches the tail of the text, ignoring whitespace', () => {
    expect(typedTextLanded('hello world', 'xx hello  world')).toBe(true)
    expect(typedTextLanded('hello', 'hel')).toBe(false)
    expect(typedTextLanded('a'.repeat(100) + 'END', 'zz' + 'a'.repeat(30) + 'END')).toBe(true)
  })

  it('labels type as verified, unconfirmed or plain sent, and an unconfirmed type stops a batch', async () => {
    const t = setup()
    t.helper.field = { readable: true, value: 'hello' }
    expect((await t.run('computer', { action: 'type', text: 'hello' })).text).toMatch(/Verified/)
    t.helper.field = null
    expect((await t.run('computer', { action: 'type', text: 'hello' })).text).not.toMatch(/Verified|Unconfirmed/)
    t.helper.field = { readable: true, value: 'hel' }
    const out = await t.run('computer_batch', { actions: [{ action: 'type', text: 'hello' }, { action: 'key', text: 'Return' }] })
    expect(out.text).toMatch(/Unconfirmed/)
    expect(out.text).toMatch(/Stopped: #1 type could not be confirmed/)
  })
})

describe('observation budget', () => {
  it('shortens long rows and caps the total', () => {
    const long = `head\n${Array.from({ length: 400 }, (_, i) => `[${i}] Edit "x" value="${'v'.repeat(500)}"`).join('\n')}`
    const capped = capObservation(long)
    expect(capped.length).toBeLessThan(12_400)
    expect(capped).toMatch(/more lines omitted/)
    expect(capped.split('\n').every(line => line.length <= 300 || line.includes('omitted'))).toBe(true)
    expect(capObservation('a\nb')).toBe('a\nb')
  })
})

describe('tool schema size baseline', () => {
  // Every schema goes out with every request: growth here costs tokens on every step.
  it('keeps the model-facing tool definitions under budget', () => {
    const { tools } = setup(true)
    const size = tools.reduce((sum, t) => sum + t.name.length + t.description.length + JSON.stringify(t.parameters).length, 0)
    console.log(`tool schema chars: ${size} across ${tools.length} tools`)
    expect(size).toBeLessThan(BUDGET)
  })
})
// 13,057 at 0.16.1; raise deliberately, with a reason, never just to make this pass.
// 14_300 since show_user (the agent circling things for the user) joined the tool list.
// 16_000 since the browser tool (background tabs over the DevTools protocol) joined it in 1.0.
const BUDGET = 16_000
