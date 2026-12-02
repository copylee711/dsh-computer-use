/**
 * Per-session computer-use toggle pill rendered in the conversation composer's
 * left tool row (`conversation.input.left`). Clicking turns computer-use tools
 * and system-prompt guidance on or off for the current session without restart.
 */
import * as React from 'react'
import { ACCENT } from './accent.js'

const SESSION_ROUTE = '/api/dsh-computer-use/session'
const STYLE_ID = 'copylee-computer-use-composer-pill'

interface SessionState {
  ok?: boolean
  enabled: boolean
  explicit?: boolean
  inherited?: boolean
  defaultEnabled?: boolean
  alwaysOn?: boolean
  showPill?: boolean
}

export interface ComposerPillProps {
  sessionId?: string
}

const h = React.createElement

/** Client-side cache so switching between sessions does not flash stale state. */
const cache = new Map<string, boolean>()
/** Remember whether Settings hides the pill ("总是开启" mode) so remounts do not flash it. */
let cachedHidden: boolean | undefined

const PILL_CSS = `
.cl-cu-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, .28));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #666);
  font-size: 12px;
  line-height: 1;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex: none;
  transition: background-color .12s, border-color .12s, color .12s, opacity .12s;
}
.cl-cu-pill:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .08));
  color: var(--dsw-alias-label-primary, inherit);
}
.cl-cu-pill[data-active="true"] {
  border-color: color-mix(in srgb, ${ACCENT} 55%, transparent);
  background: color-mix(in srgb, ${ACCENT} 12%, transparent);
  color: ${ACCENT};
}
.cl-cu-pill[data-active="true"]:hover:not(:disabled) {
  background: color-mix(in srgb, ${ACCENT} 18%, transparent);
}
.cl-cu-pill:focus-visible {
  outline: 2px solid ${ACCENT};
  outline-offset: 2px;
}
.cl-cu-pill:disabled {
  opacity: .55;
  cursor: default;
}
.cl-cu-pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex: none;
}
`

function ensureStyle(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = PILL_CSS
  document.head.appendChild(style)
}

function isZh(): boolean {
  if (typeof document === 'undefined') return true
  const lang = (document.documentElement.lang || navigator.language || 'zh').toLowerCase()
  return lang.startsWith('zh')
}

function MonitorIcon() {
  return h('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  },
    h('rect', { x: 1.75, y: 2.5, width: 12.5, height: 8.5, rx: 1.5 }),
    h('path', { d: 'M5.5 13.5h5M8 11v2.5' }),
  )
}

export function createComposerPill(subscribeSettings?: (listener: () => void) => (() => void) | undefined) {
  return function ComposerPill(props: ComposerPillProps) {
    const sessionId = typeof props?.sessionId === 'string' && props.sessionId.trim() !== '' ? props.sessionId : undefined
    const [enabled, setEnabled] = React.useState<boolean>(() => (sessionId ? cache.get(sessionId) ?? false : false))
    const [hidden, setHidden] = React.useState<boolean>(() => cachedHidden === true)
    const [ready, setReady] = React.useState<boolean>(() => (sessionId ? cache.has(sessionId) && cachedHidden !== undefined : false))
    const [busy, setBusy] = React.useState(false)

    React.useEffect(() => { ensureStyle() }, [])

    const fetchState = React.useCallback(async (id: string, cancelled: { current: boolean }) => {
      try {
        const res = await fetch(`${SESSION_ROUTE}?sessionId=${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' })
        if (!res.ok) return
        const body = await res.json() as SessionState
        if (cancelled.current) return
        const value = body.enabled === true
        const hidePill = body.alwaysOn === true || body.showPill === false
        cache.set(id, value)
        cachedHidden = hidePill
        setEnabled(value)
        setHidden(hidePill)
        setReady(true)
      } catch {
        if (!cancelled.current) setReady(true)
      }
    }, [])

    React.useEffect(() => {
      if (!sessionId) return
      const cancelled = { current: false }
      if (cache.has(sessionId) && cachedHidden !== undefined) {
        setEnabled(cache.get(sessionId)!)
        setHidden(cachedHidden)
        setReady(true)
      } else {
        setEnabled(false)
        setReady(false)
      }
      void fetchState(sessionId, cancelled)
      const unsub = subscribeSettings?.(() => { void fetchState(sessionId, cancelled) })
      return () => {
        cancelled.current = true
        unsub?.()
      }
    }, [sessionId, fetchState])

    if (!sessionId || hidden || (!ready && cachedHidden !== false)) return null

    const zh = isZh()
    const label = zh ? '电脑控制' : 'Computer'
    const title = enabled
      ? (zh ? '当前会话已开启电脑控制，点击关闭' : 'Computer use is enabled for this session (click to disable)')
      : (zh ? '当前会话未开启电脑控制，点击开启' : 'Computer use is disabled for this session (click to enable)')

    const toggle = async () => {
      if (busy) return
      const next = !enabled
      setBusy(true)
      setEnabled(next)
      cache.set(sessionId, next)
      try {
        const res = await fetch(SESSION_ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, enabled: next }),
        })
        if (!res.ok) throw new Error('toggle failed')
        const body = await res.json() as SessionState
        const settled = body.enabled === true
        cache.set(sessionId, settled)
        setEnabled(settled)
      } catch {
        cache.set(sessionId, !next)
        setEnabled(!next)
      } finally {
        setBusy(false)
      }
    }

    return h('button', {
      type: 'button',
      className: 'cl-cu-pill',
      'data-active': enabled ? 'true' : 'false',
      'aria-pressed': enabled,
      'aria-label': title,
      title,
      disabled: busy || !ready,
      onClick: () => { void toggle() },
    },
      h(MonitorIcon, null),
      h('span', null, label),
      enabled ? h('span', { className: 'cl-cu-pill-dot', 'aria-hidden': 'true' }) : null,
    )
  }
}
