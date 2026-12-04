/**
 * Lightweight Adaptive Backend Selection telemetry.
 *
 * Automatically records per-app, control-type and action-type execution outcomes
 * across backends (uia, post_click, message, wheel_message, scroll_pattern,
 * physical, cdp): success rate, no-effect rate, latency and foreground flashes.
 * Uses that history to skip unreliable/slow backends (e.g. UIA point-click on
 * Qt/Electron controls that ignore InvokePattern) and surfaces per-app summaries
 * in diagnostics.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'

export type ExecutionBackend =
  | 'uia'
  | 'post_click'
  | 'message'
  | 'scroll_pattern'
  | 'wheel_message'
  | 'physical'
  | 'cdp'

export type TrackedAction = 'click' | 'type' | 'scroll' | 'ui_action'

export interface BackendBucket {
  app: string
  controlType: string
  action: TrackedAction
  backend: ExecutionBackend
  attempts: number
  successes: number
  noEffects: number
  fgFlashes: number
  totalLatencyMs: number
  totalFgAwayMs: number
  lastAt: number
}

export interface BackendRecordInput {
  app: string
  controlType?: string | undefined
  action: TrackedAction
  backend: ExecutionBackend
  ok: boolean
  latencyMs: number
  fgAwayMs?: number | undefined
  noEffect?: boolean | undefined
}

export interface BackendBucketSummary {
  app: string
  controlType: string
  action: TrackedAction
  backend: ExecutionBackend
  attempts: number
  successRate: number
  effectiveRate: number
  avgLatencyMs: number
  fgFlashes: number
  avgFgAwayMs: number
}

export interface AppBackendSummary {
  app: string
  recommendedClick: ExecutionBackend | 'auto'
  recommendedBgClick: 'uia' | 'post_click' | 'auto'
  buckets: BackendBucketSummary[]
}

const MAX_BUCKETS = 256
const MIN_SAMPLES = 3
const SAVE_DEBOUNCE_MS = 2000

function normApp(app: string): string {
  return app.trim().toLowerCase() || 'unknown'
}

function normControl(controlType?: string): string {
  const clean = (controlType ?? '').trim()
  return clean ? clean.slice(0, 32) : '*'
}

function bucketKey(app: string, controlType: string, action: TrackedAction, backend: ExecutionBackend): string {
  return `${app}|${controlType}|${action}|${backend}`
}

/** Map helper background mechanism strings to a normalized ExecutionBackend. */
export function mechanismToBackend(mechanism: string | undefined, fallback: ExecutionBackend = 'uia'): ExecutionBackend {
  switch (mechanism) {
    case 'post_click': return 'post_click'
    case 'message': return 'message'
    case 'wheel_message': return 'wheel_message'
    case 'scroll_pattern': return 'scroll_pattern'
    case 'invoke':
    case 'toggle':
    case 'select':
    case 'expand':
    case 'value':
    case 'field':
    case 'uia':
      return 'uia'
    case 'cdp': return 'cdp'
    case 'physical': return 'physical'
    default: return fallback
  }
}

export class BackendStatsStore {
  private readonly buckets = new Map<string, BackendBucket>()
  private lastBucketKey: string | undefined
  private lastBucketAt = 0
  private saveTimer: NodeJS.Timeout | undefined

  constructor(private readonly filePath?: string) {
    if (filePath) this.load()
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as { buckets?: BackendBucket[] }
      if (!Array.isArray(raw?.buckets)) return
      for (const b of raw.buckets.slice(0, MAX_BUCKETS)) {
        if (!b || typeof b.app !== 'string' || typeof b.action !== 'string' || typeof b.backend !== 'string') continue
        const app = normApp(b.app)
        const controlType = normControl(b.controlType)
        const key = bucketKey(app, controlType, b.action, b.backend)
        this.buckets.set(key, {
          app,
          controlType,
          action: b.action,
          backend: b.backend,
          attempts: Math.max(0, Number(b.attempts) || 0),
          successes: Math.max(0, Number(b.successes) || 0),
          noEffects: Math.max(0, Number(b.noEffects) || 0),
          fgFlashes: Math.max(0, Number(b.fgFlashes) || 0),
          totalLatencyMs: Math.max(0, Number(b.totalLatencyMs) || 0),
          totalFgAwayMs: Math.max(0, Number(b.totalFgAwayMs) || 0),
          lastAt: Number(b.lastAt) || 0,
        })
      }
    } catch { /* corrupt/unreadable stats file: start fresh */ }
  }

  private scheduleSave(): void {
    if (!this.filePath) return
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.flush()
    }, SAVE_DEBOUNCE_MS)
    this.saveTimer.unref()
  }

  async flush(): Promise<void> {
    if (!this.filePath) return
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const payload = JSON.stringify({ version: 1, buckets: [...this.buckets.values()] }, null, 2)
      await writeFileAtomic(this.filePath, payload)
    } catch { /* best-effort persistence */ }
  }

  dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
  }

  private evictIfNeeded(): void {
    if (this.buckets.size <= MAX_BUCKETS) return
    const sorted = [...this.buckets.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)
    while (this.buckets.size > MAX_BUCKETS && sorted.length > 0) {
      const oldest = sorted.shift()!
      this.buckets.delete(oldest[0])
    }
  }

  /** Record one backend execution attempt and return its bucket key for optional follow-up feedback. */
  record(input: BackendRecordInput): string {
    const app = normApp(input.app)
    const controlType = normControl(input.controlType)
    const key = bucketKey(app, controlType, input.action, input.backend)
    const now = Date.now()
    const existing = this.buckets.get(key)
    const bucket: BackendBucket = existing ?? {
      app,
      controlType,
      action: input.action,
      backend: input.backend,
      attempts: 0,
      successes: 0,
      noEffects: 0,
      fgFlashes: 0,
      totalLatencyMs: 0,
      totalFgAwayMs: 0,
      lastAt: now,
    }
    bucket.attempts += 1
    if (input.ok) bucket.successes += 1
    if (input.noEffect) bucket.noEffects += 1
    if (typeof input.fgAwayMs === 'number' && input.fgAwayMs >= 0) {
      bucket.fgFlashes += 1
      bucket.totalFgAwayMs += Math.max(0, Math.round(input.fgAwayMs))
    }
    bucket.totalLatencyMs += Math.max(0, Math.round(input.latencyMs))
    bucket.lastAt = now
    this.buckets.set(key, bucket)
    this.evictIfNeeded()
    this.lastBucketKey = key
    this.lastBucketAt = now
    this.scheduleSave()
    return key
  }

  /** Flag the immediately preceding recorded click as having no visible screen effect. */
  markLastNoEffect(maxAgeMs = 10_000): boolean {
    if (!this.lastBucketKey || Date.now() - this.lastBucketAt > maxAgeMs) return false
    const bucket = this.buckets.get(this.lastBucketKey)
    if (!bucket || bucket.action !== 'click') return false
    bucket.noEffects += 1
    this.lastBucketKey = undefined
    this.scheduleSave()
    return true
  }

  /** Aggregate stats for an app + action + backend across control types (or a specific controlType if given). */
  private aggregate(app: string, action: TrackedAction, backend: ExecutionBackend, controlType?: string): {
    attempts: number
    successes: number
    noEffects: number
    fgFlashes: number
    avgLatencyMs: number
    effectiveRate: number
  } {
    const targetApp = normApp(app)
    const targetCtrl = controlType ? normControl(controlType) : undefined
    let attempts = 0, successes = 0, noEffects = 0, fgFlashes = 0, latency = 0
    for (const b of this.buckets.values()) {
      if (b.app !== targetApp || b.action !== action || b.backend !== backend) continue
      if (targetCtrl && b.controlType !== targetCtrl && b.controlType !== '*') continue
      attempts += b.attempts
      successes += b.successes
      noEffects += b.noEffects
      fgFlashes += b.fgFlashes
      latency += b.totalLatencyMs
    }
    const effectiveSuccesses = Math.max(0, successes - noEffects)
    return {
      attempts,
      successes,
      noEffects,
      fgFlashes,
      avgLatencyMs: attempts > 0 ? Math.round(latency / attempts) : 0,
      effectiveRate: attempts > 0 ? effectiveSuccesses / attempts : 1,
    }
  }

  /**
   * Whether foreground coordinate clicks in `app` should bypass UIA point-click
   * and go straight to physical pointer clicks (e.g. Qt/Electron apps where UIA
   * InvokePattern repeatedly fails, has no visual effect, or blocks > 800 ms).
   */
  shouldSkipUiaPointClick(app: string | undefined, controlType?: string): boolean {
    if (!app) return false
    const uia = this.aggregate(app, 'click', 'uia', controlType)
    if (uia.attempts < MIN_SAMPLES) return false
    if (uia.effectiveRate < 0.5) return true
    if (uia.avgLatencyMs > 800 && uia.effectiveRate < 0.85) return true
    return false
  }

  /**
   * Preferred background click mechanism for `app`:
   * returns 'post_click' when UIA background clicks repeatedly fail on an app
   * where posted clicks succeed reliably, otherwise 'uia' or undefined (auto).
   */
  preferredBgClick(app: string | undefined, controlType?: string): 'uia' | 'post_click' | undefined {
    if (!app) return undefined
    const uia = this.aggregate(app, 'click', 'uia', controlType)
    const post = this.aggregate(app, 'click', 'post_click', controlType)
    if (uia.attempts >= MIN_SAMPLES && uia.effectiveRate < 0.5 && post.attempts >= 2 && post.effectiveRate >= 0.75) {
      return 'post_click'
    }
    if (uia.attempts >= MIN_SAMPLES && uia.effectiveRate >= 0.85 && uia.fgFlashes === 0) {
      return 'uia'
    }
    return undefined
  }

  /** Compact per-app summary for diagnostics & bench inspection. */
  summary(): AppBackendSummary[] {
    const byApp = new Map<string, BackendBucketSummary[]>()
    for (const b of this.buckets.values()) {
      const list = byApp.get(b.app) ?? []
      const effectiveSuccesses = Math.max(0, b.successes - b.noEffects)
      list.push({
        app: b.app,
        controlType: b.controlType,
        action: b.action,
        backend: b.backend,
        attempts: b.attempts,
        successRate: b.attempts > 0 ? Number((b.successes / b.attempts).toFixed(2)) : 0,
        effectiveRate: b.attempts > 0 ? Number((effectiveSuccesses / b.attempts).toFixed(2)) : 0,
        avgLatencyMs: b.attempts > 0 ? Math.round(b.totalLatencyMs / b.attempts) : 0,
        fgFlashes: b.fgFlashes,
        avgFgAwayMs: b.fgFlashes > 0 ? Math.round(b.totalFgAwayMs / b.fgFlashes) : 0,
      })
      byApp.set(b.app, list)
    }
    return [...byApp.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([app, buckets]) => {
        const skipUia = this.shouldSkipUiaPointClick(app)
        const bgPref = this.preferredBgClick(app)
        const uiaAgg = this.aggregate(app, 'click', 'uia')
        const cdpAgg = this.aggregate(app, 'click', 'cdp')
        const recommendedClick: ExecutionBackend | 'auto' =
          cdpAgg.attempts >= MIN_SAMPLES && cdpAgg.effectiveRate >= 0.85 ? 'cdp'
          : skipUia ? 'physical'
          : uiaAgg.attempts >= MIN_SAMPLES && uiaAgg.effectiveRate >= 0.85 ? 'uia'
          : 'auto'
        return {
          app,
          recommendedClick,
          recommendedBgClick: bgPref ?? 'auto',
          buckets: buckets.sort((a, b) => b.attempts - a.attempts),
        }
      })
  }
}
