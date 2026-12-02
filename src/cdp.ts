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

const DEFAULT_PORTS = [9222]

const BROWSER_SUFFIX_RE = /\s*(?:[-–—]\s*(?:google\s+chrome|microsoft[\u200b\s]*edge|chromium|brave|vivaldi|opera|mozilla\s+firefox|360极速浏览器|qq浏览器)(?:\s*[-–—]\s*[^-–—]+)?|\(\d+\))$/i

/** Strip common browser window title suffixes so Chrome/Edge window titles match CDP page titles cleanly. */
export function normalizeBrowserTitle(title: string): string {
  let s = title.replace(/\u200b/g, '').trim()
  for (let i = 0; i < 2; i++) {
    const next = s.replace(BROWSER_SUFFIX_RE, '').trim()
    if (next === s) break
    s = next
  }
  return s.toLowerCase()
}

/** Verify a CDP WebSocket URL points strictly to the loopback interface on the expected port. */
export function isLocalCdpWsUrl(wsUrl: string, expectedPort?: number): boolean {
  try {
    const u = new URL(wsUrl)
    if (u.protocol !== 'ws:') return false
    const host = u.hostname.toLowerCase()
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') return false
    if (expectedPort !== undefined) {
      const port = Number(u.port)
      if (!Number.isInteger(port) || port !== expectedPort) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Probe candidate localhost debugging ports and return the matching visible page target.
 * Never falls back to an unrelated tab (`pages[0]`) when `titleHint` fails to match or multiple
 * tabs are ambiguous — callers fall back to UIA / OCR instead of leaking another tab's DOM.
 */
export async function findCdpTarget(options: {
  ports?: readonly number[]
  titleHint?: string
  urlHint?: string
  harnessUrl?: string
  timeoutMs?: number
} = {}): Promise<{ port: number; target: CdpTarget } | undefined> {
  const ports = options.ports && options.ports.length > 0 ? options.ports : DEFAULT_PORTS
  const timeoutMs = options.timeoutMs ?? 280
  const hint = options.titleHint ? normalizeBrowserTitle(options.titleHint) : ''
  const urlHint = options.urlHint?.trim().toLowerCase() ?? ''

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
        && isLocalCdpWsUrl(t.webSocketDebuggerUrl, port)
        && !t.url.startsWith('devtools://')
        && !t.url.startsWith('chrome-extension://')
        && !(options.harnessUrl && isHarnessAddress(t.url, options.harnessUrl)),
      )
      if (pages.length === 0) continue

      if (urlHint) {
        const byUrl = pages.find(p => p.url.toLowerCase().includes(urlHint))
        if (byUrl) return { port, target: byUrl }
      }

      if (hint) {
        // 1. Exact normalized title match (require uniqueness so duplicate-titled tabs never collide)
        const exact = pages.filter(p => normalizeBrowserTitle(p.title) === hint)
        if (exact.length === 1) return { port, target: exact[0]! }
        if (exact.length > 1) continue
        // 2. Safe substring match (skip empty/1-char titles to avoid accidental matches)
        const contains = pages.filter(p => {
          const t = normalizeBrowserTitle(p.title)
          return t.length >= 2 && (t.includes(hint) || hint.includes(t))
        })
        if (contains.length === 1) return { port, target: contains[0]! }
        // Ambiguous or unmatched titleHint: NEVER guess pages[0] (privacy/wrong-tab guard).
        continue
      }

      // Without a titleHint, only bind when there is a single unambiguous page target.
      if (pages.length === 1) return { port, target: pages[0]! }
    } catch {
      // Port not listening or timed out: try next candidate.
    }
  }
  return undefined
}

/** Execute one CDP `Runtime.evaluate` returning JSON on a validated local debugger WebSocket URL. */
export async function evalCdpJson<T>(wsUrl: string, expression: string, timeoutMs = 2500, expectedPort?: number): Promise<T | undefined> {
  if (!isLocalCdpWsUrl(wsUrl, expectedPort)) return undefined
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
  urlHint?: string
  harnessUrl?: string
} = {}): Promise<CdpSnapshot | undefined> {
  const found = await findCdpTarget(options)
  if (!found?.target.webSocketDebuggerUrl) return undefined
  const elements = await evalCdpJson<CdpDomElement[]>(found.target.webSocketDebuggerUrl, COLLECT_DOM_SCRIPT, 2500, found.port)
  if (!Array.isArray(elements)) return undefined
  return { port: found.port, title: found.target.title, url: found.target.url, elements }
}

/** Read visible innerText from a local CDP-enabled browser tab (excluding password inputs). */
export async function readCdpText(options: {
  ports?: readonly number[]
  titleHint?: string
  urlHint?: string
  harnessUrl?: string
  tail?: number
} = {}): Promise<{ port: number; title: string; url: string; text: string } | undefined> {
  const found = await findCdpTarget(options)
  if (!found?.target.webSocketDebuggerUrl) return undefined
  const text = await evalCdpJson<string>(found.target.webSocketDebuggerUrl, 'String(document.body && document.body.innerText ? document.body.innerText : "")', 2500, found.port)
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const maxTail = options.tail ?? 4000
  return { port: found.port, title: found.target.title, url: found.target.url, text: text.length > maxTail ? text.slice(-maxTail) : text }
}
