/**
 * Plugin settings shared by the host and the settings page: defaults and the
 * tolerant reader for the Loader entry config. No schemastery here so the
 * browser bundle stays small.
 */
import type { Settings } from './computer.js'
import type { PetCardSize } from './overlay.js'
import { httpOrigin } from './browser-host.js'

/** The Loader entry id (settings namespace); see cordis.patch.yml. */
export const ENTRY_ID = 'copylee-computer-use'

/**
 * The progress card's style. `petStyle` replaced `petSize` when the top bar became the default:
 * the old default ("standard") moves to the bar once; a compact or detailed card someone chose stays.
 * A standard card chosen since then is stored as petStyle "card".
 */
export function petStyleOf(style: unknown, legacy: unknown): PetCardSize {
  if (style === 'card') return 'standard'
  if (style === 'bar' || style === 'compact' || style === 'detailed') return style
  if (legacy === 'compact' || legacy === 'detailed') return legacy
  return 'bar'
}

export const DEFAULTS: Settings = {
  accessMode: 'per-app',
  sessionMode: 'off',
  defaultSessionEnabled: false,
  overlay: true,
  overlayLabel: 'DeepSeek Harness',
  hostWindow: 'pet',
  petSize: 'bar',
  cardOpacity: 80,
  autoScreenshot: true,
  autoScreenshotDetail: 'standard',
  settleMs: 400,
  maxLongEdge: 1366,
  maxPixels: 1_150_000,
  jpegQuality: 70,
  keepScreenshots: 2,
  blockedApps: [],
  pauseOnUserInput: true,
  reportUserActions: true,
  userIdleMs: 1500,
  typingMode: 'stream',
  quickSteps: false,
  nativeHelper: true,
  elementFirstClick: true,
  restorePointer: false,
  protectPasswords: true,
  windowChangeGuard: true,
  handOff: true,
  workMode: 'efficient',
  browserLane: 'auto',
  agentBrowser: 'auto',
  cdpEnabled: false,
  cdpPort: 0,
}

/** Unwrap `.volatile()` refs (`{ get() }`) and fall back to defaults for bad values. */
export function resolveConfig(raw: unknown): Settings {
  const out: Record<string, unknown> = {}
  if (raw !== null && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      out[key] = value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
        ? (value as { get: () => unknown }).get()
        : value
    }
  }
  const num = (key: 'settleMs' | 'maxLongEdge' | 'maxPixels' | 'jpegQuality' | 'keepScreenshots' | 'userIdleMs' | 'cardOpacity' | 'cdpPort', min: number, max: number): number => {
    const value = out[key]
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : DEFAULTS[key]
  }
  const bool = (key: 'defaultSessionEnabled' | 'overlay' | 'autoScreenshot' | 'pauseOnUserInput' | 'reportUserActions' | 'quickSteps' | 'nativeHelper' | 'elementFirstClick' | 'restorePointer' | 'protectPasswords' | 'windowChangeGuard' | 'handOff' | 'cdpEnabled'): boolean => typeof out[key] === 'boolean' ? out[key] : DEFAULTS[key]
  const cdpPort = num('cdpPort', 0, 65535)
  const cdpEnabled = typeof out.cdpEnabled === 'boolean' ? out.cdpEnabled : cdpPort > 0
  const sessionMode: Settings['sessionMode'] = out.sessionMode === 'off' || out.sessionMode === 'on' || out.sessionMode === 'always'
    ? out.sessionMode
    : out.defaultSessionEnabled === true ? 'on' : DEFAULTS.sessionMode
  return {
    harnessUrl: typeof out.harnessUrl === 'string' ? httpOrigin(out.harnessUrl.trim()) : undefined,
    accessMode: out.accessMode === 'allow-all' || out.accessMode === 'per-app' ? out.accessMode : DEFAULTS.accessMode,
    sessionMode,
    defaultSessionEnabled: sessionMode !== 'off',
    overlay: bool('overlay'),
    overlayLabel: typeof out.overlayLabel === 'string' && out.overlayLabel.trim() !== '' ? out.overlayLabel.trim().slice(0, 40) : DEFAULTS.overlayLabel,
    hostWindow: out.hostWindow === 'pet' || out.hostWindow === 'card' || out.hostWindow === 'minimize' || out.hostWindow === 'keep'
      ? out.hostWindow
      : out.minimizeHostWindow === true ? 'minimize' : DEFAULTS.hostWindow,
    petSize: petStyleOf(out.petStyle, out.petSize),
    cardOpacity: num('cardOpacity', 30, 100),
    autoScreenshot: bool('autoScreenshot'),
    autoScreenshotDetail: out.autoScreenshotDetail === 'compact' || out.autoScreenshotDetail === 'standard' ? out.autoScreenshotDetail : DEFAULTS.autoScreenshotDetail,
    settleMs: num('settleMs', 0, 5000),
    maxLongEdge: num('maxLongEdge', 640, 3840),
    maxPixels: num('maxPixels', 300_000, 8_000_000),
    jpegQuality: num('jpegQuality', 30, 100),
    keepScreenshots: num('keepScreenshots', 0, 20),
    pauseOnUserInput: bool('pauseOnUserInput'),
    reportUserActions: bool('reportUserActions'),
    userIdleMs: num('userIdleMs', 300, 10_000),
    quickSteps: bool('quickSteps'),
    nativeHelper: bool('nativeHelper'),
    elementFirstClick: bool('elementFirstClick'),
    restorePointer: bool('restorePointer'),
    protectPasswords: bool('protectPasswords'),
    windowChangeGuard: bool('windowChangeGuard'),
    handOff: bool('handOff'),
    browserLane: out.browserLane === 'auto' || out.browserLane === 'agent' || out.browserLane === 'extension' || out.browserLane === 'off' ? out.browserLane : DEFAULTS.browserLane,
    agentBrowser: out.agentBrowser === 'auto' || out.agentBrowser === 'chrome' || out.agentBrowser === 'edge' ? out.agentBrowser : DEFAULTS.agentBrowser,
    workMode: out.workMode === 'collab' || out.workMode === 'efficient' || out.workMode === 'quiet' || out.workMode === 'background' ? out.workMode : DEFAULTS.workMode,
    cdpEnabled,
    cdpPort,
    typingMode: out.typingMode === 'stream' || out.typingMode === 'type' || out.typingMode === 'paste' ? out.typingMode : DEFAULTS.typingMode,
    blockedApps: Array.isArray(out.blockedApps) ? out.blockedApps.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [],
  }
}
