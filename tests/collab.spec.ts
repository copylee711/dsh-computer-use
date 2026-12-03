import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { demoMessage, parseSketch, pickResult, sketchContent, sketchMessage, sketchStep, strokeBounds } from '../src/collab.js'
import { parseInteractiveCommand } from '../src/index.js'
import { promptText } from '../src/prompt.js'
import { Computer, type Settings } from '../src/computer.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController } from '../src/overlay.js'
import { createTools } from '../src/tools.js'

const SETTINGS: Settings = {
  accessMode: 'allow-all', defaultSessionEnabled: false, blockedApps: [], overlay: true, overlayLabel: 'DeepSeek Harness', hostWindow: 'keep', cardOpacity: 80,
  maxLongEdge: 1280, maxPixels: 1_150_000, jpegQuality: 80, autoScreenshot: true, autoScreenshotDetail: 'standard', settleMs: 0, pauseOnUserInput: true, userIdleMs: 50, typingMode: 'paste', quickSteps: false, nativeHelper: true, handOff: true,
} as Settings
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

describe('no-go zones', () => {
  it('parses the no-go strokes, names them on the card and in the message', () => {
    const sketch = parseSketch({ note: '', strokes: [[1, 2, 3, 4], [5, 6, 7, 8]], nogo: [1, 7, 'x'] })!
    expect(sketch.noGo).toEqual([1])
    expect(sketchStep(sketch)).toBe('你圈了 1 处、划了 1 个禁区')
    const text = sketchMessage(sketch, [
      { box: [1, 2, 3, 4], dot: false, offscreen: false, text: '' },
      { box: [10, 20, 30, 40], dot: false, offscreen: false, text: '删除' },
    ], false)
    expect(text).toContain('Mark 2 (red, NO-GO zone): [10, 20, 30, 40]; text inside: "删除"')
    expect(parseSketch({ note: 'x', strokes: [[1, 2]] })).toEqual({ note: 'x', strokes: [[1, 2]] })
  })

  it('turns no-go strokes into rectangles (a tap still covers an area)', () => {
    expect(Computer.noGoRects({ strokes: [[0, 0, 100, 0, 100, 80], [500, 500]], noGo: [0, 1] })).toEqual([
      { x: 0, y: 0, width: 100, height: 80 },
      { x: 480, y: 480, width: 40, height: 40 },
    ])
  })

  it('blocks input aimed inside a zone and clears the zones when the turn ends', async () => {
    const t = setup()
    await t.overlay.begin(t.agent, 'working')
    await t.overlay.setNoGo([{ x: 0, y: 0, width: 2560, height: 1600 }])
    expect(t.helper.calls.some(c => c.cmd === 'nogo_show')).toBe(true)
    await expect(t.run('computer', { action: 'left_click', coordinate: [10, 10] })).rejects.toThrow(/off-limits/)
    await expect(t.run('computer', { action: 'scroll', coordinate: [10, 10], scroll_direction: 'down' })).rejects.toThrow(/off-limits/)
    await t.overlay.end(t.agent as never)
    expect(t.overlay.noGoZones).toEqual([])
    expect(t.helper.calls.some(c => c.cmd === 'nogo_clear')).toBe(true)
  })

  it('paints no-go strokes red in the sketch screenshot', async () => {
    const t = setup()
    await t.computer.sketchView([[1, 2, 3, 4]], [0])
    expect(t.helper.calls.find(c => c.cmd === 'screenshot')!.args.inkNoGo).toEqual([0])
  })
})

describe('show_user choices: the user clicks the one they mean', () => {
  const files = [
    { role: 'ListItem', name: '报告-初稿.docx', runtimeId: '1', x: 100, y: 100, width: 400, height: 40 },
    { role: 'ListItem', name: '报告-终稿.docx', runtimeId: '2', x: 100, y: 160, width: 400, height: 40 },
  ]

  it('rings each candidate and returns the pick', async () => {
    const t = setup()
    t.helper.elements = files
    const pending = t.run('show_user', { text: '是哪一份？', choices: ['报告-初稿.docx', '报告-终稿.docx'] })
    await new Promise(resolve => setTimeout(resolve, 60))
    const show = t.helper.calls.find(c => c.cmd === 'pick_show')!
    expect(show.args.rects).toEqual([[100, 100, 400, 40], [100, 160, 400, 40]])
    expect(show.args.text).toBe('是哪一份？')
    expect(t.overlay.paused).toBe(true)
    t.helper.emit({ event: 'pick', data: { index: 1, label: '「报告-终稿.docx」', note: '' } })
    t.helper.emit({ event: 'resume', reason: 'pick' })
    const out = await pending
    expect(out.text).toContain('picked choice 2 「报告-终稿.docx」 (报告-终稿.docx)')
  })

  it('passes on a note written instead of a pick', async () => {
    const t = setup()
    t.helper.elements = files
    const pending = t.run('show_user', { text: '是哪一份？', choices: ['报告-初稿.docx', '0,0,10,10'] })
    await new Promise(resolve => setTimeout(resolve, 60))
    t.helper.emit({ event: 'pick', data: { index: -1, label: '', note: '都不是，用桌面上那份' } })
    t.helper.emit({ event: 'resume', reason: 'pick' })
    expect((await pending).text).toContain('picked none of the choices')
  })

  it('needs 2 to 8 candidates', async () => {
    const t = setup()
    await expect(t.run('show_user', { text: '哪个', choices: ['a'] })).rejects.toThrow(/2 to 8/)
  })
})

describe('the hand-off switch (remote control)', () => {
  function offSetup() {
    const helper = new FakeHelper()
    const settings = { ...SETTINGS, handOff: false }
    const overlay = new OverlayController(helper, () => settings, () => {})
    const computer = new Computer(helper, new AccessControl(), overlay, () => settings)
    const agent = { cancel: () => {} }
    const tools = createTools({
      computer,
      saveImage: async shot => ({ attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 4, width: shot.width, height: shot.height }) as never,
      context: async () => ({ session: 's1', agent, signal: new AbortController().signal, vision: true }),
    })
    const run = (name: string, args: unknown) => tools.find(t => t.name === name)!.execute(args, {} as never) as Promise<{ text: string }>
    return { helper, run }
  }

  it('circles without waiting and tells the agent to ask in chat', async () => {
    const t = offSetup()
    const out = await t.run('show_user', { coordinate: [640, 400], text: '请输入密码', wait: true })
    expect(out.text).toContain('turned off in settings')
    expect(t.helper.calls.some(c => c.cmd === 'overlay_handoff')).toBe(false)
    expect(t.helper.calls.find(c => c.cmd === 'callout')!.args.holdMs).toBe(8000)
  })

  it('offers the choices in chat instead of the pick layer', async () => {
    const t = offSetup()
    t.helper.elements = [{ role: 'Button', name: '甲', runtimeId: '1', x: 1, y: 1, width: 10, height: 10 }, { role: 'Button', name: '乙', runtimeId: '2', x: 30, y: 1, width: 10, height: 10 }]
    const out = await t.run('show_user', { text: '哪个', choices: ['甲', '乙'] })
    expect(out.text).toContain('Offer these options there: 1. 甲; 2. 乙.')
    expect(t.helper.calls.some(c => c.cmd === 'pick_show')).toBe(false)
  })

  it('switches the prompt guidance', () => {
    expect(promptText('allow-all', { handOff: false })).toContain('Waiting for the user on screen is turned off')
    expect(promptText('allow-all')).not.toContain('Waiting for the user on screen is turned off')
    expect(promptText('allow-all', { interactive: true })).toContain('Collaboration mode is on')
  })
})

describe('demonstration', () => {
  it('records the user actions between start and done and hands them to onDemo', async () => {
    const t = setup()
    await t.overlay.begin(t.agent, 'working')
    const got: unknown[][] = []
    t.overlay.onDemo = (_agent, actions) => got.push(actions)
    t.helper.emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 5, y: 5 } })
    t.helper.emit({ event: 'demo_start', reason: 'button' })
    t.helper.emit({ event: 'pause', reason: 'demo' })
    t.helper.emit({ event: 'user_action', data: { kind: 'click', button: 'left', x: 400, y: 300, role: 'Button', name: '新建' } })
    t.helper.emit({ event: 'user_action', data: { kind: 'type', keys: 6, role: 'Edit', name: '标题' } })
    t.helper.emit({ event: 'demo_done', reason: 'button' })
    t.helper.emit({ event: 'resume', reason: 'demo' })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(got).toHaveLength(1)
    expect(got[0]!.map(a => (a as { name?: string }).name)).toEqual(['新建', '标题'])
    expect(t.overlay.hasUserActions()).toBe(false)
    const lines = await t.computer.userActionLines(got[0] as never)
    expect(lines[0]).toMatch(/^1\. Left-clicked Button "新建" at \(\d+, \d+\)/)
  })

  it('words the demonstration and pick results for the agent', () => {
    const text = demoMessage(['1. Left-clicked Button "新建"'], true, { width: 1280, height: 800 })
    expect(text).toContain('[Demonstration]')
    expect(text).toContain('1280x800 screenshot')
    expect(text).toContain('app_skill save_macro')
    expect(demoMessage([], false)).toContain('No clicks were recorded')
    expect(pickResult({ index: -1, note: '' }, [], ['a', 'b'], 3000)).toContain('dismissed the choice after 3 s')
  })

  it('parses /interactive', () => {
    expect(parseInteractiveCommand('')).toBe('on')
    expect(parseInteractiveCommand('off')).toBe('off')
    expect(parseInteractiveCommand('status')).toBe('status')
    expect(parseInteractiveCommand('what')).toBe('invalid')
  })
})
