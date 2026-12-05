import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MessageConnection } from '../src/browser/connection.js'
import { ExtensionBridge, pipeName, syncTree } from '../src/browser/extension-bridge.js'
import { BrowserLanes, checkUrl, describeSnapshot, formatItems, jpegSize, type Tab } from '../src/browser/lane.js'
import { parsePageKeys, type PageSnapshot } from '../src/browser/page.js'
import { DesktopRouter } from '../src/hidden-desktop.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { promptText } from '../src/prompt.js'
import { extensionInstallPrompt } from '../src/client/index.js'
import { AccessControl } from '../src/access.js'
import { Computer } from '../src/computer.js'
import { OverlayController } from '../src/overlay.js'
import { DEFAULTS } from '../src/settings.js'
import { createTools } from '../src/tools.js'

describe('page keys', () => {
  it('parses named keys, characters and modifiers', () => {
    const [enter, selectAll, shiftTab] = parsePageKeys('Enter ctrl+a shift+Tab')
    expect(enter!.def.key).toBe('Enter')
    expect(selectAll!.def.code).toBe('KeyA')
    expect(selectAll!.modifiers).toBe(2)
    expect(shiftTab!.modifiers).toBe(8)
  })
  it('rejects unknown keys and empty input', () => {
    expect(() => parsePageKeys('ctrl+bogus')).toThrow(/Unknown key/)
    expect(() => parsePageKeys('  ')).toThrow()
  })
})

describe('checkUrl', () => {
  it('adds https and keeps web and file addresses', () => {
    expect(checkUrl('example.com')).toBe('https://example.com/')
    expect(checkUrl('file:///C:/x.html')).toBe('file:///C:/x.html')
    expect(checkUrl('about:blank')).toBe('about:blank')
  })
  it('refuses other schemes and the harness itself', () => {
    expect(() => checkUrl('javascript:alert(1)')).toThrow(/Only http/)
    expect(() => checkUrl('chrome://settings')).toThrow(/Only http/)
    expect(() => checkUrl('http://127.0.0.1:5555/chat', 'http://127.0.0.1:5555/')).toThrow(/DeepSeek Harness/)
  })
})

describe('snapshot text', () => {
  const snap: PageSnapshot = {
    url: 'https://example.com/', title: 'Example', vw: 1200, vh: 800, scrollY: 0, scrollH: 2000, truncated: false,
    items: [
      { id: 1, role: 'button', name: 'Go', x: 0, y: 0, w: 10, h: 10 },
      { id: 2, role: 'textbox', name: 'Pass', x: 0, y: 0, w: 10, h: 10, value: '', password: true },
      { id: 3, role: 'checkbox', name: 'Agree', x: 0, y: 0, w: 10, h: 10, checked: false, disabled: true },
    ],
  } as PageSnapshot
  it('numbers controls with their state', () => {
    expect(formatItems(snap)).toEqual(['[1] button "Go"', '[2] textbox "Pass" value="" password', '[3] checkbox "Agree" unchecked disabled'])
  })
  it('heads the list with the tab, lane and scroll position', () => {
    const tab = { key: 't1', lane: 'extension' } as Tab
    expect(describeSnapshot(tab, snap)).toMatch(/^Tab t1 \(your browser\): "Example" — https:\/\/example.com\/ \(viewport 1200x800, scrolled 0\/1200\)/)
  })
})

class FakeConnection extends MessageConnection {
  readonly sent: Array<Record<string, unknown>> = []
  protected write(message: Record<string, unknown>): void {
    this.sent.push(message)
    queueMicrotask(() => this.receive({ id: message.id, result: {} }))
  }
  emit(method: string, params: Record<string, unknown>): void { this.receive({ method, params }) }
  close(): void { this.closedByPeer() }
}

function lanes(conn: FakeConnection | undefined, browserLane: 'auto' | 'agent' | 'extension' | 'off' = 'auto'): BrowserLanes {
  return new BrowserLanes({
    settings: () => ({ browserLane, maxLongEdge: 1280, jpegQuality: 75, protectPasswords: true }),
    agent: {} as never,
    extension: { connection: conn, product: 'Chrome/140' },
  })
}

describe('browser lanes', () => {
  it('picks the extension in auto mode only while it is connected', () => {
    const conn = new FakeConnection()
    expect(lanes(conn).pick()).toBe('extension')
    expect(lanes(undefined).pick()).toBe('agent')
    expect(() => lanes(undefined, 'extension').pick()).toThrow(/extension is not connected/)
    expect(() => lanes(conn, 'off').pick()).toThrow(/turned off/)
    conn.close()
    expect(lanes(conn).pick()).toBe('agent')
  })

  it('lets one session take a tab the user shared, and gives it back when that session lets go', async () => {
    const conn = new FakeConnection()
    const l = lanes(conn)
    await l.wire('extension')
    expect(conn.sent[0]!.method).toBe('Target.setDiscoverTargets')
    conn.emit('DSH.tabShared', { targetInfo: { targetId: 'tab-7', url: 'https://example.com/', title: 'Shared' } })
    expect(l.list('s1').map(tab => tab.title)).toEqual(['Shared'])
    const tab = l.get('s1', undefined)
    expect(tab.session).toBe('s1')
    expect(l.list('s2')).toEqual([])
    expect(() => l.get('s2', tab.key)).toThrow(/No tab/)
    l.forget('s1')
    expect(l.list('s2').map(t => t.key)).toEqual([tab.key])
  })

  it('drops a destroyed tab and the tabs of a closed connection', async () => {
    const conn = new FakeConnection()
    const l = lanes(conn)
    await l.wire('extension')
    conn.emit('DSH.tabShared', { targetInfo: { targetId: 'tab-1', url: 'https://a/', title: 'A' } })
    conn.emit('DSH.tabShared', { targetInfo: { targetId: 'tab-2', url: 'https://b/', title: 'B' } })
    conn.emit('Target.targetDestroyed', { targetId: 'tab-1' })
    expect(l.list('s').map(t => t.title)).toEqual(['B'])
    conn.close()
    expect(l.list('s')).toEqual([])
  })
})

describe.skipIf(process.platform !== 'win32')('extension bridge', () => {
  let bridge: ExtensionBridge
  const secret = randomBytes(32)
  const saved = process.env.LOCALAPPDATA
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'dshcu-bridge-'))
    process.env.LOCALAPPDATA = dir
    mkdirSync(join(dir, 'dsh-computer-use', 'browser-host'), { recursive: true })
    writeFileSync(join(dir, 'dsh-computer-use', 'browser-host', 'secret.key'), secret.toString('hex'))
    bridge = new ExtensionBridge(() => {}, 100)
    bridge.start()
  })
  afterAll(() => {
    bridge.dispose()
    process.env.LOCALAPPDATA = saved
  })

  const mac = (key: Buffer, nonce: string): string => createHmac('sha256', key).update(nonce).digest('hex')
  function lines(socket: Socket): () => Promise<Record<string, unknown>> {
    let buffer = ''
    const queue: Array<Record<string, unknown>> = []
    const waiting: Array<(m: Record<string, unknown>) => void> = []
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, at)) as Record<string, unknown>
        buffer = buffer.slice(at + 1)
        const next = waiting.shift()
        if (next) next(message); else queue.push(message)
      }
    })
    return () => queue.length ? Promise.resolve(queue.shift()!) : new Promise(resolve => waiting.push(resolve))
  }
  // The test plays the browser host: it serves the pipe and waits for the bridge to connect.
  const open = (): Promise<Socket> => new Promise((resolve, reject) => {
    const server = createServer(socket => { server.close(); resolve(socket) })
    server.once('error', reject)
    server.listen(pipeName())
  })

  it('refuses a host that does not hold the secret', async () => {
    const socket = await open()
    const next = lines(socket)
    const challenge = await next()
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.write(`${JSON.stringify({ type: 'hello', mac: mac(randomBytes(32), String(challenge.nonce)), nonce: 'n' })}\n`)
    await closed
    expect(bridge.connection).toBeUndefined()
  })

  it('proves itself to the host, then relays protocol messages both ways', async () => {
    const socket = await open()
    const next = lines(socket)
    const challenge = await next()
    expect(challenge.type).toBe('challenge')
    const nonce = randomBytes(8).toString('hex')
    socket.write(`${JSON.stringify({ type: 'hello', mac: mac(secret, String(challenge.nonce)), nonce })}\n`)
    const welcome = await next()
    expect(welcome).toEqual({ type: 'welcome', mac: mac(secret, nonce) })
    const connected = new Promise<void>(resolve => bridge.onConnect(resolve))
    socket.write(`${JSON.stringify({ type: 'extension-hello', product: 'Edge/158', version: '1.0.0' })}\n`)
    await connected
    expect(bridge.product).toBe('Edge/158')
    const reply = bridge.connection!.send('Browser.getVersion')
    const request = await next()
    expect(request.method).toBe('Browser.getVersion')
    socket.write(`${JSON.stringify({ id: request.id, result: { product: 'Edge/158' } })}\n`)
    await expect(reply).resolves.toEqual({ product: 'Edge/158' })
    socket.destroy()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(bridge.connection).toBeUndefined()
  })
})

class FakeHelper implements HelperLike {
  readonly calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ cmd, args })
    if (cmd === 'desktop_launch') return { pid: 9, window: { hwnd: 500, pid: 9, exe: 'charmap.exe', title: 'Map' } } as T
    if (cmd === 'windows') return [{ hwnd: 100, pid: 1, exe: 'user.exe', title: 'Mine' }] as T
    if (cmd === 'desktop_call') {
      const request = args.request as { cmd: string }
      if (request.cmd === 'windows') return [{ hwnd: 500, pid: 9, exe: 'charmap.exe', title: 'Map' }] as T
      return { routed: request.cmd } as T
    }
    return { direct: cmd } as T
  }
  onEvent(_listener: (event: HelperEvent) => void): () => void { return () => {} }
  dispose(): void {}
}

describe('background desktop router', () => {
  it('leaves everything alone until a program is started there', async () => {
    const inner = new FakeHelper()
    const router = new DesktopRouter(inner)
    expect(await router.call('windows')).toHaveLength(1)
    expect(await router.closeAll()).toBe(0)
    expect(inner.calls.map(c => c.cmd)).toEqual(['windows'])
  })

  it('lists hidden windows and sends commands aimed at them to that desktop', async () => {
    const inner = new FakeHelper()
    const router = new DesktopRouter(inner)
    const started = await router.call<{ window: { hidden: boolean } }>('desktop_launch', { path: 'C:/x.exe' })
    expect(started.window.hidden).toBe(true)
    const rows = await router.call<Array<{ hwnd: number; hidden?: boolean }>>('windows')
    expect(rows.map(r => [r.hwnd, r.hidden === true])).toEqual([[100, false], [500, true]])
    expect(await router.call('ui', { hwnd: 500 })).toEqual({ routed: 'ui' })
    expect(await router.call('screenshot', { printHwnd: 500 })).toEqual({ routed: 'screenshot' })
    expect(await router.call('ui', { hwnd: 100 })).toEqual({ direct: 'ui' })
    expect(await router.call('occluded', { hwnd: 500 })).toEqual({ occluded: false })
    await expect(router.call('focus', { hwnd: 500 })).rejects.toThrow(/background desktop/)
  })
})

describe('prompt', () => {
  it('points web work at the browser tool and explains the background desktop', () => {
    expect(promptText('allow-all', { browser: true })).toContain('select lane "user"')
    expect(promptText('allow-all', { browser: true })).toContain('visible: true')
    expect(promptText('allow-all', { browser: true })).toContain('browser wait (never shell sleep)')
    expect(promptText('allow-all', { workMode: 'efficient', browser: true })).toContain('Efficient mode:')
    expect(promptText('allow-all')).not.toContain('select lane "user"')
    expect(promptText('allow-all', { workMode: 'background' })).toContain('hidden background desktop')
    expect(promptText('allow-all', { workMode: 'quiet' })).not.toContain('hidden background desktop')
  })
})

describe('extension defaults and shared-tab protection', () => {
  it('uses an expanded DSH tab group and exposes share-all controls', () => {
    const sw = readFileSync(join(process.cwd(), 'extension', 'sw.js'), 'utf8')
    expect(sw).toContain("const GROUP_TITLE = 'DSH'")
    expect(sw).toContain('collapsed: false')
    expect(sw).toContain("message?.type === 'share_all'")
    expect(sw).toContain("message?.type === 'set_allow_all'")
  })

  it('ignores shared tabs pointing at DeepSeek Harness itself', async () => {
    const conn = new FakeConnection()
    const l = new BrowserLanes({
      settings: () => ({ browserLane: 'auto', maxLongEdge: 1280, jpegQuality: 75, protectPasswords: true, harnessUrl: 'http://127.0.0.1:8765' }),
      agent: {} as never,
      extension: { connection: conn, product: 'Chrome/140' },
    })
    await l.wire('extension')
    conn.emit('DSH.tabShared', { targetInfo: { targetId: 'tab-dsh', url: 'http://127.0.0.1:8765/chat', title: 'DeepSeek Harness' } })
    conn.emit('DSH.tabShared', { targetInfo: { targetId: 'tab-web', url: 'https://example.com/', title: 'Example' } })
    expect(l.list('s1').map(t => t.url)).toEqual(['https://example.com/'])
  })
})

describe('extension install prompt', () => {
  it('names the browser page, the folder and the check', () => {
    const edge = extensionInstallPrompt('edge', 'C:/x/browser-extension')
    expect(edge).toContain('edge://extensions')
    expect(edge).toContain('C:/x/browser-extension')
    expect(edge).toContain('lane: "user"')
    expect(extensionInstallPrompt('chrome', 'C:/x')).toContain('chrome://extensions')
  })
})

describe('extension folder sync', () => {
  it('updates the folder in place, keeping the folder itself', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cu-sync-'))
    const from = join(base, 'from'), to = join(base, 'to')
    mkdirSync(join(from, 'icons'), { recursive: true })
    writeFileSync(join(from, 'manifest.json'), '{"v":2}')
    writeFileSync(join(from, 'icons', 'a.png'), 'png')
    mkdirSync(join(to, 'old'), { recursive: true })
    writeFileSync(join(to, 'manifest.json'), '{"v":1}')
    writeFileSync(join(to, 'stale.js'), 'x')
    const born = statSync(to).birthtimeMs
    await syncTree(from, to)
    expect(readFileSync(join(to, 'manifest.json'), 'utf8')).toBe('{"v":2}')
    expect(readFileSync(join(to, 'icons', 'a.png'), 'utf8')).toBe('png')
    expect(existsSync(join(to, 'stale.js'))).toBe(false)
    expect(existsSync(join(to, 'old'))).toBe(false)
    expect(statSync(to).birthtimeMs).toBe(born)
  })
})

describe('jpegSize', () => {
  it('reads actual width and height from a JPEG SOF0 header', () => {
    // Minimal SOI + APP0 + SOF0 (1265x631) + EOI
    const buf = Uint8Array.from([
      0xFF, 0xD8,
      0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00,
      0xFF, 0xC0, 0x00, 0x0B, 0x08,
      (631 >> 8) & 0xFF, 631 & 0xFF,
      (1265 >> 8) & 0xFF, 1265 & 0xFF,
      0x03, 0x01, 0x11, 0x00,
      0xFF, 0xD9,
    ])
    expect(jpegSize(buf)).toEqual({ width: 1265, height: 631 })
    expect(jpegSize(Uint8Array.from([0, 1, 2]))).toBeUndefined()
  })
})

describe('browser wait action', () => {
  function setupWaitTool(readPage: () => { title: string; url: string; text: string }) {
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
    const listeners = new Set<(event: HelperEvent) => void>()
    const helper: HelperLike = {
      async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
        calls.push({ cmd, args })
        if (cmd === 'displays') return [{ x: 0, y: 0, width: 1920, height: 1080, primary: true, dpi: 96, name: 'D1' }] as T
        if (cmd === 'windows') return [] as T
        return null as T
      },
      onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      dispose: () => {},
    }
    const emit = (ev: HelperEvent) => { for (const l of listeners) l(ev) }
    const settings = { ...DEFAULTS, accessMode: 'allow-all' as const, autoScreenshot: false }
    const access = new AccessControl()
    const overlay = new OverlayController(helper, () => settings, () => {})
    const computer = new Computer(helper, access, overlay, () => settings)
    const tab = { key: 't1', lane: 'extension' as const, targetId: 'tab-1', session: 's1', url: 'https://chat.example/', title: 'Chat', loading: false, opened: [], shotScale: 1, navigations: 0 }
    const fakeLanes = {
      get: () => tab,
      read: async () => readPage(),
    } as unknown as BrowserLanes
    const call = { session: 's1', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true }
    const tools = createTools({
      computer,
      browser: fakeLanes,
      async saveImage(shot, name) { return { attachmentId: 'a', mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } },
      async context() { return call },
    })
    const browser = tools.find(t => t.name === 'browser')!
    return { browser, calls, emit }
  }

  it('registers overlay_waiting and ends early when the user clicks skip_wait', async () => {
    const { browser, calls, emit } = setupWaitTool(() => ({ title: 'Chat', url: 'https://chat.example/', text: '思考中…' }))
    const pending = browser.execute({ action: 'wait', tab: 't1', duration: 20 }, {} as never) as Promise<{ text: string }>
    await new Promise(r => setTimeout(r, 80))
    expect(calls.some(c => c.cmd === 'overlay_waiting' && c.args.waiting === true)).toBe(true)
    emit({ event: 'skip_wait', reason: 'button' })
    const res = await pending
    expect(res.text).toContain('skipped early at user request')
    expect(calls.some(c => c.cmd === 'overlay_waiting' && c.args.waiting === false)).toBe(true)
  })

  it('stops at once with the reason when the tab can no longer be read', async () => {
    let reads = 0
    const { browser, calls } = setupWaitTool(() => {
      if (++reads >= 2) throw new Error('Tab t1 is no longer shared with DeepSeek Harness: the user closed the browser\'s debugging bar.')
      return { title: 'Chat', url: 'https://chat.example/', text: '正在思考…' }
    })
    const started = Date.now()
    await expect(browser.execute({ action: 'wait', tab: 't1', duration: 20, until: '鸡' }, {} as never)).rejects.toThrow(/no longer shared/)
    expect(Date.now() - started).toBeLessThan(3000)
    expect(calls.some(c => c.cmd === 'overlay_waiting' && c.args.waiting === false)).toBe(true)
  })

  it('gives up after reads keep failing for a few seconds instead of waiting out the duration', async () => {
    const { browser } = setupWaitTool(() => { throw new Error('Target closed') })
    const started = Date.now()
    await expect(browser.execute({ action: 'wait', tab: 't1', duration: 20, until: 'x' }, {} as never)).rejects.toThrow(/Target closed/)
    expect(Date.now() - started).toBeLessThan(7000)
  }, 10_000)

  it('rides out a reload: a couple of failed reads, then the page again', async () => {
    let reads = 0
    const { browser } = setupWaitTool(() => {
      reads++
      if (reads >= 3 && reads <= 5) throw new Error('Execution context was destroyed')
      return { title: 'Chat', url: 'https://chat.example/', text: reads > 5 ? '回答完成' : '正在思考' }
    })
    const res = await browser.execute({ action: 'wait', tab: 't1', duration: 20, until: '回答完成' }, {} as never) as { text: string }
    expect(res.text).toContain('found "回答完成"')
  }, 10_000)

  it('returns after a few seconds when the page never changes (the reply finished before the wait)', async () => {
    const { browser } = setupWaitTool(() => ({ title: 'Chat', url: 'https://chat.example/', text: '回答早就完成了' }))
    const started = Date.now()
    const res = await browser.execute({ action: 'wait', tab: 't1', duration: 20 }, {} as never) as { text: string }
    expect(Date.now() - started).toBeLessThan(4500)
    expect(res.text).toContain('has not changed')
  }, 10_000)

  it('holds while the user is typing in the page, then hands back soon after they stop', async () => {
    const t0 = Date.now()
    const { browser } = setupWaitTool(() => {
      const now = Date.now()
      // The user types for the first 4 s; the text never changes.
      return { title: 'Chat', url: 'https://chat.example/', text: '回答完成', now, input: now - t0 < 4000 ? now - 50 : t0 + 4000 } as never
    })
    const res = await browser.execute({ action: 'wait', tab: 't1', duration: 20 }, {} as never) as { text: string }
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(4900)
    expect(took).toBeLessThan(8000)
    expect(res.text).toContain('has not changed')
  }, 15_000)

  it('counts DOM changes as activity even when the text is the same', async () => {
    let muts = 0
    const t0 = Date.now()
    const { browser } = setupWaitTool(() => ({ title: 'Chat', url: 'https://chat.example/', text: '同一段文字', muts: Date.now() - t0 < 2000 ? ++muts : muts, now: Date.now() }) as never)
    const res = await browser.execute({ action: 'wait', tab: 't1', duration: 20 }, {} as never) as { text: string }
    // Active for 2 s, then 2.5 s without change.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4000)
    expect(res.text).toContain('has not changed')
  }, 15_000)

  it('exits early once `until` text appears on the page', async () => {
    let reads = 0
    const { browser } = setupWaitTool(() => ({
      title: 'Chat',
      url: 'https://chat.example/',
      text: ++reads >= 2 ? '思考完成：最终回答是 42' : '正在思考…',
    }))
    const res = await browser.execute({ action: 'wait', tab: 't1', duration: 15, until: '最终回答' }, {} as never) as { text: string }
    expect(res.text).toContain('found "最终回答"')
    expect(res.text).toContain('最终回答是 42')
  })

  it('streams browser typing and updates pet typing phase only when the tab is visible to the user', async () => {
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
    const typeOpts: Array<{ stream?: boolean }> = []
    const helper: HelperLike = {
      async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
        calls.push({ cmd, args })
        if (cmd === 'displays') return [{ x: 0, y: 0, width: 1920, height: 1080, primary: true, dpi: 96, name: 'D1' }] as T
        if (cmd === 'windows') return [] as T
        return null as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings = { ...DEFAULTS, accessMode: 'allow-all' as const, autoScreenshot: false, workMode: 'collab' as const, typingMode: 'stream' as const }
    const overlay = new OverlayController(helper, () => settings, () => {})
    const computer = new Computer(helper, new AccessControl(), overlay, () => settings)
    const tab = { key: 't1', lane: 'extension' as const, targetId: 'tab-1', session: 's1', url: 'https://chat.example/', title: 'Chat', loading: false, opened: [], shotScale: 1, navigations: 0, visible: true }
    const fakeLanes = {
      get: () => tab,
      type: async (_t: Tab, text: string, opts: { stream?: boolean; onProgress?: (d: number, n: number) => void }) => {
        typeOpts.push({ stream: opts.stream })
        opts.onProgress?.(4, text.length)
        return `Typed ${text.length} characters.`
      },
      report: async () => 'ok',
    } as unknown as BrowserLanes
    const call = { session: 's1', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true }
    const tools = createTools({
      computer,
      browser: fakeLanes,
      async saveImage(shot, name) { return { attachmentId: 'a', mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } },
      async context() { return call },
    })
    const browser = tools.find(t => t.name === 'browser')!

    await browser.execute({ action: 'type', tab: 't1', text: '这是一段用户正在观看的流式输入' }, {} as never)
    expect(typeOpts[0]?.stream).toBe(true)
    expect(calls.some(c => c.cmd === 'overlay_phase' && c.args.phase === 'typing')).toBe(true)
    expect(calls.filter(c => c.cmd === 'overlay_phase').at(-1)?.args.phase).toBe('tool')

    tab.visible = false
    await browser.execute({ action: 'type', tab: 't1', text: '这是后台不看的快速直输' }, {} as never)
    expect(typeOpts[1]?.stream).toBe(false)
  })
})
