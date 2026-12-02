/**
 * Incremental UI Automation tree diffing: caches the previous element snapshot
 * per window HWND so repeated `ui_elements({ diff: true })` inspections send
 * only added, changed, and removed controls — saving 70-90% tokens on long tasks.
 */
import type { UiElement } from './target.js'

export interface UiElementChange {
  element: UiElement
  changes: string[]
}

export interface UiDiffResult {
  isBaseline: boolean
  titleChanged: boolean
  previousTitle?: string
  added: UiElement[]
  changed: UiElementChange[]
  removed: UiElement[]
  unchangedCount: number
}

interface Snapshot {
  at: number
  title: string
  keyed: Map<string, UiElement>
}

const MAX_WINDOWS = 16
const MAX_AGE_MS = 120_000

function baseKey(el: UiElement): string {
  if (el.automationId && el.automationId.trim() !== '') {
    return `id:${el.role}:${el.automationId.trim()}`
  }
  const bx = Math.round(el.x / 32)
  const by = Math.round(el.y / 32)
  return `rn:${el.role}:${el.name}:${bx}:${by}`
}

function indexElements(elements: readonly UiElement[]): Map<string, UiElement> {
  const counts = new Map<string, number>()
  const out = new Map<string, UiElement>()
  for (const el of elements) {
    const raw = baseKey(el)
    const occ = counts.get(raw) ?? 0
    counts.set(raw, occ + 1)
    out.set(occ === 0 ? raw : `${raw}#${occ}`, el)
  }
  return out
}

function describeChanges(prev: UiElement, next: UiElement): string[] {
  const diffs: string[] = []
  if (prev.name !== next.name) diffs.push(`name: "${prev.name.slice(0, 30)}" -> "${next.name.slice(0, 30)}"`)
  if (prev.value !== next.value) diffs.push(`value: "${String(prev.value ?? '').slice(0, 30)}" -> "${String(next.value ?? '').slice(0, 30)}"`)
  if (prev.checked !== next.checked) diffs.push(`${prev.checked ? 'checked' : 'unchecked'} -> ${next.checked ? 'checked' : 'unchecked'}`)
  if (prev.disabled !== next.disabled) diffs.push(next.disabled ? 'disabled' : 'enabled')
  const moved = Math.abs(prev.x - next.x) > 8 || Math.abs(prev.y - next.y) > 8
    || Math.abs(prev.width - next.width) > 8 || Math.abs(prev.height - next.height) > 8
  if (moved) diffs.push('moved')
  return diffs
}

export class UiDiffTracker {
  private readonly snapshots = new Map<number, Snapshot>()

  /** Record a full snapshot as the latest baseline for `hwnd` without computing a diff. */
  record(hwnd: number, title: string, elements: readonly UiElement[]): void {
    this.store(hwnd, title, indexElements(elements))
  }

  /** Compute the incremental delta against the last snapshot of `hwnd`, updating the stored baseline. */
  diff(hwnd: number, title: string, elements: readonly UiElement[]): UiDiffResult {
    const now = Date.now()
    const nextKeyed = indexElements(elements)
    const prev = this.snapshots.get(hwnd)
    if (!prev || now - prev.at > MAX_AGE_MS) {
      this.store(hwnd, title, nextKeyed, now)
      return {
        isBaseline: true,
        titleChanged: false,
        added: [...elements],
        changed: [],
        removed: [],
        unchangedCount: 0,
      }
    }

    const added: UiElement[] = []
    const changed: UiElementChange[] = []
    const removed: UiElement[] = []
    let unchangedCount = 0

    for (const [key, nextEl] of nextKeyed) {
      const prevEl = prev.keyed.get(key)
      if (!prevEl) {
        added.push(nextEl)
        continue
      }
      const diffs = describeChanges(prevEl, nextEl)
      if (diffs.length > 0) changed.push({ element: nextEl, changes: diffs })
      else unchangedCount++
    }
    for (const [key, prevEl] of prev.keyed) {
      if (!nextKeyed.has(key)) removed.push(prevEl)
    }

    const titleChanged = prev.title !== title
    const previousTitle = titleChanged ? prev.title : undefined
    this.store(hwnd, title, nextKeyed, now)

    return {
      isBaseline: false,
      titleChanged,
      ...(previousTitle !== undefined ? { previousTitle } : {}),
      added,
      changed,
      removed,
      unchangedCount,
    }
  }

  clear(hwnd?: number): void {
    if (hwnd === undefined) this.snapshots.clear()
    else this.snapshots.delete(hwnd)
  }

  private store(hwnd: number, title: string, keyed: Map<string, UiElement>, now = Date.now()): void {
    this.snapshots.delete(hwnd)
    this.snapshots.set(hwnd, { at: now, title, keyed })
    while (this.snapshots.size > MAX_WINDOWS) {
      const oldest = this.snapshots.keys().next().value
      if (oldest !== undefined) this.snapshots.delete(oldest)
      else break
    }
  }
}
