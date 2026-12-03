import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { parseSketch, sketchContent, sketchMessage, sketchStep, strokeBounds } from '../src/collab.js'
import { Computer, type Settings } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController } from '../src/overlay.js'
import { createTools } from '../src/tools.js'

const SETTINGS: Settings = {
  accessMode: 'allow-all', defaultSessionEnabled: false, blockedApps: [], overlay: true, overlayLabel: 'DeepSeek Harness', hostWindow: 'keep', cardOpacity: 80,
  maxLongEdge: 1280, maxPixels: 1_150_000, jpegQuality: 80, autoScreenshot: true, autoScreenshotDetail: 'standard', settleMs: 0, pauseOnUserInput: true, userIdleMs: 50, typingMode: 'paste', quickSteps: false, nativeHelper: true,
}
const WIN = { hwnd: 11, exe: 'msedge.exe', title: 'Login', pid: 1, className: 'Chrome_WidgetWin_1', path: '', x: 0, y: 0, width: 2560, height: 1600, minimized: false, maximized: true }

class FakeHelper implements HelperLike {
  calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  elements: unknown[] = []
  private listeners = new Set<(event: HelperEvent) => void>()
  async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ cmd, args })
    if (cmd === 'ui') return { ...WIN, elements: this.elements } as T
    const answers: Record<string, unknown> = {
      displays: [{ x: 0, y: 0, width: 2560, height: 1600, primary: true, dpi: 192, name: 'D1' }],
      screenshot: { data: Buffer.from('jpeg').toString('base64'), width: args.outWidth, height: args.outHeight },
      foreground: WIN,
      windows: [WIN],
      ocr: { ...WIN, language: 'zh', text: '密码\n忘记密码？', lines: [] },
    }
    return (answers[cmd] ?? null) as T
  }
  onEvent(listener: (event: HelperEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(event: HelperEvent): void { for (const listener of this.listeners) listener(event) }
  dispose(): void {}
}

function setup(overlaySetting = true) {
  const helper = new FakeHelper()
  const settings = { ...SETTINGS, overlay: overlaySetting }
  const overlay = new OverlayController(helper, () => settings, () => {})
  const computer = new Computer(helper, new AccessControl(), overlay, () => settings)
  const agent = { cancel: () => {} }
  const tools = createTools({
    computer,
    saveImage: async shot => ({ attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 4, width: shot.width, height: shot.height }) as never,
    context: async () => ({ session: 's1', agent, signal: new AbortController().signal, vision: true }),
  })
  const run = (name: string, args: unknown) => tools.find(t => t.name === name)!.execute(args, {} as never) as Promise<{ text: string; image?: unknown }>
  return { helper, overlay, computer, run, agent }
}

describe('sketch parsing and the message the agent reads', () => {
  it('keeps even-length numeric strokes and the note, and drops empty sends', () => {
    expect(parseSketch({ note: '  ', strokes: [] })).toBeUndefined()
    const sketch = parseSketch({ note: ' 改这个 ', strokes: [[10, 20, 30, 40, 50], ['x', 1], 'bad', [5, 6]] })
    expect(sketch).toEqual({ note: '改这个', strokes: [[10, 20, 30, 40], [5, 6]] })
    expect(strokeBounds([10, 20, 30, 5])).toEqual({ x: 10, y: 5, width: 20, height: 15 })
    expect(sketchStep(sketch!)).toBe('你圈了 2 处：改这个')
  })

  it('names each mark with its box and text, and says the screenshot is the latest view', () => {
    const text = sketchMessage({ note: '把圈 1 改成 P0', strokes: [[1, 2], [3, 4]] }, [
      { box: [100, 120, 300, 180], dot: false, offscreen: false, text: '优先级 P2' },
      { box: [40, 40, 42, 42], dot: true, offscreen: false, text: '' },
    ], true, { width: 1280, height: 800 })
    expect(text).toContain('drew 2 orange numbered marks')
    expect(text).toContain('Their note: "把圈 1 改成 P0"')
    expect(text).toContain('Mark 1: circle around [100, 120, 300, 180]; text inside: "优先级 P2"')
    expect(text).toContain('Mark 2: tap at [41, 41]')
    expect(text).toContain('1280x800 screenshot')
  })
})

describe('the steering message a sketch becomes', () => {
  const view = { shot: { data: new Uint8Array([1]), width: 1280, height: 800 }, circles: [{ box: [1, 2, 3, 4] as [number, number, number, number], dot: false, offscreen: false, text: '' }] }

  it('adds the painted screenshot for vision models', async () => {
    const content = await sketchContent({ sketchView: async () => view, saveImage: async () => ({ attachmentId: 'a1' }), log: () => {} }, { note: '看这里', strokes: [[1, 2, 3, 4]] }, true)
    expect(content).toHaveLength(2)
    expect(content[1]).toEqual({ type: 'image', attachment: { attachmentId: 'a1' } })
    expect((content[0] as { text: string }).text).toContain('1280x800 screenshot')
  })

  it('keeps the note when the screenshot fails, and sends no image to text-only models', async () => {
    const logs: string[] = []
    const failed = await sketchContent({ sketchView: async () => { throw new Error('busy') }, saveImage: async () => ({}), log: m => logs.push(m) }, { note: '看这里', strokes: [[1, 2]] }, true)
    expect(failed).toHaveLength(1)
    expect((failed[0] as { text: string }).text).toContain('Their note: "看这里"')
    expect(logs[0]).toContain('busy')
    const textOnly = await sketchContent({ sketchView: async () => view, saveImage: async () => ({ attachmentId: 'x' }), log: () => {} }, { note: '', strokes: [[1, 2, 3, 4]] }, false)
    expect(textOnly).toHaveLength(1)
    expect((textOnly[0] as { text: string }).text).toContain('Mark 1: circle around [1, 2, 3, 4]')
  })
})

describe('the ink layer feeds the agent', () => {
  it('paints the strokes into a fresh screenshot and maps them to screenshot pixels', async () => {
    const t = setup()
    const view = await t.computer.sketchView([[400, 300, 800, 300, 800, 500, 400, 500]])
    const shot = t.helper.calls.find(c => c.cmd === 'screenshot')!
    expect(shot.args.ink).toEqual([[400, 300, 800, 300, 800, 500, 400, 500]])
    expect(view.circles[0]).toMatchObject({ box: [200, 150, 400, 250], dot: false, offscreen: false, text: '密码 忘记密码？' })
  })

  it('hands a sketch event from the helper to onSketch with a card step', async () => {
    const t = setup()
    await t.overlay.begin(t.agent, 'working')
    const got: unknown[] = []
    t.overlay.onSketch = (_agent, sketch) => got.push(sketch)
    t.helper.emit({ event: 'sketch', data: { note: '点这个', strokes: [[1, 2, 3, 4]] } })
    expect(got).toEqual([{ note: '点这个', strokes: [[1, 2, 3, 4]] }])
  })
})

describe('show_user circles things for the user', () => {
  const password = { role: 'Edit', name: '密码', runtimeId: '1', x: 900, y: 700, width: 600, height: 80, password: true }

  it('circles a control and returns at once without wait', async () => {
    const t = setup()
    t.helper.elements = [password]
    const out = await t.run('show_user', { target: '密码', text: '请在这里输入密码' })
    const callout = t.helper.calls.find(c => c.cmd === 'callout')!
    expect(callout.args).toMatchObject({ x: 900, y: 700, width: 600, height: 80, text: '请在这里输入密码', holdMs: 8000 })
    expect(out.text).toContain('Circled 密码框')
  })

  it('waits for the user to press continue, then clears the circle and returns a screenshot', async () => {
    const t = setup()
    t.helper.elements = [password]
    const pending = t.run('show_user', { target: '密码', text: '输完密码点继续', wait: true })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(t.helper.calls.some(c => c.cmd === 'overlay_handoff' && c.args.text === '输完密码点继续')).toBe(true)
    expect(t.overlay.paused).toBe(true)
    t.helper.emit({ event: 'resume', reason: 'user' })
    const out = await pending
    expect(out.text).toContain('The user pressed continue')
    expect(out.image).toBeDefined()
    expect(t.helper.calls.some(c => c.cmd === 'callout_clear')).toBe(true)
  })

  it('does not wait when the user cannot see the card', async () => {
    const t = setup(false)
    const out = await t.run('show_user', { coordinate: [640, 400], text: '看这里', wait: true })
    expect(out.text).toContain('ask them in chat')
    expect(t.helper.calls.some(c => c.cmd === 'overlay_handoff')).toBe(false)
  })

  it('needs text and something to circle', async () => {
    const t = setup()
    await expect(t.run('show_user', { coordinate: [1, 1] })).rejects.toThrow(/text/)
    await expect(t.run('show_user', { text: 'x' })).rejects.toThrow(/target, region or coordinate/)
  })
})
