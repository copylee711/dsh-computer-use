/**
 * Composer `@` reference source for running Windows application windows.
 * Uses DSH's optional `inputTriggers` service (`ctx.inject(['inputTriggers'])`)
 * and queries the passive read-only `/api/dsh-computer-use/windows` endpoint
 * without ever lighting up the overlay or focusing any window.
 */

const WINDOWS_ROUTE = '/api/dsh-computer-use/windows'
const SOURCE_NAME = 'copylee-computer-use:windows'
const REF_PREFIX = 'cu-window:'

interface WindowRow {
  hwnd: number
  pid: number
  exe: string
  title: string
  minimized: boolean
  foreground: boolean
}

interface InputTriggersLike {
  registerSource?(source: {
    trigger: string
    name: string
    showGroupTitle?: boolean
    lexicon?: () => unknown[]
    subscribeLexicon?: (session: unknown, listener: () => void) => () => void
    candidates: (session: unknown, request?: { query?: string; quoted?: boolean; drilled?: boolean; signal?: AbortSignal }) => Promise<unknown[]>
    onPick: (pick: { candidate?: { value?: unknown; label?: string; description?: string } }) => unknown
    codec?: {
      clipboardText?: (ref: string) => string
      serialize?: (ref: string, signal?: AbortSignal) => Promise<string>
    }
  }): () => void
}

function isZh(): boolean {
  if (typeof document === 'undefined') return true
  const lang = (document.documentElement.lang || navigator.language || 'zh').toLowerCase()
  return lang.startsWith('zh')
}

function formatRefText(win: Pick<WindowRow, 'hwnd' | 'pid' | 'exe' | 'title'>): string {
  const cleanTitle = win.title.replace(/[\r\n\]]+/g, ' ').trim().slice(0, 80)
  return `[窗口: ${cleanTitle} | exe=${win.exe} | hwnd=${win.hwnd} | pid=${win.pid}]`
}

function parseWindowRef(ref: string): { hwnd: number; pid: number; exe: string; title: string } | undefined {
  if (!ref.startsWith(REF_PREFIX)) return undefined
  const body = ref.slice(REF_PREFIX.length)
  const parts = body.split('|')
  const hwnd = Number.parseInt(parts[0] ?? '', 10)
  const pid = Number.parseInt(parts[1] ?? '', 10)
  if (!Number.isFinite(hwnd) || !Number.isFinite(pid)) return undefined
  return {
    hwnd,
    pid,
    exe: decodeURIComponent(parts[2] ?? ''),
    title: decodeURIComponent(parts[3] ?? ''),
  }
}

export function registerWindowReferenceSource(scope: {
  effect(fn: () => (() => void) | void, label?: string): void
  inputTriggers?: InputTriggersLike
}): void {
  const triggers = scope.inputTriggers
  if (typeof triggers?.registerSource !== 'function') return

  const zh = isZh()
  const section = zh ? '运行中的窗口' : 'Running windows'

  scope.effect(() => triggers.registerSource!({
    trigger: '@',
    name: SOURCE_NAME,
    showGroupTitle: false,
    lexicon: () => [],
    subscribeLexicon: () => () => {},
    async candidates(_session, request) {
      if (request?.quoted || request?.drilled) return []
      const rawQuery = (request?.query ?? '').trim()
      // Allow `@窗口:微信` / `@win:chrome` category narrowing as well as direct search.
      const narrowed = rawQuery.replace(/^(窗口|应用|win|window|app)\s*[:：]\s*/i, '')
      try {
        const res = await fetch(`${WINDOWS_ROUTE}?q=${encodeURIComponent(narrowed)}`, {
          credentials: 'same-origin',
          cache: 'no-store',
          ...(request?.signal ? { signal: request.signal } : {}),
        })
        if (!res.ok) return []
        const body = await res.json() as { ok?: boolean; windows?: WindowRow[] }
        const rows = Array.isArray(body.windows) ? body.windows : []
        return rows.map(win => {
          const shortTitle = win.title.slice(0, 48)
          const ref = `${REF_PREFIX}${win.hwnd}|${win.pid}|${encodeURIComponent(win.exe)}|${encodeURIComponent(shortTitle)}`
          return {
            name: shortTitle,
            label: `${shortTitle}`,
            description: `${win.exe}${win.minimized ? (zh ? ' · 已最小化' : ' · minimized') : ''}`,
            icon: 'window',
            section,
            value: { kind: 'cu-window', ref, win },
          }
        })
      } catch {
        return []
      }
    },
    onPick(pick) {
      const value = pick?.candidate?.value as { kind?: string; ref?: string; win?: WindowRow } | undefined
      if (value?.kind !== 'cu-window' || !value.ref || !value.win) return { text: '' }
      const label = value.win.title.slice(0, 32) || value.win.exe
      return {
        insert: {
          source: SOURCE_NAME,
          ref: value.ref,
          label,
          appearance: 'file',
          clipboardText: formatRefText(value.win),
        },
      }
    },
    codec: {
      clipboardText: ref => {
        const parsed = parseWindowRef(ref)
        return parsed ? formatRefText(parsed) : ref
      },
      async serialize(ref, signal) {
        const parsed = parseWindowRef(ref)
        if (!parsed) return ref
        try {
          const res = await fetch(WINDOWS_ROUTE, { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) })
          if (res.ok) {
            const body = await res.json() as { windows?: WindowRow[] }
            const live = body.windows?.find(w => w.hwnd === parsed.hwnd && w.pid === parsed.pid)
            if (live) return formatRefText(live)
          }
        } catch { /* fall back to captured metadata */ }
        return formatRefText(parsed)
      },
    },
  }), 'computer-use: @window reference source')
}
