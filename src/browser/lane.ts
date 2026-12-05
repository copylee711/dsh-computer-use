/**
 * Web pages worked in the background: tabs of the agent browser (the
 * plugin's own Chrome / Edge) or, with the browser extension, background tabs
 * of the user's own browser. Every action goes to the page over the DevTools
 * protocol (synthetic mouse and key events, inserted text), so the user's
 * screen, pointer and keyboard are never touched.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentBrowser } from './agent-browser.js'
import type { CdpConnection, CdpEvent } from './connection.js'
import { activeIsPasswordScript, aimScript, focusScript, parsePageKeys, scrollScript, selectScript, snapshotScript, textScript, waitProbeScript, type PageSnapshot } from './page.js'
import { streamChunks } from '../text.js'

export type LaneKind = 'agent' | 'extension'
export type BrowserLaneSetting = 'auto' | 'agent' | 'extension' | 'off'

export interface BrowserSettings {
  browserLane: BrowserLaneSetting
  maxLongEdge: number
  jpegQuality: number
  protectPasswords: boolean
  harnessUrl?: string | undefined
}

/** The relay to the user's own browser (extension-bridge.ts). */
export interface ExtensionLike {
  readonly connection: CdpConnection | undefined
  /** "Chrome/131...", "Edge/131..." of the connected browser. */
  readonly product: string | undefined
}

export interface Tab {
  key: string
  lane: LaneKind
  targetId: string
  session: string
  sessionId?: string
  frameId?: string
  world?: number
  url: string
  title: string
  loading: boolean
  dialog?: { type: string; message: string }
  /** Tabs this one opened (target=_blank, window.open) since the last report. */
  opened: string[]
  /** Screenshot pixels per CSS pixel of the latest screenshot. */
  shotScale: number
  /** Main-frame navigations so far: an action that navigates waits for the next one. */
  navigations: number
  /** The user shared it from the extension: when a session lets go, it goes back to being shared. */
  shared?: true
  /** Whether this tab has been brought in front of the user (so visible actions like typing can stream smoothly). */
  visible?: boolean
  /** Set once the tab is gone (closed, or its browser quit): why, for the next action's error. */
  gone?: string
  /** The agent itself is closing it (action "close"), so its end is not news. */
  closing?: boolean
}

export interface PageShot { data: Uint8Array; width: number; height: number }

export interface WaitProbe { title: string; url: string; text: string; muts?: number; input?: number; now?: number }

/** Parse pixel dimensions from a JPEG SOF marker so reported size and click scale always match the actual image. */
export function jpegSize(buf: Uint8Array): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return undefined
  let i = 2
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xFF) { i++; continue }
    while (i < buf.length && buf[i] === 0xFF) i++
    if (i >= buf.length) break
    const marker = buf[i++]!
    if (marker === 0xD9 || marker === 0xDA) break
    if ((marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) continue
    if (i + 1 >= buf.length) break
    const len = (buf[i]! << 8) | buf[i + 1]!
    if (len < 2 || i + len > buf.length) break
    if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
      if (len >= 7) return { height: (buf[i + 3]! << 8) | buf[i + 4]!, width: (buf[i + 5]! << 8) | buf[i + 6]! }
    }
    i += len
  }
  return undefined
}

const SETTLE_MS = 10_000
/** Session of a tab the user shared and no session has used yet. */
const SHARED = '*'
const ITEMS_SHOWN = 80

const WEB_URL = /^(https?|file):/i

export function checkUrl(url: string, harnessUrl?: string): string {
  const trimmed = url.trim()
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed: URL
  try { parsed = new URL(withScheme) } catch { throw new Error(`Not a web address: ${url}`) }
  if (!WEB_URL.test(parsed.protocol) && parsed.href !== 'about:blank') throw new Error('Only http(s) and file pages can be opened in the background browser.')
  if (harnessUrl && parsed.origin === new URL(harnessUrl).origin) throw new Error('DeepSeek Harness itself cannot be opened in the background browser.')
  return parsed.href
}

/** One line per numbered control. */
export function formatItems(snap: PageSnapshot, limit = ITEMS_SHOWN): string[] {
  return snap.items.slice(0, limit).map(item => {
    const flags = [
      item.value !== undefined ? `value="${item.value}"` : '',
      item.checked !== undefined ? (item.checked ? 'checked' : 'unchecked') : '',
      item.password ? 'password' : '',
      item.disabled ? 'disabled' : '',
      item.offscreen ? 'offscreen' : '',
    ].filter(Boolean).join(' ')
    return `[${item.id}] ${item.role} "${item.name}"${flags ? ` ${flags}` : ''}`
  })
}

export function describeSnapshot(tab: Tab, snap: PageSnapshot, limit = ITEMS_SHOWN): string {
  const pos = snap.scrollH > snap.vh ? `, scrolled ${snap.scrollY}/${Math.max(0, snap.scrollH - snap.vh)}` : ''
  const head = `Tab ${tab.key} (${tab.lane === 'agent' ? 'agent browser' : 'your browser'}): "${snap.title.slice(0, 80)}" — ${snap.url.slice(0, 200)} (viewport ${snap.vw}x${snap.vh}${pos})`
  const lines = formatItems(snap, limit)
  const more = snap.items.length > limit || snap.truncated ? `\n… more controls: pass all: true or scroll to see them.` : ''
  return lines.length ? `${head}\n${lines.join('\n')}${more}` : `${head}\n(no controls in view)`
}

export class BrowserLanes {
  private readonly tabs = new Map<string, Tab>()
  private count = 0
  private readonly wired = new WeakSet<CdpConnection>()
  /** Tabs that went away under a session (key -> why), so its next call is told instead of "no tab t4". */
  private readonly gone = new Map<string, { session: string; why: string }>()

  constructor(private readonly o: {
    settings(): BrowserSettings
    agent: AgentBrowser
    extension?: ExtensionLike | undefined
    log?(message: string): void
    /** Run `work` and give the user back their foreground window if the browser took it. */
    keepForeground?<T>(work: () => Promise<T>, browserPid: () => number | undefined): Promise<T>
    /** Bring the agent browser's window to the user (after moving it on screen). */
    focusPid?(pid: number): Promise<void>
  }) {}

  /** Which lane a new tab goes to. */
  pick(prefer?: LaneKind): LaneKind {
    const setting = this.o.settings().browserLane
    if (setting === 'off') throw new Error('The background browser is turned off in settings.')
    const extension = this.o.extension?.connection && !this.o.extension.connection.closed
    const want = prefer ?? (setting === 'auto' ? (extension ? 'extension' : 'agent') : setting)
    if (want === 'extension' && !extension) {
      throw new Error('The browser extension is not connected. Install it from the plugin settings (浏览器 → 安装扩展) and keep that browser open, or use the agent browser (lane: "agent").')
    }
    return want
  }

  get extensionProduct(): string | undefined {
    return this.o.extension?.connection && !this.o.extension.connection.closed ? this.o.extension.product : undefined
  }

  private async connection(lane: LaneKind): Promise<CdpConnection> {
    let conn: CdpConnection | undefined
    if (lane === 'agent') {
      const run = () => this.o.agent.connect()
      conn = this.o.agent.running || !this.o.keepForeground ? await run() : await this.o.keepForeground(run, () => this.o.agent.info?.pid)
    } else {
      conn = this.o.extension?.connection
      if (!conn || conn.closed) throw new Error('The browser extension disconnected.')
    }
    if (!this.wired.has(conn)) {
      this.wired.add(conn)
      conn.on(event => this.event(lane, event))
      conn.onClose(() => {
        for (const [key, tab] of this.tabs) {
          if (tab.lane !== lane) continue
          this.markGone(tab, lane === 'agent' ? 'the agent browser was closed' : 'the browser (or its DeepSeek Harness extension) was closed')
          this.tabs.delete(key)
        }
      })
      await conn.send('Target.setDiscoverTargets', { discover: true }).catch(() => undefined)
    }
    return conn
  }

  private byTarget(lane: LaneKind, targetId: string): Tab | undefined {
    for (const tab of this.tabs.values()) if (tab.lane === lane && tab.targetId === targetId) return tab
    return undefined
  }

  private bySession(sessionId: string | undefined): Tab | undefined {
    if (!sessionId) return undefined
    for (const tab of this.tabs.values()) if (tab.sessionId === sessionId) return tab
    return undefined
  }

  /** Start listening to a connection that just came up (the extension), so tabs the user shares are known before they are used. */
  async wire(lane: LaneKind): Promise<void> {
    await this.connection(lane)
  }

  private event(lane: LaneKind, e: CdpEvent): void {
    const p = e.params
    if (e.method === 'DSH.tabShared') {
      // The user shared a tab of their browser from the extension's popup: any session may take it.
      const info = p.targetInfo as { targetId: string; url?: string; title?: string } | undefined
      const harness = this.o.settings().harnessUrl
      if (info?.url && harness && info.url.toLowerCase().startsWith(harness.toLowerCase())) return
      if (info && !this.byTarget(lane, info.targetId)) Object.assign(this.add(lane, info.targetId, SHARED, info.url ?? '', info.title ?? ''), { loading: false, shared: true, visible: true })
      return
    }
    if (e.method === 'Target.targetCreated') {
      const info = p.targetInfo as { targetId: string; type: string; openerId?: string; url?: string; title?: string } | undefined
      if (!info || info.type !== 'page' || !info.openerId) return
      const opener = this.byTarget(lane, info.openerId)
      if (!opener || this.byTarget(lane, info.targetId)) return
      const tab = this.add(lane, info.targetId, opener.session, info.url ?? '', info.title ?? '')
      opener.opened.push(tab.key)
      return
    }
    if (e.method === 'Target.targetDestroyed' || e.method === 'Target.detachedFromTarget') {
      const tab = e.method === 'Target.targetDestroyed' ? this.byTarget(lane, String(p.targetId)) : this.bySession(String(p.sessionId))
      if (!tab) return
      if (e.method === 'Target.targetDestroyed') { this.markGone(tab, 'it was closed'); this.tabs.delete(tab.key) }
      else { delete tab.sessionId; delete tab.world }
      return
    }
    if (e.method === 'Target.targetInfoChanged') {
      const info = p.targetInfo as { targetId: string; url?: string; title?: string } | undefined
      const tab = info ? this.byTarget(lane, info.targetId) : undefined
      if (tab && info) { tab.url = info.url ?? tab.url; tab.title = info.title ?? tab.title }
      return
    }
    const tab = this.bySession(e.sessionId)
    if (!tab) return
    const mainFrame = (id: unknown) => tab.frameId !== undefined && id === tab.frameId
    switch (e.method) {
      case 'Page.javascriptDialogOpening':
        tab.dialog = { type: String(p.type ?? 'alert'), message: String(p.message ?? '').slice(0, 300) }
        break
      case 'Page.javascriptDialogClosed':
        delete tab.dialog
        break
      case 'Page.frameStartedLoading':
        if (mainFrame(p.frameId)) tab.loading = true
        break
      case 'Page.frameStoppedLoading':
        if (mainFrame(p.frameId)) tab.loading = false
        break
      case 'Page.frameNavigated': {
        const frame = p.frame as { id?: string; parentId?: string; url?: string } | undefined
        if (frame && !frame.parentId) { delete tab.world; tab.navigations++; if (frame.url) tab.url = frame.url }
        break
      }
      case 'Runtime.executionContextsCleared':
        delete tab.world
        break
    }
  }

  private markGone(tab: Tab, why: string): void {
    tab.gone = why
    if (!tab.closing) this.gone.set(tab.key, { session: tab.session, why })
  }

  /** Why a tab of this session is gone, as an error for the action that wanted it. */
  private goneError(key: string, why: string): Error {
    return new Error(`Tab ${key} is gone: ${why}, most likely by the user. Do not retry it. If the task still needs the page, open it again with action "open" (it starts fresh: re-check what was already done there), or ask the user whether to continue.`)
  }

  private add(lane: LaneKind, targetId: string, session: string, url: string, title: string): Tab {
    const tab: Tab = { key: `t${++this.count}`, lane, targetId, session, url, title, loading: true, opened: [], shotScale: 1, navigations: 0 }
    this.tabs.set(tab.key, tab)
    return tab
  }

  list(session: string): Tab[] {
    return [...this.tabs.values()].filter(tab => tab.session === session || tab.session === SHARED)
  }

  get(session: string, key: string | undefined): Tab {
    const mine = this.list(session)
    if (key === undefined || key === '') {
      if (mine.length === 1) { if (mine[0]!.session === SHARED) mine[0]!.session = session; return mine[0]! }
      if (mine.length === 0) throw new Error('No background tab yet: open one with action "open".')
      throw new Error(`Several tabs are open (${mine.map(tab => tab.key).join(', ')}): pass tab.`)
    }
    const tab = this.tabs.get(key)
    const gone = tab ? undefined : this.gone.get(key)
    if (gone?.session === session) throw this.goneError(key, gone.why)
    if (tab?.session === SHARED) tab.session = session
    if (!tab || tab.session !== session) throw new Error(`No tab ${key} in this session; open tabs: ${mine.map(t => t.key).join(', ') || 'none'}.`)
    return tab
  }

  private async attach(tab: Tab): Promise<{ conn: CdpConnection; sessionId: string }> {
    if (tab.gone) throw this.goneError(tab.key, tab.gone)
    const conn = await this.connection(tab.lane)
    if (!tab.sessionId) {
      const res = await conn.send<{ sessionId: string }>('Target.attachToTarget', { targetId: tab.targetId, flatten: true }).catch((error: unknown) => {
        // Extensions before 1.0.3 forget a tab when the user closes the browser's debugging bar.
        if (/not opened by DeepSeek Harness or shared/i.test(String(error))) {
          throw new Error(`Tab ${tab.key} is no longer shared with DeepSeek Harness: the user closed the browser's debugging bar or stopped sharing the tab. Do not retry it: open the page again with action "open" (lane "user"), or ask the user to share the tab from the extension's popup.`)
        }
        throw error
      })
      tab.sessionId = res.sessionId
      await conn.send('Page.enable', {}, tab.sessionId)
      await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }, tab.sessionId).catch(() => undefined)
      const tree = await conn.send<{ frameTree: { frame: { id: string; url: string } } }>('Page.getFrameTree', {}, tab.sessionId)
      tab.frameId = tree.frameTree.frame.id
      tab.url = tree.frameTree.frame.url
      tab.loading = false
    }
    return { conn, sessionId: tab.sessionId }
  }

  private async evaluate<T>(tab: Tab, expression: string, retry = true): Promise<T> {
    const { conn, sessionId } = await this.attach(tab)
    if (tab.world === undefined) {
      const world = await conn.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: tab.frameId, worldName: 'dsh-computer-use' }, sessionId)
      tab.world = world.executionContextId
    }
    try {
      const res = await conn.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
        expression, contextId: tab.world, returnByValue: true, awaitPromise: true,
      }, sessionId)
      if (res.exceptionDetails) throw new Error(`Page script failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'error'}`)
      return res.result?.value as T
    } catch (error) {
      if (retry && /context|Execution context|Cannot find/i.test(String(error))) {
        delete tab.world
        return this.evaluate<T>(tab, expression, false)
      }
      throw error
    }
  }

  /** Wait for a navigation or load the last action started to finish (up to 10 s). */
  private async settle(tab: Tab, signal?: AbortSignal, navigatedFrom?: number): Promise<void> {
    await sleep(250, undefined, signal ? { signal } : undefined)
    const until = Date.now() + SETTLE_MS
    // An address being opened: wait for the new document to commit before judging readyState.
    if (navigatedFrom !== undefined) {
      while (tab.navigations === navigatedFrom && Date.now() < until - 5000 && !tab.dialog) await sleep(100, undefined, signal ? { signal } : undefined)
    }
    while (Date.now() < until) {
      if (tab.dialog) return
      const state = await this.evaluate<string>(tab, 'document.readyState').catch(() => 'loading')
      if (state === 'complete' || (state === 'interactive' && !tab.loading)) return
      await sleep(200, undefined, signal ? { signal } : undefined)
    }
  }

  private blockedByDialog(tab: Tab): void {
    if (tab.dialog) throw new Error(`A ${tab.dialog.type} dialog is open in ${tab.key}: "${tab.dialog.message}". Answer it with action "dialog" (accept true/false) first.`)
  }

  async open(session: string, url: string, prefer?: LaneKind, signal?: AbortSignal): Promise<Tab> {
    const href = checkUrl(url, this.o.settings().harnessUrl)
    const lane = this.pick(prefer)
    const conn = await this.connection(lane)
    const { targetId } = await conn.send<{ targetId: string }>('Target.createTarget', { url: href, background: true })
    const tab = this.byTarget(lane, targetId) ?? this.add(lane, targetId, session, href, '')
    tab.session = session
    await this.attach(tab)
    // A new tab starts on about:blank: wait for the address to commit before judging readyState.
    if (href !== 'about:blank') {
      const until = Date.now() + 5000
      while (Date.now() < until && !tab.dialog) {
        const at = await this.evaluate<string>(tab, 'location.href').catch(() => 'about:blank')
        if (!/^about:blank/.test(at)) break
        await sleep(100, undefined, signal ? { signal } : undefined)
      }
    }
    await this.settle(tab, signal)
    return tab
  }

  async snapshot(tab: Tab, all = false): Promise<PageSnapshot> {
    this.blockedByDialog(tab)
    const snap = await this.evaluate<PageSnapshot>(tab, snapshotScript(all, all ? 400 : 150))
    tab.url = snap.url
    tab.title = snap.title
    return snap
  }

  /** Text describing the tab now, for an action's result. */
  async report(tab: Tab, withControls: boolean): Promise<string> {
    const lines: string[] = []
    if (tab.dialog) lines.push(`${/^[aeiou]/i.test(tab.dialog.type) ? 'An' : 'A'} ${tab.dialog.type} dialog is open: "${tab.dialog.message}". Answer it with action "dialog".`)
    if (tab.opened.length) {
      lines.push(`The page opened new tab${tab.opened.length > 1 ? 's' : ''} ${tab.opened.join(', ')} (pass tab to work there).`)
      tab.opened = []
    }
    if (!tab.dialog) {
      if (withControls) lines.push(describeSnapshot(tab, await this.snapshot(tab)))
      else {
        const info = await this.evaluate<{ title: string; url: string }>(tab, '({ title: document.title, url: location.href })').catch(() => ({ title: tab.title, url: tab.url }))
        lines.push(`Tab ${tab.key}: "${info.title.slice(0, 80)}" — ${info.url.slice(0, 200)}`)
      }
    }
    return lines.join('\n')
  }

  /**
   * Input that opens alert / confirm / prompt does not return until the dialog
   * is answered: stop waiting as soon as one opens (the result reports it).
   */
  private async orDialog(tab: Tab, work: Promise<unknown>): Promise<void> {
    work.catch(() => undefined)
    let done = false
    const finished = work.then(() => { done = true }, error => { done = true; if (!tab.dialog) throw error })
    while (!done && !tab.dialog) await Promise.race([finished, sleep(50)])
    if (done) await finished
  }

  private async mouse(tab: Tab, x: number, y: number, count = 1, button: 'left' | 'right' | 'middle' = 'left'): Promise<void> {
    const { conn, sessionId } = await this.attach(tab)
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId)
    for (let i = 1; i <= count && !tab.dialog; i++) {
      await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i }, sessionId)
      await this.orDialog(tab, conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i }, sessionId, 60_000))
    }
  }

  private async aim(tab: Tab, id: number): Promise<{ x: number; y: number; role: string; name: string; password: boolean; editable: boolean }> {
    const aim = await this.evaluate<{ missing?: boolean; x: number; y: number; covered: boolean; cover: string; role: string; name: string; password: boolean; disabled: boolean; editable: boolean }>(tab, aimScript(id))
    if (!aim || aim.missing) throw new Error(`Control [${id}] is no longer on the page: take a new snapshot.`)
    if (aim.disabled) throw new Error(`${aim.role} "${aim.name}" [${id}] is disabled.`)
    if (aim.covered) throw new Error(`${aim.role} "${aim.name}" [${id}] is covered by ${aim.cover} (a popup or banner?): deal with that first.`)
    return aim
  }

  async click(tab: Tab, target: { id?: number; x?: number; y?: number }, options: { count?: number; button?: 'left' | 'right' | 'middle'; signal?: AbortSignal } = {}): Promise<string> {
    this.blockedByDialog(tab)
    const before = tab.url
    let what: string
    let x: number, y: number
    if (target.id !== undefined) {
      const aim = await this.aim(tab, target.id)
      x = aim.x; y = aim.y
      what = `${aim.role} "${aim.name}" [${target.id}]`
    } else if (target.x !== undefined && target.y !== undefined) {
      x = target.x / tab.shotScale; y = target.y / tab.shotScale
      what = `(${target.x}, ${target.y})`
    } else throw new Error('click needs element (a control number from the snapshot) or coordinate.')
    const from = tab.navigations
    await this.mouse(tab, x, y, options.count ?? 1, options.button ?? 'left')
    await sleep(150)
    await this.settle(tab, options.signal, tab.loading ? from : undefined)
    const moved = tab.url !== before ? ' The page navigated.' : ''
    return `Clicked ${what}.${moved}`
  }

  async type(
    tab: Tab,
    text: string,
    options: {
      id?: number
      replace?: boolean
      submit?: boolean
      signal?: AbortSignal
      stream?: boolean
      streamDelayMs?: number
      onProgress?: (done: number, total: number) => void
    } = {},
  ): Promise<string> {
    this.blockedByDialog(tab)
    const { conn, sessionId } = await this.attach(tab)
    const protect = this.o.settings().protectPasswords
    let what = 'the focused field'
    if (options.id !== undefined) {
      const aim = await this.aim(tab, options.id)
      if (protect && aim.password) throw new Error('Refused to type into a password field. Show the tab to the user (action "show") and ask them to type it, then continue.')
      what = `${aim.role} "${aim.name}" [${options.id}]`
      if (!aim.editable) throw new Error(`${what} is not a text field: use click, or select for a drop-down.`)
      let focus = await this.evaluate<{ missing?: boolean; focused?: boolean }>(tab, focusScript(options.id, options.replace === true))
      if (!focus?.focused) {
        await this.mouse(tab, aim.x, aim.y)
        focus = await this.evaluate<{ missing?: boolean; focused?: boolean }>(tab, focusScript(options.id, options.replace === true))
      }
    } else {
      if (protect && await this.evaluate<boolean>(tab, activeIsPasswordScript())) throw new Error('Refused to type into a password field. Show the tab to the user (action "show") and ask them to type it, then continue.')
      if (options.replace) await this.keys(tab, 'ctrl+a')
    }
    if (text !== '') {
      const chunks = options.stream === true ? streamChunks(text) : [text]
      const delayMs = options.streamDelayMs ?? 28
      let done = 0
      const total = Array.from(text).length
      for (const [index, chunk] of chunks.entries()) {
        if (options.signal?.aborted) throw new Error('Cancelled.')
        await conn.send('Input.insertText', { text: chunk }, sessionId)
        done += Array.from(chunk).length
        if (chunks.length > 1) {
          if (index === 0 || index === chunks.length - 1 || index % 4 === 0) options.onProgress?.(done, total)
          if (index < chunks.length - 1 && delayMs > 0) {
            await sleep(delayMs, undefined, { signal: options.signal }).catch(error => {
              if (options.signal?.aborted) throw new Error('Cancelled.')
              throw error
            })
          }
        }
      }
    }
    if (options.submit) {
      await this.keys(tab, 'Enter')
      await this.settle(tab, options.signal)
    }
    return `Typed ${text.length} characters into ${what}${options.replace ? ' (replacing its text)' : ''}${options.submit ? ' and pressed Enter' : ''}.`
  }

  private static readonly COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' }

  async keys(tab: Tab, text: string): Promise<string> {
    this.blockedByDialog(tab)
    const { conn, sessionId } = await this.attach(tab)
    for (const { def, modifiers } of parsePageKeys(text)) {
      const chord = (modifiers & (1 | 2 | 4)) !== 0
      const command = (modifiers & 2) !== 0 && def.key.length === 1 ? BrowserLanes.COMMANDS[def.key.toLowerCase()] : undefined
      const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers }
      if (tab.dialog) break
      await this.orDialog(tab, conn.send('Input.dispatchKeyEvent', {
        type: def.text && !chord ? 'keyDown' : 'rawKeyDown', ...base,
        ...(def.text && !chord ? { text: def.text, unmodifiedText: def.text } : {}),
        ...(command ? { commands: [command] } : {}),
      }, sessionId, 60_000))
      if (!tab.dialog) await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId)
    }
    return `Pressed ${text}.`
  }

  async scroll(tab: Tab, direction: 'up' | 'down' | 'left' | 'right', amount: number, id?: number): Promise<string> {
    this.blockedByDialog(tab)
    const step = 100 * Math.max(1, Math.min(30, Math.round(amount)))
    const dx = direction === 'right' ? step : direction === 'left' ? -step : 0
    const dy = direction === 'down' ? step : direction === 'up' ? -step : 0
    const res = await this.evaluate<{ box: boolean; moved: boolean; top: number; max: number }>(tab, scrollScript(id, dx, dy))
    await sleep(200)
    const where = res.box ? 'the scrollable box' : 'the page'
    return res.moved ? `Scrolled ${where} ${direction} (now at ${res.top}/${res.max}).` : `${where[0]!.toUpperCase()}${where.slice(1)} cannot scroll further ${direction} (at ${res.top}/${res.max}).`
  }

  async select(tab: Tab, id: number, option: string): Promise<string> {
    this.blockedByDialog(tab)
    const res = await this.evaluate<{ missing?: boolean; notSelect?: boolean; chosen?: string; options?: string[] }>(tab, selectScript(id, option))
    if (res.missing) throw new Error(`Control [${id}] is no longer on the page: take a new snapshot.`)
    if (res.notSelect) throw new Error(`[${id}] is not a <select>: click it and pick the option instead.`)
    if (!res.chosen) throw new Error(`No option "${option}" in [${id}]. Options: ${(res.options ?? []).map(o => `"${o}"`).join(', ')}`)
    return `Selected "${res.chosen}" in [${id}].`
  }

  async navigate(tab: Tab, to: string, signal?: AbortSignal): Promise<string> {
    this.blockedByDialog(tab)
    const { conn, sessionId } = await this.attach(tab)
    const from = tab.navigations
    if (to === 'back' || to === 'forward') await this.evaluate(tab, `history.${to}()`)
    else if (to === 'reload') await conn.send('Page.reload', {}, sessionId)
    else {
      const href = checkUrl(to, this.o.settings().harnessUrl)
      const res = await conn.send<{ errorText?: string }>('Page.navigate', { url: href }, sessionId)
      if (res.errorText) throw new Error(`Could not open ${href}: ${res.errorText}`)
    }
    await this.settle(tab, signal, from)
    return to === 'back' || to === 'forward' || to === 'reload' ? `Went ${to}.` : `Opened ${to}.`
  }

  async dialog(tab: Tab, accept: boolean, text?: string): Promise<string> {
    if (!tab.dialog) return 'No dialog is open.'
    const { conn, sessionId } = await this.attach(tab)
    const was = tab.dialog
    await conn.send('Page.handleJavaScriptDialog', { accept, ...(text !== undefined ? { promptText: text } : {}) }, sessionId)
    delete tab.dialog
    return `${accept ? 'Accepted' : 'Dismissed'} the ${was.type} "${was.message.slice(0, 80)}".`
  }

  async read(tab: Tab): Promise<{ title: string; url: string; text: string }> {
    this.blockedByDialog(tab)
    return this.evaluate(tab, textScript())
  }

  /** The page text with its DOM-change counter and the user's last input in it (for wait). */
  async probe(tab: Tab): Promise<WaitProbe> {
    this.blockedByDialog(tab)
    return this.evaluate(tab, waitProbeScript())
  }

  async screenshot(tab: Tab): Promise<PageShot> {
    this.blockedByDialog(tab)
    const { conn, sessionId } = await this.attach(tab)
    const m = await conn.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics', {}, sessionId)
    const v = m.cssVisualViewport
    const s = this.o.settings()
    const scale = Math.min(1, s.maxLongEdge / Math.max(v.clientWidth, v.clientHeight))
    const rawDpr = await this.evaluate<number>(tab, 'window.devicePixelRatio || 1').catch(() => 1)
    const dpr = typeof rawDpr === 'number' && Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1
    const shot = await conn.send<{ data: string }>('Page.captureScreenshot', {
      format: 'jpeg', quality: s.jpegQuality,
      clip: { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: scale / dpr },
    }, sessionId, 20_000)
    const data = Buffer.from(shot.data, 'base64')
    const actual = jpegSize(data)
    const width = actual?.width ?? Math.round(v.clientWidth * scale)
    const height = actual?.height ?? Math.round(v.clientHeight * scale)
    tab.shotScale = actual && v.clientWidth > 0 ? actual.width / v.clientWidth : scale
    return { data, width, height }
  }

  async close(tab: Tab): Promise<string> {
    const conn = await this.connection(tab.lane)
    tab.closing = true
    await conn.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => undefined)
    this.tabs.delete(tab.key)
    return `Closed tab ${tab.key}.`
  }

  /** Put the tab in front of the user (a login, a CAPTCHA, something to look at). */
  async show(tab: Tab, visible: boolean, screen: { x: number; y: number; width: number; height: number }): Promise<string> {
    const conn = await this.connection(tab.lane)
    tab.visible = visible
    if (tab.lane === 'extension') {
      await conn.send('DSH.showTab', { targetId: tab.targetId, visible })
      return visible ? `Tab ${tab.key} is now in front in the user's browser.` : `Left tab ${tab.key} in the background.`
    }
    const { windowId } = await conn.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId: tab.targetId })
    if (visible) {
      const width = Math.min(1280, screen.width - 80), height = Math.min(900, screen.height - 80)
      await conn.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      await conn.send('Browser.setWindowBounds', { windowId, bounds: { left: screen.x + Math.round((screen.width - width) / 2), top: screen.y + Math.round((screen.height - height) / 2), width, height } })
      await conn.send('Target.activateTarget', { targetId: tab.targetId })
      const pid = this.o.agent.info?.pid
      if (pid && this.o.focusPid) await this.o.focusPid(pid)
      return `The agent browser window with tab ${tab.key} is now on the user's screen. Call show with visible: false when they are done.`
    }
    await conn.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
    await conn.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000 } })
    return `The agent browser window is off screen again.`
  }

  /** The session's turn ended or it was disposed: forget its tabs (they stay open in the browser). */
  forget(session: string): void {
    for (const [key, gone] of this.gone) if (gone.session === session) this.gone.delete(key)
    for (const [key, tab] of this.tabs) {
      if (tab.session !== session) continue
      if (tab.shared) tab.session = SHARED
      else this.tabs.delete(key)
    }
  }
}
