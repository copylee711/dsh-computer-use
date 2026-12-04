/**
 * Sanitized diagnostic report for troubleshooting and bug reports.
 * Records only tool names, action kinds, durations and short error messages —
 * never typed text, clipboard contents, window text, or screenshot images.
 */
import { arch, platform, release } from 'node:os'
import type { AppBackendSummary } from './backend-stats.js'
import { compactLimits, describeScreenshotSize, type Display } from './coords.js'
import type { Settings } from './computer.js'

export interface DiagnosticCall {
  at: string
  tool: string
  action?: string
  durationMs: number
  ok: boolean
  error?: string
}

export interface DiagnosticSnapshot {
  generatedAt: string
  pluginVersion: string
  nodeVersion: string
  os: string
  helper: {
    status: 'ready' | 'error'
    nativeAvailable: boolean
    error?: string
  }
  displays: Array<{
    index: number
    primary: boolean
    width: number
    height: number
    dpi: number
    shot: ReturnType<typeof describeScreenshotSize>
    compactShot: ReturnType<typeof describeScreenshotSize>
  }>
  settings: {
    accessMode: Settings['accessMode']
    sessionMode: Settings['sessionMode']
    defaultSessionEnabled: boolean
    overlay: boolean
    hostWindow: Settings['hostWindow']
    petSize: Settings['petSize']
    cardOpacity: number
    typingMode: Settings['typingMode']
    quickSteps: boolean
    autoScreenshot: boolean
    autoScreenshotDetail: Settings['autoScreenshotDetail']
    settleMs: number
    maxLongEdge: number
    maxPixels: number
    jpegQuality: number
    pauseOnUserInput: boolean
    reportUserActions: boolean
    userIdleMs: number
    nativeHelper: boolean
    uiaPointClick: boolean
    restorePointer: boolean
    protectPasswords: boolean
    windowChangeGuard: boolean
    cdpEnabled: boolean
    cdpPort: number
    blockedAppsCount: number
    hasCustomHarnessUrl: boolean
  }
  recentCalls: readonly DiagnosticCall[]
  phaseTiming?: { samples: number; avgSettleMs: number; avgShotMs: number }
  backendStats?: readonly AppBackendSummary[]
}

const MAX_CALLS = 30

export class DiagnosticsLog {
  private readonly calls: DiagnosticCall[] = []

  record(entry: Omit<DiagnosticCall, 'at'> & { at?: string }): void {
    const item: DiagnosticCall = {
      at: entry.at ?? new Date().toISOString(),
      tool: entry.tool,
      ...(entry.action ? { action: entry.action } : {}),
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      ok: entry.ok,
      ...(entry.error ? { error: sanitizeError(entry.error) } : {}),
    }
    this.calls.push(item)
    if (this.calls.length > MAX_CALLS) this.calls.shift()
  }

  recent(): readonly DiagnosticCall[] {
    return [...this.calls]
  }
}

/** Extract a safe short action summary from tool arguments without leaking typed/clipboard text. */
export function summarizeToolAction(tool: string, rawArgs: unknown): string | undefined {
  if (!rawArgs || typeof rawArgs !== 'object') return undefined
  const args = rawArgs as Record<string, unknown>
  if (tool === 'computer') {
    const act = typeof args.action === 'string' ? args.action : undefined
    if (!act) return undefined
    const detail = typeof args.detail === 'string' ? ` detail=${args.detail}` : ''
    const force = args.force === true ? ' force=true' : ''
    const len = act === 'type' && typeof args.text === 'string' ? ` len=${args.text.length}` : ''
    return `${act}${len}${detail}${force}`
  }
  if (tool === 'computer_batch') {
    const finish = typeof args.finish === 'string' ? ` finish=${args.finish}` : ''
    if (typeof args.macro === 'string' && args.macro.trim() !== '') return `macro${finish}`
    if (Array.isArray(args.actions)) return `batch(${args.actions.length})${finish}`
  }
  if (tool === 'windows' || tool === 'clipboard' || tool === 'app_skill') {
    return typeof args.action === 'string' ? args.action : undefined
  }
  if (tool === 'ui_elements') {
    return args.marks === true ? 'marks' : args.cdp === true ? 'cdp' : args.ocr === true ? 'ocr' : args.text === true ? 'text' : 'elements'
  }
  if (tool === 'open_application') {
    return typeof args.name === 'string' && /^https?:\/\//i.test(args.name.trim()) ? 'url' : 'app'
  }
  return undefined
}

function sanitizeError(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
}

export function buildDiagnosticSnapshot(options: {
  pluginVersion: string
  settings: Settings
  displays: readonly Display[]
  helperStatus: 'ready' | 'error'
  helperError?: string
  nativeAvailable: boolean
  recentCalls: readonly DiagnosticCall[]
  phaseTiming?: { samples: number; avgSettleMs: number; avgShotMs: number }
  backendStats?: readonly AppBackendSummary[]
}): DiagnosticSnapshot {
  const s = options.settings
  const compact = compactLimits({ maxLongEdge: s.maxLongEdge, maxPixels: s.maxPixels, jpegQuality: s.jpegQuality })
  return {
    generatedAt: new Date().toISOString(),
    pluginVersion: options.pluginVersion,
    nodeVersion: process.version,
    os: `${platform()} ${release()} (${arch()})`,
    helper: {
      status: options.helperStatus,
      nativeAvailable: options.nativeAvailable,
      ...(options.helperError ? { error: sanitizeError(options.helperError) } : {}),
    },
    displays: options.displays.map((d, index) => ({
      index,
      primary: d.primary,
      width: d.width,
      height: d.height,
      dpi: d.dpi,
      shot: describeScreenshotSize(d, { maxLongEdge: s.maxLongEdge, maxPixels: s.maxPixels }),
      compactShot: describeScreenshotSize(d, compact),
    })),
    settings: {
      accessMode: s.accessMode,
      sessionMode: s.sessionMode,
      defaultSessionEnabled: s.defaultSessionEnabled,
      overlay: s.overlay,
      hostWindow: s.hostWindow,
      petSize: s.petSize,
      cardOpacity: s.cardOpacity,
      typingMode: s.typingMode,
      quickSteps: s.quickSteps,
      autoScreenshot: s.autoScreenshot,
      autoScreenshotDetail: s.autoScreenshotDetail,
      settleMs: s.settleMs,
      maxLongEdge: s.maxLongEdge,
      maxPixels: s.maxPixels,
      jpegQuality: s.jpegQuality,
      pauseOnUserInput: s.pauseOnUserInput,
      reportUserActions: s.reportUserActions,
      userIdleMs: s.userIdleMs,
      nativeHelper: s.nativeHelper,
      uiaPointClick: s.uiaPointClick,
      restorePointer: s.restorePointer,
      protectPasswords: s.protectPasswords,
      windowChangeGuard: s.windowChangeGuard,
      cdpEnabled: s.cdpEnabled,
      cdpPort: s.cdpPort,
      blockedAppsCount: s.blockedApps.length,
      hasCustomHarnessUrl: Boolean(s.harnessUrl),
    },
    recentCalls: options.recentCalls,
    ...(options.phaseTiming ? { phaseTiming: options.phaseTiming } : {}),
    ...(options.backendStats && options.backendStats.length > 0 ? { backendStats: options.backendStats } : {}),
  }
}

export function formatDiagnosticText(snap: DiagnosticSnapshot): string {
  const lines: string[] = [
    '=== @copylee/dsh-computer-use Diagnostic Report (sanitized) ===',
    `Generated: ${snap.generatedAt}`,
    `Plugin: ${snap.pluginVersion} | Node: ${snap.nodeVersion} | OS: ${snap.os}`,
    `Helper: ${snap.helper.status} | Native koffi available: ${snap.helper.nativeAvailable}${snap.helper.error ? ` | Error: ${snap.helper.error}` : ''}`,
    ...(snap.phaseTiming && snap.phaseTiming.samples > 0
      ? [`Phase timing (${snap.phaseTiming.samples} samples): avg settle=${snap.phaseTiming.avgSettleMs}ms | avg screenshot=${snap.phaseTiming.avgShotMs}ms`]
      : []),
    '',
    '--- Displays ---',
    ...(snap.displays.length === 0
      ? ['(none)']
      : snap.displays.map(d => `#${d.index}${d.primary ? ' (primary)' : ''}: ${d.width}x${d.height} @ ${Math.round(d.dpi / 96 * 100)}% DPI | shot=${d.shot.width}x${d.shot.height} (${d.shot.megapixels}MP, ${d.shot.limitedBy}) | compact=${d.compactShot.width}x${d.compactShot.height}`)),
    '',
    '--- Settings ---',
    JSON.stringify(snap.settings, null, 2),
    '',
    `--- Recent Tool Calls (${snap.recentCalls.length}) ---`,
    ...(snap.recentCalls.length === 0
      ? ['(none)']
      : snap.recentCalls.map(c => `${c.at} | ${c.tool}${c.action ? `:${c.action}` : ''} | ${c.ok ? 'OK' : 'ERR'} | ${c.durationMs}ms${c.error ? ` | ${c.error}` : ''}`)),
    ...(snap.backendStats && snap.backendStats.length > 0
      ? [
          '',
          `--- Adaptive Backend Stats (${snap.backendStats.length} apps) ---`,
          ...snap.backendStats.flatMap(a => [
            `${a.app}: click=${a.recommendedClick} | bg=${a.recommendedBgClick}`,
            ...a.buckets.slice(0, 6).map(b => `  ${b.action}/${b.backend} (${b.controlType}): n=${b.attempts} eff=${Math.round(b.effectiveRate * 100)}% avg=${b.avgLatencyMs}ms${b.fgFlashes > 0 ? ` flash=${b.fgFlashes} (${b.avgFgAwayMs}ms)` : ''}`),
          ]),
        ]
      : []),
    '',
  ]
  return lines.join('\n')
}
