/**
 * This plugin's own accent colour (settings page, composer pill).
 *
 * One choice — black by default, terracotta orange or blue — is kept in the
 * browser under a key only this plugin reads, and painted as two CSS
 * variables on `<body>` that only this plugin's styles use
 * (`var(--dshcu-accent)` / `var(--dshcu-accent-ink)`). Changing it here does
 * not recolour the other copylee plugins, and theirs does not recolour this one.
 */
import * as React from 'react'

export type Accent = 'orange' | 'blue' | 'black'

export const ACCENTS: Record<Accent, { name: string; accent: string; ink: string }> = {
  // Black is the Host's own text colour, so it turns light on a dark theme and the ink turns dark.
  black: { name: '黑色', accent: 'var(--dsw-alias-label-primary, #1F1E1D)', ink: 'var(--dsw-alias-bg-base, #FFFFFF)' },
  orange: { name: '陶土橙', accent: '#D97757', ink: '#FFFFFF' },
  blue: { name: '蓝色', accent: '#3D63E6', ink: '#FFFFFF' },
}
export const ACCENT_IDS = Object.keys(ACCENTS) as Accent[]
export const DEFAULT_ACCENT: Accent = 'black'

/** Use these in styles; the fallbacks cover the moment before the first paint. */
export const ACCENT = `var(--dshcu-accent, ${ACCENTS[DEFAULT_ACCENT].accent})`
export const ACCENT_INK = `var(--dshcu-accent-ink, ${ACCENTS[DEFAULT_ACCENT].ink})`

export const ACCENT_KEY = 'copylee.dsh.computer-use.accent'
const KEY = ACCENT_KEY
const EVENT = 'dsh-computer-use-accent'

export function isAccent(value: unknown): value is Accent {
  return typeof value === 'string' && Object.hasOwn(ACCENTS, value)
}

/** The choice made in this browser, or null while none has been made. */
export function storedAccent(): Accent | null {
  try {
    const stored = localStorage.getItem(KEY)
    return isAccent(stored) ? stored : null
  } catch {
    return null
  }
}

export function readAccent(): Accent {
  return storedAccent() ?? DEFAULT_ACCENT
}

function paint(): void {
  const colors = ACCENTS[readAccent()]
  document.body?.style.setProperty('--dshcu-accent', colors.accent)
  document.body?.style.setProperty('--dshcu-accent-ink', colors.ink)
}

/** Choose this plugin's accent. */
export function writeAccent(accent: Accent): void {
  try { localStorage.setItem(KEY, accent) } catch { /* private mode: the choice lasts for this page only */ }
  paint()
  window.dispatchEvent(new Event(EVENT))
}

/** Paint the current accent and keep it current. Returns the undo for plugin disposal. */
export function installAccent(): () => void {
  if (typeof document === 'undefined') return () => {}
  paint()
  if (document.body === null) document.addEventListener('DOMContentLoaded', paint, { once: true })
  const onStorage = (event: StorageEvent): void => { if (event.key === null || event.key === KEY) paint() }
  window.addEventListener(EVENT, paint)
  window.addEventListener('storage', onStorage)
  return () => {
    document.body?.style.removeProperty('--dshcu-accent')
    document.body?.style.removeProperty('--dshcu-accent-ink')
    window.removeEventListener(EVENT, paint)
    window.removeEventListener('storage', onStorage)
  }
}

export function useAccent(): [Accent, (accent: Accent) => void] {
  const [accent, setAccent] = React.useState(readAccent)
  React.useEffect(() => {
    const sync = () => setAccent(readAccent())
    window.addEventListener(EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return [accent, writeAccent]
}

/** A row of round swatches: one of them is always chosen. */
export function AccentPicker({ label = '强调色', hint = '', names }: {
  label?: string
  hint?: string
  /** Colour names in the page's language; the built-in ones are Chinese. */
  names?: Partial<Record<Accent, string>>
}): React.ReactElement {
  const [accent, choose] = useAccent()
  const h = React.createElement
  const name = (id: Accent) => names?.[id] ?? ACCENTS[id].name
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, flexWrap: 'wrap' } },
    h('span', { style: { fontWeight: 500 } }, label),
    h('span', { role: 'radiogroup', 'aria-label': label, style: { display: 'inline-flex', gap: 8 } },
      ...ACCENT_IDS.map(id => h('button', {
        key: id, type: 'button', role: 'radio', 'aria-checked': accent === id, 'aria-label': name(id), title: name(id),
        onClick: () => choose(id),
        style: {
          width: 18, height: 18, padding: 0, borderRadius: '50%', cursor: 'pointer', background: ACCENTS[id].accent,
          border: '2px solid var(--dsw-alias-bg-base, #fff)',
          boxShadow: accent === id ? '0 0 0 2px var(--dsw-alias-label-primary, #1F1E1D)' : '0 0 0 1px var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
        },
      }))),
    h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #888)' } }, hint ? `${name(accent)} · ${hint}` : name(accent)),
  )
}
