/**
 * Optional, zero-dependency Chromium CDP browser fast-lane.
 * When the user's Chrome/Edge exposes a local remote debugging port (e.g. 9222),
 * reads interactive DOM elements or page text directly over Node's built-in
 * `fetch` + `WebSocket`. Never launches a separate browser and fails quietly
 * back to UIA + OCR when no local debug port is open.
 */
import { isHarnessAddress } from './browser-host.js'

export interface CdpTarget {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

export interface CdpDomElement {
  role: string
  name: string
  selector: string
  x: number
  y: number
  width: number
  height: number
  value?: string
  editable?: boolean
  password?: boolean
}

export interface CdpSnapshot {
  port: number
  title: string
  url: string
  elements: CdpDomElement[]
}

const DEFAULT_PORTS = [9222, 9229]

/** Probe candidate localhost debugging ports and return the first matching visible page target. */
export async function findCdpTarget(options: {
  ports?: readonly number[]
  titleHint?: string
  harnessUrl?: string
  timeoutMs?: number
} = {}): Promise<{ port: number; target: CdpTarget } | undefined> {
  const ports = options.ports && options.ports.length > 0 ? options.ports : DEFAULT_PORTS
  const timeoutMs = options.timeoutMs ?? 280
  const hint = options.titleHint?.trim().toLowerCase() ?? ''

  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) continue
      const list = await res.json() as CdpTarget[]
      if (!Array.isArray(list)) continue
      const pages = list.filter(t =>
        t.type === 'page'
        && typeof t.webSocketDebuggerUrl === 'string'
        && !t.url.startsWith('devtools://')
        && !(options.harnessUrl && isHarnessAddress(t.url, options.harnessUrl)),
      )
      if (pages.length === 0) continue
      const matched = hint
        ? pages.find(p => p.title.toLowerCase().includes(hint) || hint.includes(p.title.toLowerCase()))
        : undefined
      return { port, target: matched ?? pages[0]! }
    } catch {
      // Port not listening or timed out: try next candidate.
    }
  }
  return undefined
}

/** Execute one CDP `Runtime.evaluate` returning JSON on a debugger WebSocket URL. */
export async function evalCdpJson<T>(wsUrl: string, expression: string, timeoutMs = 2500): Promise<T | undefined> {
  const WS = (globalThis as unknown as { WebSocket?: typeof WebSocket }).WebSocket
  if (typeof WS !== 'function') return undefined

  return new Promise<T | undefined>(resolve => {
    let settled = false
    const finish = (value: T | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch { /* ignore */ }
      resolve(value)
    }
    const ws = new WS(wsUrl)
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: false },
      }))
    })
    ws.addEventListener('message', event => {
      try {
        const msg = JSON.parse(String((event as MessageEvent).data)) as { id?: number; result?: { result?: { value?: T } } }
        if (msg.id === 1) finish(msg.result?.result?.value)
      } catch {
        finish(undefined)
      }
    })
    ws.addEventListener('error', () => finish(undefined))
    ws.addEventListener('close', () => finish(undefined))
  })
}

const COLLECT_DOM_SCRIPT = `(() => {
  const sel = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="textbox"],[contenteditable="true"]';
  const nodes = Array.from(document.querySelectorAll(sel));
  const out = [];
  const vw = window.innerWidth, vh = window.innerHeight;
  for (const el of nodes) {
    if (out.length >= 120) break;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const isPwd = tag === 'input' && type === 'password';
    const role = el.getAttribute('role') || (tag === 'a' ? 'Link' : tag === 'button' ? 'Button' : (tag === 'input' || tag === 'textarea' || el.isContentEditable) ? 'Edit' : tag);
    const name = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.getAttribute('title') || el.getAttribute('name') || '').trim().replace(/\\s+/g, ' ').slice(0, 100);
    const val = isPwd ? '[password]' : (typeof el.value === 'string' && el.value ? el.value.slice(0, 80) : undefined);
    const css = el.id ? '#' + CSS.escape(el.id) : tag + (el.getAttribute('name') ? '[name="' + el.getAttribute('name').replace(/"/g, '') + '"]' : '');
    out.push({
      role, name, selector: css,
      x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height),
      ...(val !== undefined ? { value: val } : {}),
      ...(tag === 'input' || tag === 'textarea' || el.isContentEditable ? { editable: true } : {}),
      ...(isPwd ? { password: true } : {}),
    });
  }
  return out;
})()`

/** Read visible interactive DOM controls from a local CDP-enabled browser tab. */
export async function readCdpElements(options: {
  ports?: readonly number[]
  titleHint?: string
  harnessUrl?: string
} = {}): Promise<CdpSnapshot | undefined> {
  const found = await findCdpTarget(options)
  if (!found?.target.webSocketDebuggerUrl) return undefined
  const elements = await evalCdpJson<CdpDomElement[]>(found.target.webSocketDebuggerUrl, COLLECT_DOM_SCRIPT)
  if (!Array.isArray(elements)) return undefined
  return { port: found.port, title: found.target.title, url: found.target.url, elements }
}

/** Read visible innerText from a local CDP-enabled browser tab (excluding password inputs). */
export async function readCdpText(options: {
  ports?: readonly number[]
  titleHint?: string
  harnessUrl?: string
  tail?: number
} = {}): Promise<{ port: number; title: string; url: string; text: string } | undefined> {
  const found = await findCdpTarget(options)
  if (!found?.target.webSocketDebuggerUrl) return undefined
  const text = await evalCdpJson<string>(found.target.webSocketDebuggerUrl, 'String(document.body && document.body.innerText ? document.body.innerText : "")')
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const maxTail = options.tail ?? 4000
  return { port: found.port, title: found.target.title, url: found.target.url, text: text.length > maxTail ? text.slice(-maxTail) : text }
}
