/**
 * The computer-use engine behind the tools: one coordinate space (the latest
 * screenshot of the current display), access checks against the window that
 * will receive the input, overlay status, and post-action screenshots.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { AccessControl, appMatches, isHostWindow, isTransientShell, type AccessMode, type WindowLike } from './access.js'
import { BackendStatsStore, mechanismToBackend } from './backend-stats.js'
import { isBrowser, isHarnessAddress, readBrowserTab, safeSharedBrowserKeys, type BrowserTab } from './browser-host.js'
import { compactLimits, contains, regionToPhysical, screenshotSize, toPhysical, toScreenshot, type Display, type Point, type ScreenshotBudget, type ScreenshotDetail, type Size } from './coords.js'
import type { HelperLike } from './helper-client.js'
import type { ElevatedHelperLike } from './elevated-helper.js'
import { parseKeys, parseModifiers } from './keys.js'
import { DesktopLease } from './lease.js'
import { matchTarget, normalizeName, parseTarget, type UiElement } from './target.js'
import { splitBlocks, typingPieces } from './text.js'
import { UiDiffTracker } from './ui-diff.js'
import { insideZone, noGoRects, ocrTextIn, strokeBounds, type NoGoZone, type SketchCircle } from './collab.js'
import { CONTROL_STOPPED_MESSAGE, type CancellableAgent, type HostWindowMode, type OverlayController, type PetCardSize, type UserActionEvent, type WaitHandle } from './overlay.js'

export type AutoScreenshotDetail = 'standard' | 'compact'
export type SessionMode = 'off' | 'on' | 'always'

export interface Settings {
  /** Web GUI origin, inferred from the local web server unless configured. */
  harnessUrl?: string | undefined
  accessMode: AccessMode
  /** Per-session activation mode: off (per-session pill, default off), on (default on with pill), always (always on, hide composer pill). */
  sessionMode: SessionMode
  /** Derived convenience flag (`sessionMode !== 'off'`); kept for backwards compatibility. */
  defaultSessionEnabled: boolean
  blockedApps: string[]
  overlay: boolean
  overlayLabel: string
  hostWindow: HostWindowMode
  /** Size tier for the mini progress card: compact, standard, or detailed. */
  petSize: PetCardSize
  /** Card opacity in percent while controlling (it turns opaque when the pointer rests on it). */
  cardOpacity: number
  maxLongEdge: number
  maxPixels: number
  jpegQuality: number
  /** Screenshots kept as images in a conversation; older ones become text placeholders and their files are cleaned up. 0 keeps all. */
  keepScreenshots: number
  autoScreenshot: boolean
  /** Detail tier for automatic post-action screenshots: standard or compact (smaller/cheaper). */
  autoScreenshotDetail: AutoScreenshotDetail
  settleMs: number
  /** Pause while the user types or clicks physically. */
  pauseOnUserInput: boolean
  /** Feed sanitized summaries of user physical clicks/scrolls/typing back to the model when the user intervenes. */
  reportUserActions: boolean
  /** How long the keyboard must be quiet before resuming. */
  userIdleMs: number
  /** How text is entered: stream = paste block by block, type = key by key, paste = at once. */
  typingMode: TypingMode
  /** Run the model at its lowest reasoning effort for the requests in the middle of operating the computer. */
  quickSteps: boolean
  /** Run screenshots, display / window queries and idle input in-process through DSH's koffi instead of the C# helper. */
  nativeHelper: boolean
  /** Try background UIA semantic click at coordinate before falling back to a physical pointer click. */
  uiaPointClick: boolean
  /** Restore the user's physical mouse position right after a physical click. */
  restorePointer: boolean
  /** Refuse automated typing into password fields (UIA IsPassword / Win32 ES_PASSWORD) and mask values. */
  protectPasswords: boolean
  /** Guard coordinate clicks/drags when the foreground window moved/resized or is occluded since the last screenshot. */
  windowChangeGuard: boolean
  /** The agent may pause and wait for the user to act on screen (show_user wait, pick). Off for remote control. */
  handOff: boolean
  /**
   * How much the agent may use the user's foreground: collab (visible, hands steps over),
   * efficient (fastest route), quiet (background first, borrow briefly), background (never).
   */
  workMode: WorkMode
  /** Background web tabs: auto (extension if connected, else the agent browser), agent, extension, off. */
  browserLane: 'auto' | 'agent' | 'extension' | 'off'
  /** Which browser the agent browser runs. */
  agentBrowser: 'auto' | 'chrome' | 'edge'
  /** Explicitly enable the optional local Chromium CDP browser fast-lane (off by default unless enabled or cdpPort > 0). */
  cdpEnabled: boolean
  /** Optional local Chromium remote debugging port for CDP fast-lane (0 = default port 9222 when cdpEnabled is true). */
  cdpPort: number
}

export type TypingMode = 'stream' | 'type' | 'paste'
export type WorkMode = 'collab' | 'efficient' | 'quiet' | 'background'

/** Visible typing pace (ms per character). */
const CHAR_DELAY_MS = 12
/** Text longer than this is pasted (stream / paste modes). */
const PASTE_OVER = 200

export interface WindowInfo extends WindowLike {
  hwnd: number
  pid: number
  className: string
  path: string
  x: number
  y: number
  width: number
  height: number
  minimized: boolean
  maximized: boolean
  foreground?: boolean
  /** On the background desktop (programs the agent started in background mode): never on the user's screen. */
  hidden?: boolean
  /** Running with administrator privileges while this plugin is non-elevated (Windows UIPI blocks input/window control). */
  elevated?: boolean
}

export interface Shot {
  data: Uint8Array
  width: number
  height: number
}

/** What a tool call knows about its caller. */
export interface CallContext {
  session: string
  agent: CancellableAgent | undefined
  signal: AbortSignal
  /** Whether the conversation model can look at images. */
  vision: boolean
  /** The session never prompts for approval (full access / auto review): access requests are granted as they come. */
  autoApprove?: boolean
}

export const ACTIONS = [
  'screenshot', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click',
  'mouse_move', 'left_click_drag', 'left_mouse_down', 'left_mouse_up', 'scroll',
  'type', 'key', 'hold_key', 'wait', 'zoom', 'cursor_position', 'ui_action',
] as const
export type Action = typeof ACTIONS[number]
export type UiSemanticOperation = 'invoke' | 'focus' | 'set_checked' | 'expand' | 'collapse' | 'select' | 'set_value'
export type ActionFeedback = 'auto' | 'state' | 'diff' | 'screenshot' | 'none'

/** Controls whose labels indicate non-idempotent/destructive actions: never auto-retry via physical click after UIA invoke. */
const NON_IDEMPOTENT_CONTROL = /\b(submit|delete|remove|pay|checkout|purchase|send|confirm|transfer|order)\b|提交|删除|移除|支付|付款|下单|转账|确认删除|清空|发送/i

export interface ActionInput {
  action: Action
  coordinate?: number[]
  start_coordinate?: number[]
  text?: string
  modifiers?: string
  scroll_direction?: 'up' | 'down' | 'left' | 'right'
  scroll_amount?: number
  duration?: number
  region?: number[]
  /** A control named by what it says, instead of a coordinate. */
  target?: string
  /** With a coordinate click: the visible text or name of what the model means to hit; a wrong point is moved onto it. */
  label?: string
  /** ui_action: deterministic UIA Control Pattern operation on `target`. */
  operation?: UiSemanticOperation
  /** ui_action (set_checked): desired idempotent checked state (true/false). */
  checked?: boolean
  /** ui_action (set_value): value to set directly via ValuePattern. */
  value?: string
  /** wait: what to wait for ("window:记事本", "target:保存"). */
  until?: string
  /** wait: wait for it to disappear instead. */
  gone?: boolean
  /** screenshot / zoom: capture even when pixels match the previous image. */
  force?: boolean
  /** Screenshot detail: 'high' uses full configured limits; 'low' uses a compact budget for quick checks. */
  detail?: ScreenshotDetail
  /** type: select all (Ctrl+A) before entering replacement text. */
  replace?: boolean
  /** Post-action feedback mode: 'auto' skips screenshots for verified deterministic ui_action, 'state'/'none' skips screenshot, 'diff' returns UIA delta, 'screenshot' forces visual capture. */
  feedback?: ActionFeedback
}

/** Actions that change something on screen and deserve a fresh screenshot. */
const MUTATING = new Set<Action>([
  'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag',
  'left_mouse_down', 'left_mouse_up', 'scroll', 'type', 'key', 'hold_key', 'mouse_move', 'ui_action',
])

export interface ActionOutcome {
  text: string
  /** A screenshot or zoom image to return to the model, or 'unchanged' when deduplicated. */
  image?: Shot | 'unchanged'
  /** The action was not performed because the user took over the keyboard. */
  skipped?: boolean
  /** True when a deterministic UIA Control Pattern read back and verified the desired post-state. */
  verified?: boolean
  /** For input actions: 'observed' = read back from the control, 'unconfirmed' = read back and it does not match, 'sent' = input sent, nothing to read back. */
  verification?: Verification
}

export type Verification = 'observed' | 'unconfirmed' | 'sent'

/** Whitespace-insensitive tail of typed text, as it should appear in the field afterwards. */
export function typedTextLanded(typed: string, fieldValue: string): boolean {
  const norm = (v: string) => v.replace(/\s+/g, '')
  const want = norm(typed)
  if (want === '') return true
  const tail = want.length > 24 ? want.slice(-24) : want
  return norm(fieldValue).includes(tail)
}

export interface ClickResult {
  x?: number
  y?: number
  button?: string
  count?: number
  repeat?: number
}

export interface OcrBox {
  text: string
  x: number
  y: number
  width: number
  height: number
}

export interface OcrLine extends OcrBox {
  words: OcrBox[]
}

/** Exact label bounds, including labels Windows OCR split into several words. */
export function ocrLabelBoxes(lines: OcrLine[], label: string): Array<OcrBox & { lineText: string }> {
  const compact = (text: string) => text.replace(/\s+/g, '').toLowerCase()
  const stripEdgeMarks = (text: string) => text.replace(/^[\s:：,，.。;；!?！？↑↓▲▼▾▴()（）[\]【】]+|[\s:：,，.。;；!?！？↑↓▲▼▾▴()（）[\]【】]+$/g, '')
  const wanted = compact(label)
  const boxes: Array<OcrBox & { lineText: string }> = []
  if (!wanted) return boxes
  for (const line of lines) {
    if (compact(line.text) === wanted || stripEdgeMarks(compact(line.text)) === wanted) {
      boxes.push({ ...line, text: label, lineText: line.text })
      continue
    }
    const words = line.words ?? []
    for (let start = 0; start < words.length; start++) {
      let joined = ''
      let matched = false
      for (let end = start; end < words.length; end++) {
        joined += compact(words[end]!.text)
        if (!wanted.startsWith(joined)) break
        if (joined !== wanted) continue
        const span = words.slice(start, end + 1)
        const x = Math.min(...span.map(w => w.x))
        const y = Math.min(...span.map(w => w.y))
        boxes.push({ text: label, lineText: line.text, x, y,
          width: Math.max(...span.map(w => w.x + w.width)) - x,
          height: Math.max(...span.map(w => w.y + w.height)) - y })
        matched = true
        break
      }
      if (!matched) {
        const w = words[start]!
        if (stripEdgeMarks(compact(w.text)) === wanted) {
          boxes.push({ text: label, lineText: line.text, x: w.x, y: w.y, width: w.width, height: w.height })
        }
      }
    }
  }
  return boxes
}

export interface OcrResult extends Partial<WindowInfo> {
  language: string
  text: string
  x: number
  y: number
  width: number
  height: number
  lines: OcrLine[]
}

/** Actions that wait for the user to stop typing before they run. */
const INPUT = new Set<Action>([...MUTATING].filter(action => action !== 'mouse_move'))

/** Actions whose input goes to the foreground window. */
const KEYBOARD = new Set<Action>(['type', 'key', 'hold_key'])
/** Actions that only look: they don't end a run of waits (the pill keeps counting). */
const LOOK_ONLY = new Set<Action>(['wait', 'screenshot', 'zoom', 'cursor_position'])

/** Below this fraction of changed sample pixels, the screen counts as unchanged. */
const UNCHANGED_DIFF = 0.0005

/** Text returned instead of an identical screenshot. */
export const UNCHANGED_TEXT = 'Compared with the previous screenshot, the action had no visible effect. If a click missed, locate the intended control by name or marks. For visible text use ui_elements({ocr:true, query:"label"}) to get its exact position and surrounding text before retrying.'

/** How long a named control may take to appear before the action gives up. */
const TARGET_WAIT_MS = 3000
/** A click (glide, press, feedback) takes well under a second; longer means something is stuck. */
const CLICK_TIMEOUT_MS = 8000
/** Pause between looks while waiting for a control or a window. */
const POLL_MS = 200
/** wait until: give up early once the screen and window text have been still this long. */
export const WAIT_STILL_MS = 6000
export const WAIT_STILL_WINDOW_MS = 15000

/** Longest adaptive wait for the screen to settle after an action. */
export const MAX_SETTLE_MS = 2500

/** Same-spot click warning window (2 minutes) and radius (±24 physical pixels). */
const REPEAT_WINDOW_MS = 2 * 60_000
const REPEAT_RADIUS_PX = 24

/** Near-miss snapping: how far (screenshot pixels) a click may land off a small control and still go to it. */
const SNAP_MODEL_PX = 8
/** Only controls up to this many snap radii across (about 64 screenshot pixels) are small enough to snap to. */
const SNAP_MAX_SIZE = 8
/** What a near-miss may land on: bare page or window background, never text or a field. */
const SNAP_FROM = new Set(['Pane', 'Group', 'Document', 'Custom'])

function displayKey(display: Display): string {
  return `${display.x},${display.y},${display.width},${display.height}`
}

export class Computer {
  private displays: Display[] = []
  private displayIndex = -1
  private heldButton = false
  /** Dimensions of the latest full-display screenshot shown to the model (keeps coordinate conversion exact across detail modes). */
  private lastShot: { displayKey: string; size: Size } | undefined
  /** Recent click locations (repeat counter + scoped auto physical-click fallback if a UIA invoke had no effect). */
  private readonly clickHistory: Array<{ x: number; y: number; at: number; via?: 'uia' | 'physical'; session?: string; hwnd?: number; name?: string }> = []
  /** Per-session turn counter so helper-side click repeat history resets cleanly across sessions and turns. */
  private readonly turnEpochs = new Map<string, number>()
  /** Rolling per-phase timing samples (settle + screenshot) for diagnostics & performance profiling. */
  private readonly phaseSamples: Array<{ settleMs: number; shotMs: number }> = []
  /** The agent that last wrote the clipboard; when it goes idle the user's clipboard comes back. */
  clipboardAgent: CancellableAgent | undefined
  /** Single-machine desktop control lease preventing concurrent sessions from colliding. */
  readonly lease: DesktopLease
  /** Per-window UI Automation tree snapshot tracker for incremental `diff: true` queries. */
  readonly uiDiff = new UiDiffTracker()

  constructor(
    readonly helper: HelperLike,
    readonly access: AccessControl,
    readonly overlay: OverlayController,
    readonly settings: () => Settings,
    lease: DesktopLease = new DesktopLease(),
    readonly elevated?: ElevatedHelperLike,
    readonly backendStats: BackendStatsStore = new BackendStatsStore(),
  ) {
    this.lease = lease
    overlay.onStart = () => this.noteStart()
  }

  /** Helper to use for a window: automatically elevates via UAC on demand when the target is an admin (UIPI) window. */
  async helperFor(call: CallContext, win: WindowInfo | undefined, verb: string, requireForElevated = true): Promise<HelperLike> {
    if (!win?.elevated) return this.helper
    if (!this.elevated) {
      if (requireForElevated) this.assertNotElevated(win, verb)
      return this.helper
    }
    await this.overlay.status(`请求管理员权限以操控 ${win.exe || '窗口'}…`).catch(() => {})
    return this.elevated.ensure(call.session, `${win.exe || 'this window'} ("${win.title.slice(0, 60)}")`, verb)
  }

  // ------------------------------------------------------------ displays

  async refreshDisplays(): Promise<Display[]> {
    const rows = await this.helper.call<Display[]>('displays')
    if (rows.length === 0) throw new Error('No display found.')
    this.displays = rows
    if (this.displayIndex < 0 || this.displayIndex >= rows.length) {
      this.displayIndex = Math.max(0, rows.findIndex(row => row.primary))
    }
    return rows
  }

  async display(): Promise<Display> {
    if (this.displays.length === 0) await this.refreshDisplays()
    return this.displays[this.displayIndex] ?? this.displays[0]!
  }

  async selectDisplay(index: number): Promise<Display> {
    const rows = await this.refreshDisplays()
    if (!Number.isInteger(index) || index < 0 || index >= rows.length) throw new Error(`Display ${index} does not exist; there are ${rows.length} (0-${rows.length - 1}).`)
    this.displayIndex = index
    this.lastShot = undefined
    return rows[index]!
  }

  get currentIndex(): number {
    return Math.max(0, this.displayIndex)
  }

  private shotBudget(detail: ScreenshotDetail = 'high'): ScreenshotBudget {
    const s = this.settings()
    const base: ScreenshotBudget = { maxLongEdge: s.maxLongEdge, maxPixels: s.maxPixels, jpegQuality: s.jpegQuality }
    return detail === 'low' ? compactLimits(base) : base
  }

  shotSize(display: Display, detail: ScreenshotDetail = 'high'): Size {
    return screenshotSize(display, this.shotBudget(detail))
  }

  /** Coordinate space of the latest full screenshot of `display` (or its default full size before any capture). */
  coordSize(display: Display): Size {
    return this.lastShot?.displayKey === displayKey(display) ? this.lastShot.size : this.shotSize(display)
  }

  private async point(coordinate: number[] | undefined, field = 'coordinate'): Promise<Point> {
    if (!Array.isArray(coordinate) || coordinate.length !== 2) throw new Error(`${field} must be [x, y] in screenshot pixels.`)
    const display = await this.display()
    return toPhysical({ x: coordinate[0]!, y: coordinate[1]! }, display, this.coordSize(display))
  }

  async toModel(point: Point): Promise<Point & { offscreen: boolean }> {
    const display = await this.display()
    return { ...toScreenshot(point, display, this.coordSize(display)), offscreen: !contains(display, point) }
  }

  // ---------------------------------------------------------- screenshots

  /** Unconditional full screenshot (used when the model must see a fresh frame, e.g. after pause/switch). */
  async screenshot(detail: ScreenshotDetail = 'high'): Promise<Shot> {
    await this.refreshDisplays()
    const display = await this.display()
    const budget = this.shotBudget(detail)
    const size = screenshotSize(display, budget)
    const shot = (await this.capture(display, size, { mark: true, slot: 'full', quality: budget.jpegQuality }))!
    this.lastShot = { displayKey: displayKey(display), size: { width: shot.width, height: shot.height } }
    await this.remember()
    return shot
  }

  /**
   * Explicit model-requested screenshot: deduplicates against the last full
   * screenshot shown to the model unless `force: true` or higher detail is asked.
   */
  async takeScreenshot(options: { force?: boolean; detail?: ScreenshotDetail } = {}): Promise<Shot | 'unchanged'> {
    const detail = options.detail ?? 'high'
    if (options.force) return this.screenshot(detail)
    await this.refreshDisplays()
    const display = await this.display()
    const budget = this.shotBudget(detail)
    const size = screenshotSize(display, budget)
    const shot = await this.capture(display, size, { compare: true, threshold: UNCHANGED_DIFF, slot: 'full', quality: budget.jpegQuality })
    if (shot) this.lastShot = { displayKey: displayKey(display), size: { width: shot.width, height: shot.height } }
    await this.remember()
    return shot ?? 'unchanged'
  }

  /**
   * A fresh post-action screenshot, or 'unchanged' when the screen looks the
   * same as in the last one the model saw (saves an image and tells it the
   * action had no visible effect). Respects `autoScreenshotDetail` unless
   * overridden by an explicit `detail`.
   */
  async freshShot(detail?: ScreenshotDetail): Promise<Shot | 'unchanged'> {
    await this.refreshDisplays()
    const display = await this.display()
    const effective: ScreenshotDetail = detail ?? (this.settings().autoScreenshotDetail === 'compact' ? 'low' : 'high')
    const budget = this.shotBudget(effective)
    const size = screenshotSize(display, budget)
    // One capture: the helper compares it with the last one shown and only encodes it if it differs.
    const shot = await this.capture(display, size, { compare: true, threshold: UNCHANGED_DIFF, slot: 'full', quality: budget.jpegQuality })
    if (shot) this.lastShot = { displayKey: displayKey(display), size: { width: shot.width, height: shot.height } }
    await this.remember()
    return shot ?? 'unchanged'
  }

  /** The foreground window as of the model's latest look at the screen. */
  private seen: WindowInfo | undefined
  /** The last wait found the work window closed or behind the user's: the next blind input is held once. */
  private leftBehind: { win: WindowInfo; gone: boolean } | undefined
  /** Snapshot of the foreground window geometry captured during the latest screenshot/marks look. */
  private lastShotWindow: { hwnd: number; pid: number; exe: string; title: string; x: number; y: number; width: number; height: number } | undefined
  /** Most recent Set-of-Marks element list so `target: "#12"` resolves directly until the screen mutates. */
  private lastMarks: {
    hwnd: number
    title: string
    x: number
    y: number
    width: number
    height: number
    at: number
    elements: UiElement[]
  } | undefined
  /** The latest foreground window that was not DeepSeek Harness itself. */
  private lastTarget: WindowInfo | undefined

  /** A new turn starts: the user may have rearranged things while chatting. */
  resetLook(): void {
    this.seen = undefined
    this.lastShotWindow = undefined
    this.lastMarks = undefined
  }

  /** Drop cached Set-of-Marks indices whenever the screen or foreground state mutates. */
  invalidateMarks(): void {
    this.lastMarks = undefined
  }

  private async remember(): Promise<void> {
    const now = (this.isQuiet() ? await this.workWindow() : undefined) ?? await this.foreground().catch(() => undefined)
    // A transient window (IME, the card's instruction box) is not where the agent works.
    if (!now || !isTransientShell(now)) {
      this.seen = now
      this.lastShotWindow = now && !isHostWindow(now) && now.width > 0 && now.height > 0
        ? { hwnd: now.hwnd, pid: now.pid, exe: now.exe, title: now.title, x: now.x, y: now.y, width: now.width, height: now.height }
        : undefined
    }
  }

  /**
   * Did another window come to the front since the model last looked, without
   * the agent acting in between? Then the user (or a popup) changed the screen.
   */
  private async foregroundChanged(): Promise<WindowInfo | undefined> {
    const seen = this.seen
    if (!seen) return undefined
    const now = await this.foreground().catch(() => undefined)
    // The same program swapping windows (Word's start screen becoming the document) is the app, not the user.
    return now && now.hwnd !== seen.hwnd && now.pid !== seen.pid ? now : undefined
  }

  private async capture(
    rect: { x: number; y: number; width: number; height: number },
    out: Size,
    options: { mark?: boolean; compare?: boolean; threshold?: number; slot?: 'full' | 'zoom'; quality?: number; ink?: readonly (readonly number[])[]; inkNoGo?: readonly number[]; ruler?: readonly [number, number, number, number] } = {},
  ): Promise<Shot | undefined> {
    const { quality, ...rest } = options
    const print = await this.coveredWork()
    const result = await this.helper.call<{ data?: string; width: number; height: number; unchanged?: boolean }>('screenshot', {
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      outWidth: out.width, outHeight: out.height, quality: quality ?? this.settings().jpegQuality, ...rest,
      ...(print ? { printHwnd: print.hwnd } : {}),
    }, 30_000)
    if (result.unchanged || result.data === undefined) return undefined
    return { data: Buffer.from(result.data, 'base64'), width: result.width, height: result.height }
  }

  /** In quiet / background modes, the work window when it is not in front: screenshots draw it over what covers it. */
  private async coveredWork(): Promise<WindowInfo | undefined> {
    if (!this.isQuiet()) return undefined
    const work = await this.workWindow()
    if (!work) return undefined
    if (work.minimized) await this.unminimizeQuietly(work)
    const fg = await this.foreground().catch(() => undefined)
    return fg?.hwnd === work.hwnd ? undefined : work
  }

  async zoom(region: number[] | undefined, options: { force?: boolean; detail?: ScreenshotDetail } = {}): Promise<Shot | 'unchanged'> {
    if (!Array.isArray(region)) throw new Error('zoom needs region: [x1, y1, x2, y2] in screenshot pixels.')
    const display = await this.display()
    const space = this.coordSize(display)
    const rect = regionToPhysical(region, display, space)
    const budget = this.shotBudget(options.detail ?? 'high')
    // Show the region at native resolution, shrunk only to the screenshot limits.
    const out = screenshotSize(rect, budget)
    const tl = toScreenshot({ x: rect.x, y: rect.y }, display, space)
    const br = toScreenshot({ x: rect.x + rect.width, y: rect.y + rect.height }, display, space)
    const ruler: [number, number, number, number] | undefined = br.x > tl.x && br.y > tl.y ? [tl.x, tl.y, br.x, br.y] : undefined
    const shot = await this.capture(rect, out, {
      mark: true,
      ...(options.force ? {} : { compare: true, threshold: UNCHANGED_DIFF }),
      slot: 'zoom',
      quality: budget.jpegQuality,
      ...(ruler ? { ruler } : {}),
    })
    // Refresh foreground window geometry snapshot after zoom so a popup dismissed right before zoom never triggers a false WINDOW_CHANGED on the next click.
    await this.remember()
    return shot ?? 'unchanged'
  }

  /** Record a click position and return how many times this spot (±24 px) was clicked in the same session & window in the last 2 minutes. */
  private noteClick(
    point: Point | undefined,
    helperRepeat?: number,
    via: 'uia' | 'physical' = 'physical',
    meta?: { session?: string; hwnd?: number; name?: string },
  ): number {
    const now = Date.now()
    while (this.clickHistory.length > 0 && now - this.clickHistory[0]!.at > REPEAT_WINDOW_MS) {
      this.clickHistory.shift()
    }
    let local = 0
    if (point) {
      this.clickHistory.push({
        x: point.x,
        y: point.y,
        at: now,
        via,
        ...(meta?.session ? { session: meta.session } : {}),
        ...(meta?.hwnd !== undefined ? { hwnd: meta.hwnd } : {}),
        ...(meta?.name ? { name: meta.name } : {}),
      })
      for (const entry of this.clickHistory) {
        if (meta?.session && entry.session && entry.session !== meta.session) continue
        if (meta?.hwnd !== undefined && entry.hwnd !== undefined && entry.hwnd !== meta.hwnd) continue
        if (Math.abs(entry.x - point.x) <= REPEAT_RADIUS_PX && Math.abs(entry.y - point.y) <= REPEAT_RADIUS_PX) local++
      }
    }
    return typeof helperRepeat === 'number' && Number.isFinite(helperRepeat) && helperRepeat > 0 ? helperRepeat : local
  }

  /**
   * Whether this spot (±24 px) in the same session & window was recently invoked via UIA
   * (and is NOT a non-idempotent submit/delete/pay button), so a retry upgrades to physical click.
   */
  private hadRecentUiaClickAt(point: Point | undefined, session?: string, hwnd?: number, windowMs = 30_000): boolean {
    if (!point) return false
    const now = Date.now()
    for (let i = this.clickHistory.length - 1; i >= 0; i--) {
      const entry = this.clickHistory[i]!
      if (now - entry.at > windowMs) break
      if (session && entry.session && entry.session !== session) continue
      if (hwnd !== undefined && entry.hwnd !== undefined && entry.hwnd !== hwnd) continue
      if (Math.abs(entry.x - point.x) <= REPEAT_RADIUS_PX && Math.abs(entry.y - point.y) <= REPEAT_RADIUS_PX) {
        if (entry.via !== 'uia') return false
        if (entry.name && NON_IDEMPOTENT_CONTROL.test(entry.name)) return false
        return true
      }
    }
    return false
  }

  /** Rolling average settle/screenshot phase timings for diagnostics. */
  timingSummary(): { samples: number; avgSettleMs: number; avgShotMs: number } {
    const n = this.phaseSamples.length
    if (n === 0) return { samples: 0, avgSettleMs: 0, avgShotMs: 0 }
    let settleSum = 0
    let shotSum = 0
    for (const s of this.phaseSamples) { settleSum += s.settleMs; shotSum += s.shotMs }
    return { samples: n, avgSettleMs: Math.round(settleSum / n), avgShotMs: Math.round(shotSum / n) }
  }

  // ---------------------------------------------------------------- state

  /** The window the agent works in while it stays out of the user's way (quiet / background modes). */
  private work: WindowInfo | undefined
  /** The text field a background click picked: where the next `type` without a target goes. */
  private field: { hwnd: number; x: number; y: number; runtimeId?: string } | undefined
  /** Sessions whose current turn the user let use the foreground (background mode escalated to collaboration). */
  private readonly foregroundGrants = new Set<string>()

  /** The work mode for this session's turn. */
  mode(session?: string): WorkMode {
    const mode = this.settings().workMode ?? 'efficient'
    return session !== undefined && this.foregroundGrants.has(session) && mode === 'background' ? 'collab' : mode
  }

  /** Quiet and background modes keep away from the user's foreground, mouse and keyboard. */
  isQuiet(session?: string): boolean {
    const mode = this.mode(session)
    return mode === 'quiet' || mode === 'background'
  }

  /** The user approved foreground control for the rest of this session's turn. */
  grantForeground(session: string): void {
    this.foregroundGrants.add(session)
  }

  /** The session's turn ended: a foreground grant and per-turn click repeat history last one turn. */
  endTurn(session: string): void {
    this.foregroundGrants.delete(session)
    this.turnEpochs.set(session, (this.turnEpochs.get(session) ?? 0) + 1)
    for (let i = this.clickHistory.length - 1; i >= 0; i--) {
      if (this.clickHistory[i]!.session === session) this.clickHistory.splice(i, 1)
    }
  }

  /** Make `win` the window the agent works in without bringing it forward. */
  setWork(win: WindowInfo | undefined): void {
    if (win && (isHostWindow(win) || isTransientShell(win))) return
    if (win?.hwnd !== this.work?.hwnd) this.field = undefined
    this.work = win
  }

  /** The work window with its current geometry, if it still exists. */
  async workWindow(): Promise<WindowInfo | undefined> {
    const work = this.work
    if (!work) return undefined
    const rows = await this.windows().catch(() => [] as WindowInfo[])
    const now = Array.isArray(rows) ? rows.find(win => win.hwnd === work.hwnd) : undefined
    if (!now) { this.work = undefined; this.field = undefined; return undefined }
    this.work = now
    return now
  }

  /**
   * Where named targets are looked up: the work window in quiet / background
   * modes (it may be behind the user's windows), else the foreground window.
   */
  async targetWindow(session?: string): Promise<WindowInfo | undefined> {
    if (this.isQuiet(session)) {
      const work = await this.workWindow()
      if (work) return work
    }
    return this.foreground()
  }

  /** A minimized work window is shown again behind the user's windows (it cannot be drawn or acted on minimized). */
  async unminimizeQuietly(win: WindowInfo): Promise<void> {
    if (!win.minimized) return
    await this.helper.call('restore_quiet', { hwnd: win.hwnd }, 3000).catch(() => undefined)
  }

  async foreground(): Promise<WindowInfo | undefined> {
    const win = await this.helper.call<Partial<WindowInfo> | null>('foreground')
    if (!win || typeof win.hwnd !== 'number') return undefined
    if (!isHostWindow(win as WindowInfo) && !isTransientShell(win as WindowInfo)) this.lastTarget = win as WindowInfo
    return win as WindowInfo
  }

  /**
   * The user clicked into the DeepSeek Harness card (to read or scroll the
   * chat): keys would go there. Put the window the agent was working in back
   * in front instead of refusing.
   */
  private async refocusFromHost(): Promise<void> {
    const target = this.lastTarget
    const fg = await this.foreground().catch(() => undefined)
    if (!fg || !(isHostWindow(fg) || isTransientShell(fg)) || !target || target.hwnd === fg.hwnd) return
    const result = await this.focus(target).catch(() => undefined)
    if (result?.focused) await sleep(80)
  }

  /** Prefer sampling the visible foreground target window (clamped to current display) so taskbar/side-app animations never disrupt settle detection. */
  private async settleRect(): Promise<{ x: number; y: number; width: number; height: number }> {
    const display = await this.display()
    const fg = await this.foreground().catch(() => undefined)
    if (fg && !isHostWindow(fg) && !isTransientShell(fg) && !fg.minimized && fg.width >= 120 && fg.height >= 80) {
      const x1 = Math.max(display.x, fg.x)
      const y1 = Math.max(display.y, fg.y)
      const x2 = Math.min(display.x + display.width, fg.x + fg.width)
      const y2 = Math.min(display.y + display.height, fg.y + fg.height)
      if (x2 - x1 >= 120 && y2 - y1 >= 80) {
        return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
      }
    }
    return { x: display.x, y: display.y, width: display.width, height: display.height }
  }

  /** Wait at most `maxMs`, returning once the screen settles (for waits ≥ 4s, waits for a real visual update first and emits progress checkpoints if still changing so AI can act early or wait again). */
  async waitForQuiet(maxMs: number, signal: AbortSignal, wait?: WaitHandle): Promise<{ ms: number; skipped: boolean; changed?: boolean; checkpoint?: boolean }> {
    const started = Date.now()
    const waitSignal = wait?.signal ?? signal
    const checkAfter = (): { ms: number; skipped: boolean } | undefined => {
      if (wait?.controlStopped()) throw new Error(CONTROL_STOPPED_MESSAGE)
      if (signal.aborted) throw new Error('Cancelled.')
      if (wait?.skipped()) return { ms: Date.now() - started, skipped: true }
      return undefined
    }
    if (maxMs <= 600) {
      try { await sleep(maxMs, undefined, { signal: waitSignal }) } catch (err) {
        const early = checkAfter()
        if (early) return early
        throw err
      }
      const early = checkAfter()
      return early ?? { ms: maxMs, skipped: false }
    }
    const rect = await this.settleRect()
    const waitForChange = maxMs >= 4000
    const settlePromise = this.helper.call<{ ms: number; skipped?: boolean; changed?: boolean; checkpoint?: boolean } | null>('settle', {
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      // Sample every 80 ms; done 300 ms after a one-off change, 700 ms after a stream (its short pauses are not the end).
      minMs: 300, maxMs, intervalMs: 80, quietMs: 700, quickQuietMs: 300,
      ...(waitForChange ? { waitForChange: true, checkpointMs: 3500, noChangeMaxMs: Math.min(maxMs, 3000) } : {}),
    }, maxMs + 10_000).catch(() => null)
    const abortPromise = new Promise<'aborted'>(resolve => {
      if (waitSignal.aborted) { resolve('aborted'); return }
      waitSignal.addEventListener('abort', () => resolve('aborted'), { once: true })
    })
    const raced = await Promise.race([settlePromise, abortPromise])
    const early = checkAfter()
    if (early) return early
    if (raced !== 'aborted' && raced?.skipped === true) {
      return { ms: Date.now() - started, skipped: true }
    }
    if (raced === null) {
      const rem = Math.max(0, maxMs - (Date.now() - started))
      if (rem > 0) {
        try { await sleep(rem, undefined, { signal: waitSignal }) } catch (err) {
          const earlyAfter = checkAfter()
          if (earlyAfter) return earlyAfter
          throw err
        }
      }
    }
    const earlyEnd = checkAfter()
    if (earlyEnd) return earlyEnd
    const changed = raced !== 'aborted' && raced !== null ? raced.changed : undefined
    const checkpoint = raced !== 'aborted' && raced !== null ? raced.checkpoint : undefined
    return {
      ms: Date.now() - started,
      skipped: false,
      ...(changed !== undefined ? { changed } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {}),
    }
  }

  /** Wait until the screen stops changing (bounded), instead of a fixed delay. */
  async settle(signal: AbortSignal): Promise<void> {
    const s = this.settings()
    const rect = await this.settleRect()
    const result = await this.helper.call<{ ms: number } | null>('settle', {
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      minMs: s.settleMs, maxMs: Math.max(s.settleMs, MAX_SETTLE_MS), smallCapMs: 800,
    }, 15_000).catch(() => null)
    if (result === null) await sleep(s.settleMs, undefined, { signal })
    if (signal.aborted) throw new Error('Cancelled.')
  }

  async windowAt(point: Point): Promise<WindowInfo | undefined> {
    const win = await this.helper.call<Partial<WindowInfo>>('window_at', { ...point })
    return typeof win.hwnd === 'number' ? win as WindowInfo : undefined
  }

  async windows(): Promise<WindowInfo[]> {
    return this.helper.call<WindowInfo[]>('windows')
  }

  /** Windows when control started (hwnd -> minimized), and windows brought back from the tray since. */
  private before: Map<number, boolean> | undefined
  private readonly fromTray = new Set<number>()

  /** Remember the window layout at the start of a task, to tell what the agent opened or restored. */
  async noteStart(): Promise<void> {
    const rows = await this.windows().catch(() => [])
    this.before = new Map((Array.isArray(rows) ? rows : []).map(row => [row.hwnd, row.minimized]))
    this.fromTray.clear()
  }

  noteFromTray(hwnd: number): void {
    this.fromTray.add(hwnd)
  }

  /** How a window relates to the layout before the task: opened by the agent, or restored from minimized / tray. */
  origin(win: WindowInfo): 'opened' | 'minimized' | 'tray' | undefined {
    if (this.fromTray.has(win.hwnd)) return win.minimized ? undefined : 'tray'
    if (!this.before) return undefined
    const was = this.before.get(win.hwnd)
    if (was === undefined) return 'opened'
    return was && !win.minimized ? 'minimized' : undefined
  }

  /** Programs running without any visible window (closed to the system tray); `tray` = has a tray icon. */
  async backgroundApps(tray = true): Promise<Array<WindowInfo & { tray: boolean }>> {
    // Whether each one has a tray icon costs a second or more to find out; callers that only match by name skip it.
    const rows = await this.helper.call<Array<WindowInfo & { tray: boolean }>>('background', { tray }, 15_000).catch(() => [])
    return Array.isArray(rows) ? rows : []
  }

  async cursor(): Promise<Point> {
    return this.helper.call<Point>('cursor')
  }

  /** Short description of the frontmost window, for result text. */
  async describeForeground(): Promise<string> {
    const win = await this.foreground().catch(() => undefined)
    this.seen = win
    if (this.isQuiet()) {
      const work = await this.workWindow()
      if (work && work.hwnd !== win?.hwnd) {
        return `Working in ${work.exe} — "${work.title.slice(0, 80)}" in the background (${work.hidden ? 'on the hidden background desktop: screenshots show it alone' : 'screenshots draw it where it is'}); the user's foreground window is ${win ? `${win.exe} — "${win.title.slice(0, 60)}"` : 'none'}.`
      }
    }
    if (!win) return 'Foreground window: none (desktop).'
    return `Foreground window: ${win.exe} — "${win.title.slice(0, 80)}".`
  }

  /** Enforce access control for read/observe surfaces (UIA, OCR, Set-of-Marks, CDP, clipboard). */
  assertReadable(call: CallContext, win: WindowInfo | undefined, verb = 'read', requireGrant = false): void {
    const s = this.settings()
    const reason = this.access.readDenial(call.session, win, s.accessMode, s.blockedApps, verb, requireGrant)
    if (reason) throw new Error(reason)
  }

  async assertAllowed(call: CallContext, win: WindowInfo | undefined, verb: string): Promise<BrowserTab | undefined> {
    const s = this.settings()
    const reason = this.access.denial(call.session, win, s.accessMode, s.blockedApps, verb)
    if (reason) throw new Error(reason)
    // A browser's system dialog (file picker, print) has no tabs and cannot show the harness page.
    if (win && s.harnessUrl && isBrowser(win) && win.className !== '#32770') {
      const shared = this.overlay.isRememberedWebWindow(win)
      const tab = await readBrowserTab(this.helper, win, shared)
      // A browser popup (download bubble, menu, permission prompt) has no address bar: vouch for it with the tab of the browser window it belongs to.
      if (!shared && (typeof tab?.url !== 'string' || !tab.tab) && !win.title.trim()) {
        const owner = (await this.windows().catch(() => [] as WindowInfo[]))
          .find(w => w.pid === win.pid && w.hwnd !== win.hwnd && w.title.trim() && !w.minimized && !w.hidden && isBrowser(w))
        if (owner) {
          const ownerShared = this.overlay.isRememberedWebWindow(owner)
          const ownerTab = await readBrowserTab(this.helper, owner, ownerShared)
          if (typeof ownerTab?.url === 'string' && ownerTab.tab && !isHarnessAddress(ownerTab.url, s.harnessUrl)
            && (!ownerShared || this.overlay.isWorkTab(ownerTab.tab))) return undefined
        }
      }
      if (isHarnessAddress(tab?.url, s.harnessUrl) || (shared && (!tab?.tab || !this.overlay.isWorkTab(tab.tab))))
        throw new Error('The DeepSeek Harness Web tab is protected. Use open_application with the target URL to open a work tab in the current browser.')
      if (typeof tab?.url !== 'string' || !tab.tab)
        throw new Error('Could not verify the active browser tab. Use open_application with the target URL or switch to a browser window with a visible address bar.')
      if (shared) return tab
    }
  }

  private checkWebContent(tab: BrowserTab | undefined, point: Point): void {
    if (tab && (!tab.content || !contains(tab.content, point)))
      throw new Error('Only the work tab’s page content can be operated in the window containing DeepSeek Harness.')
  }

  /** Physical rectangles of the strokes the user drew with the no-go pen. */
  static noGoRects(sketch: { strokes: readonly (readonly number[])[]; noGo?: readonly number[] | undefined }): NoGoZone[] {
    return noGoRects(sketch)
  }

  /**
   * Tie each new no-go zone to the window under it, so it follows that window
   * when it moves (the DSH card, the desktop and the taskbar stay screen zones).
   */
  async bindNoGo(): Promise<void> {
    const zones = this.overlay.noGoZones ?? []
    for (const zone of zones) {
      if (zone.hwnd !== undefined) continue
      const win = await this.windowAt({ x: zone.x + zone.width / 2, y: zone.y + zone.height / 2 }).catch(() => undefined)
      if (!win || isHostWindow(win) || isTransientShell(win) || /^(explorer|shellexperiencehost|searchhost)\.exe$/i.test(win.exe)) continue
      zone.hwnd = win.hwnd
      zone.dx = zone.x - win.x
      zone.dy = zone.y - win.y
    }
  }

  /** Move window-bound zones to where their window is now; drop those whose window closed. */
  private async liveNoGo(): Promise<NoGoZone[]> {
    const zones = this.overlay.noGoZones ?? []
    if (!zones.some(z => z.hwnd !== undefined)) return zones
    const rows = await this.windows().catch(() => undefined)
    if (!rows) return zones
    let changed = false
    const live: NoGoZone[] = []
    for (const zone of zones) {
      if (zone.hwnd === undefined) { live.push(zone); continue }
      const win = rows.find(w => w.hwnd === zone.hwnd)
      if (!win) { changed = true; continue }
      if (win.minimized) { live.push(zone); continue }
      const x = win.x + (zone.dx ?? 0), y = win.y + (zone.dy ?? 0)
      if (x !== zone.x || y !== zone.y) { changed = true; zone.x = x; zone.y = y }
      live.push(zone)
    }
    if (changed) await this.overlay.setNoGo(live)
    return live
  }

  /** Refuse input aimed inside an area the user marked off-limits this turn. */
  private async guardNoGo(point: Point): Promise<void> {
    if ((this.overlay.noGoZones ?? []).length === 0) return
    const zones = await this.liveNoGo()
    if (zones.some(z => insideZone(point, z)))
      throw new Error('Blocked: the user marked this area off-limits (a red "禁区" outline) for the rest of this turn. Do not click, type or scroll there; find another way or ask the user in chat.')
  }

  /** Keys go to the focused control: refuse them when it lies in a no-go zone. */
  private async guardNoGoFocus(): Promise<void> {
    if ((this.overlay.noGoZones ?? []).length === 0) return
    const field = await this.helper.call<{ x?: number; y?: number; width?: number; height?: number } | null>('focused_value', { maxChars: 64 }, 1500).catch(() => null)
    if (typeof field?.x !== 'number' || typeof field.y !== 'number' || typeof field.width !== 'number' || typeof field.height !== 'number') return
    const f = { x: field.x, y: field.y, width: field.width, height: field.height }
    const area = Math.max(1, f.width * f.height)
    // Only a control that is mostly inside a zone: a focused page or editor spans far more than the zone.
    const covered = (await this.liveNoGo()).some(z => {
      const w = Math.min(f.x + f.width, z.x + z.width) - Math.max(f.x, z.x)
      const h = Math.min(f.y + f.height, z.y + z.height) - Math.max(f.y, z.y)
      return w > 0 && h > 0 && w * h >= area / 2
    })
    if (covered) throw new Error('Blocked: the focused control is inside an area the user marked off-limits (a red "禁区" outline) for the rest of this turn. Do not send keys to it; find another way or ask the user in chat.')
  }

  private assertNotElevated(win: WindowInfo | undefined, verb: string): void {
    if (!win?.elevated) return
    throw new Error(
      `Cannot ${verb} ${win.exe || 'this window'} ("${win.title.slice(0, 60)}"): it is running as administrator (elevated), so Windows UIPI silently blocks input from this non-elevated plugin. Hand this step to the user with show_user, or run DeepSeek Harness as administrator.`,
    )
  }

  private async checkPointer(call: CallContext, point: Point | undefined, verb: string): Promise<WindowInfo | undefined> {
    const target = point ?? await this.cursor()
    await this.guardNoGo(target)
    const hit = await this.windowAt(target)
    this.checkWebContent(await this.assertAllowed(call, hit, verb), target)
    if (!this.elevated) this.assertNotElevated(hit, verb)
    if (point && this.settings().windowChangeGuard && this.lastShotWindow) {
      const snap = this.lastShotWindow
      const cur = await this.foreground().catch(() => undefined)
      if (cur && cur.hwnd === snap.hwnd) {
        const moved = Math.abs(cur.x - snap.x) > 24 || Math.abs(cur.y - snap.y) > 24
          || Math.abs(cur.width - snap.width) > 24 || Math.abs(cur.height - snap.height) > 24
        if (moved) {
          throw new Error(`WINDOW_CHANGED: ${cur.exe} ("${cur.title.slice(0, 50)}") moved or resized since your last screenshot. Take a fresh screenshot before clicking coordinates.`)
        }
        const insideSnap = point.x >= snap.x && point.x < snap.x + snap.width && point.y >= snap.y && point.y < snap.y + snap.height
        if (insideSnap && hit && hit.hwnd !== snap.hwnd && hit.pid !== snap.pid && !isTransientShell(hit)) {
          throw new Error(`WINDOW_CHANGED: (${point.x}, ${point.y}) is now covered by ${hit.exe} ("${hit.title.slice(0, 50)}") instead of ${snap.exe}. Take a fresh screenshot before clicking.`)
        }
      }
    }
    return hit
  }

  private async checkKeyboard(call: CallContext, verb: string): Promise<WindowInfo | undefined> {
    await this.guardNoGoFocus()
    const window = await this.foreground()
    const tab = await this.assertAllowed(call, window, verb)
    if (!this.elevated) this.assertNotElevated(window, verb)
    if (tab && !tab.contentFocused) throw new Error('Focus a control in the work tab’s page before sending keyboard input.')
    return window
  }

  private async sendKeys(call: CallContext, combos: number[][], holdMs?: number): Promise<void> {
    const window = await this.checkKeyboard(call, 'send keys to')
    const h = await this.helperFor(call, window, 'send keys to')
    if (window && this.overlay.isRememberedWebWindow(window) && (holdMs !== undefined || !safeSharedBrowserKeys(combos)))
      throw new Error('Browser and window shortcuts are protected in the window containing DeepSeek Harness.')
    const args = holdMs === undefined ? {} : { holdMs }
    if (!this.settings().harnessUrl || !window || !isBrowser(window) || combos.length < 2) {
      await h.call('keys', { combos, ...args }, holdMs === undefined ? undefined : 20_000)
      return
    }
    // A chord can change the active browser tab without changing the HWND.
    for (const [index, combo] of combos.entries()) {
      if (index > 0) {
        await sleep(100, undefined, { signal: call.signal })
        await this.checkNamed(call, window)
        if (this.overlay.isRememberedWebWindow(window)) await this.checkKeyboard(call, 'send keys to')
      }
      await h.call('keys', { combos: [combo], ...args }, holdMs === undefined ? undefined : 20_000)
    }
  }

  // -------------------------------------------------------------- actions

  /** Overlay status line for an action (Chinese, shown to the user). */
  static statusOf(input: ActionInput): string {
    const at = input.target ? ` “${input.target.slice(0, 20)}”` : input.coordinate ? ` (${input.coordinate.join(', ')})` : ''
    switch (input.action) {
      case 'screenshot': return '查看屏幕'
      case 'zoom': return '放大查看'
      case 'left_click': return `点击${at}`
      case 'double_click': return `双击${at}`
      case 'triple_click': return `三击${at}`
      case 'right_click': return `右键${at}`
      case 'middle_click': return `中键${at}`
      case 'mouse_move': return `移动鼠标${at}`
      case 'left_click_drag': return `拖动到${at}`
      case 'left_mouse_down': return '按下鼠标'
      case 'left_mouse_up': return '松开鼠标'
      case 'scroll': return `滚动 ${input.scroll_direction ?? 'down'}${at}`
      case 'type': return `输入 “${(input.text ?? '').slice(0, 16)}${(input.text ?? '').length > 16 ? '…' : ''}”`
      case 'key': return `按键 ${input.text ?? ''}`
      case 'hold_key': return `按住 ${input.text ?? ''}`
      case 'wait': return input.until ? `等待 ${input.until.slice(0, 24)}${input.gone ? ' 消失' : ''}` : '等待'
      case 'cursor_position': return '读取光标位置'
      case 'ui_action': return `语义操作 ${input.operation ?? 'invoke'}${at}`
    }
  }

  // -------------------------------------------------------------- targets

  /**
   * Controls of the foreground window, in physical pixels. `where` picks the
   * window itself or its popups (open menus and flyouts are windows of their
   * own). They are read separately because scanning both costs a second or
   * more on a file dialog, and the control is nearly always in the window.
   */
  async elements(where: 'window' | 'popups' = 'window', hwnd?: number): Promise<UiElement[]> {
    const result = await this.helper.call<{ elements?: UiElement[] }>('ui', {
      ...(hwnd === undefined ? {} : { hwnd }),
      includeText: true, maxNodes: 400, ...(where === 'popups' ? { popupsOnly: true } : {}),
    }, 20_000)
    return Array.isArray(result.elements) ? result.elements : []
  }

  /** Read visible text and physical bounding boxes via built-in Windows OCR. */
  async ocr(hwnd?: number): Promise<OcrResult> {
    return this.helper.call<OcrResult>('ocr', hwnd === undefined ? {} : { hwnd }, 20_000)
  }

  /** Capture a Set-of-Marks annotated screenshot and cache indexed elements so `target: "#N"` works directly. */
  async marks(hwnd?: number, max = 120, helper: HelperLike = this.helper): Promise<{ window: Partial<WindowInfo>; elements: UiElement[]; shot: Shot }> {
    await this.refreshDisplays()
    const display = await this.display()
    const budget = this.shotBudget('high')
    const out = screenshotSize(display, budget)
    const raw = await helper.call<Partial<WindowInfo> & { data: string; width: number; height: number; elements?: UiElement[] }>('marks', {
      ...(hwnd === undefined ? {} : { hwnd }),
      x: display.x, y: display.y, width: display.width, height: display.height,
      outWidth: out.width, outHeight: out.height, quality: budget.jpegQuality,
      maxNodes: Math.min(200, Math.max(10, max)), popups: true,
    }, 30_000)
    const elements = Array.isArray(raw.elements) ? raw.elements : []
    const shot: Shot = { data: Buffer.from(raw.data, 'base64'), width: raw.width, height: raw.height }
    this.lastShot = { displayKey: displayKey(display), size: { width: shot.width, height: shot.height } }
    await this.remember()
    const winSnap = this.lastShotWindow
    const markHwnd = typeof raw.hwnd === 'number' ? raw.hwnd : winSnap?.hwnd
    if (typeof markHwnd === 'number') {
      const sameWin = winSnap && winSnap.hwnd === markHwnd
      this.lastMarks = {
        hwnd: markHwnd,
        title: sameWin ? winSnap.title : String(raw.title ?? ''),
        x: sameWin ? winSnap.x : 0,
        y: sameWin ? winSnap.y : 0,
        width: sameWin ? winSnap.width : 0,
        height: sameWin ? winSnap.height : 0,
        at: Date.now(),
        elements,
      }
    }
    return { window: raw, elements, shot }
  }

  /** Targeted C#-side UIA lookup; returns undefined if helper does not support `ui_find`. */
  async findElements(options: { hwnd?: number; automationId?: string; role?: string; name?: string; query?: string; maxMatches?: number }, helper: HelperLike = this.helper): Promise<(Partial<WindowInfo> & { elements: UiElement[]; truncated?: boolean }) | undefined> {
    const res = await helper.call<(Partial<WindowInfo> & { elements?: UiElement[]; truncated?: boolean }) | null>('ui_find', {
      ...(options.hwnd === undefined ? {} : { hwnd: options.hwnd }),
      ...(options.automationId ? { automationId: options.automationId } : {}),
      ...(options.role ? { role: options.role } : {}),
      ...(options.name ? { name: options.name } : {}),
      ...(options.query ? { query: options.query } : {}),
      maxMatches: options.maxMatches ?? 24,
    }, 6_000).catch(() => null)
    if (!res || !Array.isArray(res.elements)) return undefined
    return { ...res, elements: res.elements, ...(res.truncated !== undefined ? { truncated: res.truncated } : {}) }
  }

  /**
   * Look for a named control via tiered C#-side targeted UIA lookup:
   * 1. Exact AutomationId native PropertyCondition
   * 2. Exact Name (+ optional Role) native PropertyCondition
   * 3. Role + fuzzy query (accepting unique results only when not truncated)
   * 4. Full window UIA -> popup UIA -> Windows OCR fallback.
   */
  private async find(target: string, hwnd?: number, allowOcr = true): Promise<ReturnType<typeof matchTarget>> {
    const parsed = parseTarget(target)
    // Tier 1: Exact AutomationId
    if (parsed.automationId) {
      const fast = await this.findElements({
        ...(hwnd === undefined ? {} : { hwnd }),
        automationId: parsed.automationId,
        ...(parsed.role ? { role: parsed.role } : {}),
        maxMatches: 24,
      })
      if (fast && fast.elements.length > 0 && !fast.truncated) {
        const fastMatch = matchTarget(fast.elements, target)
        if (fastMatch.kind !== 'missing') return fastMatch
      }
    }
    // Tier 2: Exact Name (+ optional Role) via native UIA NameProperty predicate
    if (parsed.name && !parsed.automationId) {
      const exact = await this.findElements({
        ...(hwnd === undefined ? {} : { hwnd }),
        name: parsed.name,
        ...(parsed.role ? { role: parsed.role } : {}),
        maxMatches: 24,
      })
      if (exact && exact.elements.length > 0 && !exact.truncated) {
        const exactMatch = matchTarget(exact.elements, target)
        if (exactMatch.kind !== 'missing') return exactMatch
      }
    }
    // Tier 3: Role + fuzzy query when exact match did not hit (e.g. shortcut suffix "保存 (Ctrl+S)")
    if (parsed.role && !parsed.automationId) {
      const fuzzy = await this.findElements({
        ...(hwnd === undefined ? {} : { hwnd }),
        role: parsed.role,
        ...(parsed.name ? { query: parsed.name } : {}),
        maxMatches: 24,
      })
      if (fuzzy && fuzzy.elements.length > 0 && !fuzzy.truncated) {
        const fuzzyMatch = matchTarget(fuzzy.elements, target)
        if (fuzzyMatch.kind !== 'missing') return fuzzyMatch
      }
    }
    const inWindow = await this.elements('window', hwnd).catch(() => [])
    const match = matchTarget(inWindow, target)
    if (match.kind !== 'missing') return match
    const inPopups = await this.elements('popups', hwnd).catch(() => [])
    if (inPopups.length > 0) {
      const second = matchTarget(inPopups, target)
      if (second.kind !== 'missing') return second
      const combined = matchTarget([...inWindow, ...inPopups], target)
      if (combined.kind !== 'missing') return combined
    }
    const trimmed = target.trim()
    const isIdQuery = /^(id[:：]|#)/i.test(trimmed)
    // Fall back to Windows OCR whenever UIA did not match a visible text target, even on Electron/Qt/Canvas windows whose chrome exposes >20 UIA nodes.
    if (!isIdQuery && allowOcr) {
      const ocr = await this.ocr(hwnd).catch(() => undefined)
      if (ocr && Array.isArray(ocr.lines) && ocr.lines.length > 0) {
        const labels = ocrLabelBoxes(ocr.lines, parsed.name).map(box => ({ ...box, role: 'Text', name: box.text }))
        const exactLabel = matchTarget(labels, target)
        if (exactLabel.kind !== 'missing') return exactLabel
        const ocrElements: UiElement[] = []
        for (const line of ocr.lines) {
          ocrElements.push({ role: 'Text', name: line.text, x: line.x, y: line.y, width: line.width, height: line.height })
          for (const word of line.words ?? []) {
            if (word.text.trim() !== '' && word.text !== line.text) {
              ocrElements.push({ role: 'Text', name: word.text, x: word.x, y: word.y, width: word.width, height: word.height })
            }
          }
        }
        const ocrMatch = matchTarget(ocrElements, target)
        if (ocrMatch.kind !== 'missing') return ocrMatch
      }
    }
    return inPopups.length === 0 ? match : matchTarget([...inWindow, ...inPopups], target)
  }

  /**
   * Where a named control is. It may still be appearing (the menu just
   * opened), so look again for a few seconds before giving up; an ambiguous
   * name fails at once, with the candidates, rather than clicking a guess.
   */
  async locate(target: string, signal: AbortSignal, waitMs = TARGET_WAIT_MS, session?: string): Promise<{ point: Point; element: UiElement; window: WindowInfo }> {
    const started = Date.now()
    const markMatch = /^#(\d+)$/.exec(target.trim())
    let lastOcrAt = 0
    for (;;) {
      if (signal.aborted) throw new Error('Cancelled.')
      const window = await this.targetWindow(session)
      if (!window) throw new Error('No foreground window for the named target.')
      if (markMatch) {
        const idx = Number.parseInt(markMatch[1]!, 10)
        const snap = this.lastMarks
        if (snap) {
          const expired = Date.now() - snap.at > 45_000
          const moved = snap.width > 0 && snap.height > 0 && (
            Math.abs(window.x - snap.x) > 16 || Math.abs(window.y - snap.y) > 16
            || Math.abs(window.width - snap.width) > 16 || Math.abs(window.height - snap.height) > 16
          )
          // In quiet / background modes the user's input goes to their own window, not this one.
          const userIntervened = !this.isQuiet(session) && (this.overlay.userTypedSince?.(snap.at) === true || this.overlay.hasUserActions?.() === true)
          if (snap.hwnd !== window.hwnd || snap.title !== window.title || moved || expired || userIntervened) {
            this.lastMarks = undefined
            throw new Error(`STALE_MARKS: Set-of-Marks #${idx} is no longer valid because the window or screen state changed. Call ui_elements({ marks: true }) again to refresh marks.`)
          }
          const marked = snap.elements.find((el, i) => (el.mark ?? i + 1) === idx)
          if (marked) {
            return { point: { x: Math.round(marked.x + marked.width / 2), y: Math.round(marked.y + marked.height / 2) }, element: marked, window }
          }
          throw new Error(`No Set-of-Marks control #${idx} in the latest marks snapshot (1..${snap.elements.length}).`)
        }
        // Only fall through to automationId lookup when no numeric Set-of-Marks snapshot was requested/expected.
        throw new Error(`STALE_MARKS: No active Set-of-Marks snapshot for #${idx} (marks expire after any action or window change). Call ui_elements({ marks: true }) first.`)
      }
      const now = Date.now()
      const allowOcr = lastOcrAt === 0 || now - lastOcrAt >= 750
      const match = await this.find(target, window.hwnd, allowOcr)
      if (allowOcr) lastOcrAt = Date.now()
      if (match.kind === 'found') {
        const el = match.element
        return { point: { x: Math.round(el.x + el.width / 2), y: Math.round(el.y + el.height / 2) }, element: el, window }
      }
      if (match.kind === 'ambiguous') {
        const list = await Promise.all(match.candidates.map(async el => {
          const at = await this.toModel({ x: el.x + el.width / 2, y: el.y + el.height / 2 })
          return `${el.role} "${el.name}" @ (${at.x}, ${at.y})`
        }))
        throw new Error(`target "${target}" matches ${match.candidates.length} controls: ${list.join('; ')}. Use one of these coordinates, or a more specific name.`)
      }
      if (Date.now() - started >= waitMs) {
        const near = match.suggestions.length
          ? ` Controls there now: ${match.suggestions.map(name => `"${name.slice(0, 40)}"`).join(', ')}.`
          : ' The window exposes no named controls; use coordinates from a screenshot.'
        throw new Error(`No control named "${target}" in the ${this.isQuiet(session) && this.work ? 'work' : 'foreground'} window.${near}`)
      }
      await sleep(POLL_MS, undefined, { signal })
    }
  }

  /**
   * A coordinate click that lands on bare background a few pixels from one small
   * control (a 14 px icon button, a radio dot) was almost surely meant for it: the
   * model's estimate from a downscaled screenshot is off by a few pixels. Move the
   * click to that control's centre. Text, fields and large controls are never
   * snapped to, and nothing moves when two controls are in reach.
   */
  private async snapToSmall(
    h: HelperLike,
    p: Point,
    coordinate: readonly number[],
    win: WindowInfo,
  ): Promise<{ point: Point; note: string } | undefined> {
    const step = await this.point([coordinate[0]! + SNAP_MODEL_PX, coordinate[1]!]).catch(() => undefined)
    const radius = Math.max(6, Math.min(40, step ? Math.abs(step.x - p.x) : 12))
    type Box = { role: string; name: string; x: number; y: number; width: number; height: number; enabled?: boolean }
    const res = await h.call<{ hit?: Box; clickable?: boolean; near?: Box[] } | null>('ui_point_probe', { x: p.x, y: p.y, radius, hwnd: win.hwnd }, 1500).catch(() => null)
    if (!res?.hit || res.clickable !== false || !SNAP_FROM.has(res.hit.role)) return undefined
    const gap = (b: Box): number => Math.hypot(Math.max(b.x - p.x, 0, p.x - (b.x + b.width)), Math.max(b.y - p.y, 0, p.y - (b.y + b.height)))
    const reach = (res.near ?? []).filter(b => b.enabled !== false && b.role !== 'Edit' && b.width > 0 && b.height > 0
      && Math.max(b.width, b.height) <= radius * SNAP_MAX_SIZE && gap(b) <= radius)
      .sort((a, b) => gap(a) - gap(b))
    // One in reach, or one clearly nearer than the next (the dot right beside a "×").
    if (reach.length === 0 || (reach.length > 1 && !(gap(reach[0]!) <= radius / 2 && gap(reach[0]!) * 2 < gap(reach[1]!)))) return undefined
    const b = reach[0]!
    const point = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }
    const m = await this.toModel(point)
    const off = Math.round(gap(b) * SNAP_MODEL_PX / radius)
    return { point, note: ` The point was ${off || 1} px off ${b.role}${b.name ? ` "${b.name.slice(0, 40)}"` : ''} on bare background, so the click went to its centre (${m.x}, ${m.y}).` }
  }

  /**
   * The model named what it means to click (`label`). Reading a coordinate off a
   * downscaled screenshot can be tens of pixels off; the name is not. When the point
   * is not on that control, find the control by its name (UIA, then OCR) and click
   * its centre: the nearest one when the name is on screen more than once.
   */
  private async aimAtLabel(h: HelperLike, p: Point, label: string, win: WindowInfo): Promise<{ point: Point; note: string } | undefined> {
    type Box = { role: string; name: string; x: number; y: number; width: number; height: number }
    const want = normalizeName(label)
    if (!want) return undefined
    const probe = await h.call<{ hit?: Box } | null>('ui_point_probe', { x: p.x, y: p.y, radius: 2, hwnd: win.hwnd }, 1500).catch(() => null)
    const hitName = normalizeName(probe?.hit?.name ?? '')
    const inside = (b: Box): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height
    // On it already (its own name, or a small element that carries the text).
    if (probe?.hit && hitName.includes(want) && (hitName.length <= want.length * 3 || probe.hit.width * probe.hit.height < 200 * 80)) return undefined
    const match = await this.find(label, win.hwnd, true).catch(() => undefined)
    if (!match || match.kind === 'missing') {
      return { point: p, note: ` No control named "${label.slice(0, 40)}" was found, so the click went to the coordinate as given.` }
    }
    const pool = match.kind === 'found' ? [match.element] : match.candidates
    const dist = (b: Box): number => Math.hypot(Math.max(b.x - p.x, 0, p.x - (b.x + b.width)), Math.max(b.y - p.y, 0, p.y - (b.y + b.height)))
    const sorted = [...pool].sort((a, b) => dist(a) - dist(b))
    const best = sorted[0]!
    if (inside(best)) return undefined
    // Several on screen: only move when one is clearly the nearest.
    if (sorted.length > 1 && !(dist(best) * 2 < dist(sorted[1]!))) {
      return { point: p, note: ` "${label.slice(0, 40)}" is on screen ${sorted.length} times and none is clearly nearest, so the click went to the coordinate as given.` }
    }
    const point = { x: Math.round(best.x + best.width / 2), y: Math.round(best.y + best.height / 2) }
    const [from, to] = await Promise.all([this.toModel(p), this.toModel(point)])
    const off = Math.round(Math.hypot(to.x - from.x, to.y - from.y))
    return { point, note: ` Your point (${from.x}, ${from.y}) was not on "${label.slice(0, 40)}"; it is at (${to.x}, ${to.y}), ${off} px away, so the click went there.` }
  }

  /** The point an action aims at: a named control, a coordinate, or nothing (the cursor). */
  private async aim(input: ActionInput, call: CallContext): Promise<{ point: Point | undefined; label: string; named?: { window: WindowInfo; element: UiElement; point: Point } }> {
    if (typeof input.target === 'string' && input.target.trim() !== '') {
      const named = await this.locate(input.target, call.signal, TARGET_WAIT_MS, call.session)
      const { point, element } = named
      return { point, named, label: ` on ${element.role} "${element.name.slice(0, 60)}"` }
    }
    if (input.coordinate) return { point: await this.point(input.coordinate), label: ` at (${input.coordinate.join(', ')})` }
    return { point: undefined, label: ' at the cursor' }
  }

  private async checkNamed(call: CallContext, win: WindowInfo): Promise<BrowserTab | undefined> {
    const current = await this.foreground()
    if (current?.hwnd !== win.hwnd || current.pid !== win.pid) throw new Error('The named target window changed. Look again before acting.')
    return this.assertAllowed(call, current, 'act on')
  }

  private async checkNamedPoint(call: CallContext, point: Point, window: WindowInfo, element: UiElement): Promise<WindowInfo> {
    await this.guardNoGo(point)
    this.checkWebContent(await this.checkNamed(call, window), point)
    const expectedHwnd = element.windowHwnd ?? window.hwnd
    let hit = await this.windowAt(point)
    // A popup/chat window just closed in the previous batch step may still be finishing its close animation.
    if (!hit || hit.pid !== window.pid || hit.hwnd !== expectedHwnd) {
      await sleep(180, undefined, { signal: call.signal })
      hit = await this.windowAt(point)
    }
    if (!hit || hit.pid !== window.pid || hit.hwnd !== expectedHwnd)
      throw new Error('Another window covers the named target. Look again before acting.')
    if (hit.hwnd !== window.hwnd && !isBrowser(window)) await this.assertAllowed(call, hit, 'click')
    return hit
  }

  private async semanticAction(call: CallContext, named: { window: WindowInfo; element: UiElement; point: Point }, action: 'focus' | 'invoke'): Promise<boolean> {
    const { window, element, point } = named
    const hit = await this.checkNamedPoint(call, point, window, element)
    if (!element.runtimeId || hit.hwnd !== window.hwnd) return false
    if (call.signal.aborted) throw new Error('Cancelled.')
    const h = await this.helperFor(call, window, action)
    const result = await h.call<{ performed: boolean }>('act', {
      hwnd: window.hwnd, pid: window.pid, ...point, runtimeId: element.runtimeId, action,
    }, 4000)
    if (result?.performed === true) return true
    if (result?.performed !== false) throw new Error('UI Automation did not confirm whether the action ran. Look again before retrying.')
    return false
  }

  private async namedClickPoint(call: CallContext, target: string, named: { window: WindowInfo; element: UiElement; point: Point }): Promise<Point> {
    if (!named.element.runtimeId) {
      await this.checkNamedPoint(call, named.point, named.window, named.element)
      return named.point
    }
    const live = await this.locate(target, call.signal, 0)
    if (live.window.hwnd !== named.window.hwnd || live.window.pid !== named.window.pid
      || live.element.runtimeId !== named.element.runtimeId || live.element.windowHwnd !== named.element.windowHwnd)
      throw new Error('The named control changed. Look again before acting.')
    await this.checkNamedPoint(call, live.point, live.window, live.element)
    return live.point
  }

  /**
   * A press outside an open menu or flyout only closes it (light dismiss), so a
   * drag that starts there draws nothing (Paint's shape gallery left open).
   * Close such popups of the app under the start point with Esc first.
   * Returns how many Esc presses it took.
   */
  private async closePopupsOutside(h: HelperLike, win: WindowInfo, start: Point, signal: AbortSignal): Promise<number> {
    const inside = (r: { x: number; y: number; width: number; height: number }): boolean =>
      start.x >= r.x && start.x < r.x + r.width && start.y >= r.y && start.y < r.y + r.height
    let presses = 0
    for (let i = 0; i < 3; i++) {
      const found = await h.call<Array<{ hwnd: number; x: number; y: number; width: number; height: number }>>('popups', { hwnd: win.hwnd }, 2000).catch(() => [])
      if (!Array.isArray(found) || found.length === 0) break
      // The app's other main windows (a second browser window) are not popups.
      const mains = await this.windows().catch(() => [])
      const popups = found.filter(p => !(Array.isArray(mains) ? mains : []).some(m => m.hwnd === p.hwnd))
      if (popups.length === 0 || popups.some(inside)) break
      const fg = await this.foreground().catch(() => undefined)
      if (!fg || fg.pid !== win.pid) break
      await h.call('keys', { combos: [[0x1B]] })
      presses++
      await sleep(200, undefined, { signal })
    }
    return presses
  }

  /** The window a wait is watching (the work window in quiet / background modes), if it is the user's app rather than DSH or a shell overlay. */
  private async watchedWindow(): Promise<WindowInfo | undefined> {
    const win = (this.isQuiet() ? await this.workWindow().catch(() => undefined) : undefined) ?? await this.foreground().catch(() => undefined)
    if (!win || isHostWindow(win) || isTransientShell(win) || win.exe.toLowerCase() === 'explorer.exe') return undefined
    return win
  }

  /** Whether `win` is still open; undefined when that cannot be told. */
  private async alive(win: WindowInfo): Promise<boolean | undefined> {
    const res = await this.helper.call<{ alive?: boolean } | null>('window_alive', { hwnd: win.hwnd, pid: win.pid }, 2000).catch(() => null)
    return typeof res?.alive === 'boolean' ? res.alive : undefined
  }

  /**
   * The window the agent was working in closed while it waited (the user shut
   * the app or the browser): say so plainly, so the next step does not click
   * where it used to be.
   */
  private async goneNote(win: WindowInfo | undefined): Promise<string> {
    if (!win || await this.alive(win) !== false) return ''
    return ` The window you were working in (${win.exe} "${win.title.slice(0, 60)}") was closed while you waited, most likely by the user. `
      + 'Do not act on where it was: the screenshot shows what is there now. If the task still needs it, reopen it (open_application, or browser open) and check what state it comes back in; '
      + 'if the user may have closed it on purpose, ask them before continuing.'
  }

  /**
   * The user brought another app to the front while the agent waited (to answer
   * a message, look something up): the work window is still open but behind it,
   * and the next click or key would land in the user's window. Say which one.
   */
  private async focusNote(win: WindowInfo | undefined): Promise<string> {
    if (!win || this.isQuiet()) return ''
    const fg = await this.foreground().catch(() => undefined)
    if (!fg || fg.hwnd === win.hwnd) return ''
    // The same app's own dialog or popup is not the user switching away; another
    // top-level window of it (a second browser window) is.
    if (fg.pid === win.pid && (fg.className !== win.className || fg.className === '#32770')) return ''
    if (isHostWindow(fg) || isTransientShell(fg)) return ''
    if (await this.alive(win) === false) return ''
    return ` While you waited the user switched to another window (${fg.exe} "${fg.title.slice(0, 60)}"); the window you were working in (${win.exe} "${win.title.slice(0, 60)}") is still open behind it. `
      + "The screenshot shows the user's window, not yours: do not click or type into it. If the user is still busy there, wait or ask them; once they are done, bring your window back (open_application or click its taskbar button) and check its state before continuing."
  }

  /** wait with `until`: done as soon as the window or control is there (or gone), or the user clicks "跳过等待". */
  private async waitUntil(input: ActionInput, signal: AbortSignal, wait?: WaitHandle): Promise<string> {
    const waitSignal = wait?.signal ?? signal
    const until = (input.until ?? '').trim()
    const split = until.search(/[:：]/)
    const prefix = split > 0 ? until.slice(0, split).trim().toLowerCase() : ''
    const kind = prefix === 'window' || prefix === 'text' ? prefix : 'target'
    const subject = (prefix === 'window' || prefix === 'target' || prefix === 'text' ? until.slice(split + 1) : until).trim()
    if (subject === '') throw new Error('wait until needs "window:<title or exe>", "target:<control name>", or "text:<window text>".')
    const gone = input.gone === true
    const timeout = Math.min(60, Math.max(0.2, Number(input.duration ?? 10) || 10)) * 1000
    const needle = subject.toLowerCase()
    let suggestions: string[] = []
    let firstSeen: number | undefined
    const started = Date.now()
    const skipMsg = (): string => `Wait for "${subject}" skipped early by the user after ${((Date.now() - started) / 1000).toFixed(1)}s — inspect the new screenshot and continue now.`
    // Quiet / background modes work in a window behind the user's: read that one, not theirs.
    const textWindow = kind === 'text' ? (this.isQuiet() ? await this.workWindow() : undefined) ?? await this.foreground() : undefined
    if (kind === 'text' && !textWindow) throw new Error('No foreground window to observe for text.')
    const textTab = textWindow && isBrowser(textWindow) ? (await readBrowserTab(this.helper, textWindow))?.tab : undefined
    // Fallback for a condition that will never come true (a label that is always on the page,
    // a reply that already finished in other words): once neither the pixels nor the window
    // text have moved for a while, stop and hand the screen back to the model.
    const stillMs = kind === 'window' ? WAIT_STILL_WINDOW_MS : WAIT_STILL_MS
    const watchRect = await this.settleRect().catch(() => undefined)
    let lastMotion = started
    let lastText: string | undefined
    const noteMotion = async (): Promise<void> => {
      if (!watchRect) return
      const delta = await this.helper.call<{ changed: number; busy?: boolean }>('frame_delta', { ...watchRect, key: 'wait' }, 3000).catch(() => undefined)
      if (!delta || typeof delta.changed !== 'number' || delta.busy === true || (delta.busy === undefined && delta.changed >= 0.002)) lastMotion = Date.now()
    }
    const present = async (): Promise<boolean | undefined> => {
      if (textWindow) {
        const limit = Math.max(100, Math.min(1500, timeout - (Date.now() - started)))
        if (textTab && (await readBrowserTab(this.helper, textWindow))?.tab !== textTab) return undefined
        const result = await this.helper.call<WindowInfo & { text: string; source: string; truncated: boolean }>('text', {
          hwnd: textWindow.hwnd, timeoutMs: limit, tail: 20_000,
        }, limit + 1500).catch(() => undefined)
        if (!result || result.hwnd !== textWindow.hwnd || result.pid !== textWindow.pid || result.source === 'none') return undefined
        if (textTab && (await readBrowserTab(this.helper, textWindow))?.tab !== textTab) return undefined
        if (lastText !== undefined && result.text !== lastText) lastMotion = Date.now()
        lastText = result.text
        const found = result.text.toLowerCase().includes(needle)
        return !found && result.truncated && gone ? undefined : found
      }
      if (kind === 'window') {
        // By title or exe, or by the app's name the way open_application understands it ("记事本" is Notepad.exe).
        const matches = (win: WindowInfo): boolean => win.title.toLowerCase().includes(needle) || win.exe.toLowerCase().includes(needle) || appMatches(subject, win)
        // Dialogs are owned windows and missing from the window list, but they take the foreground.
        const fg = await this.foreground().catch(() => undefined)
        if (fg && matches(fg)) return true
        const rows = await this.windows().catch(() => [])
        const found = (Array.isArray(rows) ? rows : []).filter(win => !win.minimized && matches(win))
        if (gone || found.length === 0) return found.length > 0
        // A window that exists but does not have the keyboard yet would lose the next keys:
        // give it a moment to come to the front before calling it there.
        if (found.some(win => win.foreground === true)) return true
        if (fg && found.some(win => win.hwnd === fg.hwnd || win.pid === fg.pid)) return true
        firstSeen ??= Date.now()
        return Date.now() - firstSeen > 1500
      }
      const match = await this.find(subject, this.isQuiet() ? (await this.workWindow())?.hwnd : undefined)
      if (match.kind === 'missing') suggestions = match.suggestions
      return match.kind !== 'missing'
    }
    for (;;) {
      if (wait?.controlStopped()) throw new Error(CONTROL_STOPPED_MESSAGE)
      if (signal.aborted) throw new Error('Cancelled.')
      if (wait?.skipped()) return skipMsg()
      const found = await present()
      // The window whose text it reads went away: that text will never come.
      if (found === undefined && textWindow) {
        const gone = await this.goneNote(textWindow)
        if (gone) return `Stopped waiting for text "${subject}" after ${((Date.now() - started) / 1000).toFixed(1)}s.${gone}`
      }
      if (wait?.controlStopped()) throw new Error(CONTROL_STOPPED_MESSAGE)
      if (signal.aborted) throw new Error('Cancelled.')
      if (wait?.skipped()) return skipMsg()
      if (found !== undefined && found !== gone) {
        const text = `${kind === 'window' ? 'Window' : kind === 'text' ? 'Text' : 'Control'} "${subject}" ${gone ? 'is gone' : 'is there'} after ${((Date.now() - started) / 1000).toFixed(1)}s.`
        // A window that just appeared is still drawing: the screenshot that follows should show it finished.
        await this.settle(signal)
        return text
      }
      await noteMotion()
      if (found !== undefined && Date.now() - lastMotion >= stillMs && !wait?.skipped()) {
        const what = `${kind === 'window' ? 'window' : kind === 'text' ? 'text' : 'control'} "${subject}"`
        return `Stopped waiting after ${((Date.now() - started) / 1000).toFixed(1)}s: the screen has not changed for ${Math.round(stillMs / 1000)}s and ${what} ${gone ? 'is still there' : 'has not appeared'}. `
          + `The page has most likely finished — check the screenshot instead of waiting again; ${gone ? 'this text may be a permanent part of the page (a button or label), so it never disappears.' : 'it may be worded differently or never appear.'}`
      }
      if (Date.now() - started >= timeout) {
        const near = !gone && kind === 'target' && suggestions.length ? ` Controls there now: ${suggestions.map(name => `"${name.slice(0, 40)}"`).join(', ')}.` : ''
        throw new Error(`Timed out after ${Math.round(timeout / 1000)}s waiting for ${kind === 'window' ? 'window' : kind === 'text' ? 'text' : 'control'} "${subject}" to ${gone ? 'disappear' : 'appear'}.${near}`)
      }
      try {
        await sleep(POLL_MS, undefined, { signal: waitSignal })
      } catch (err) {
        if (wait?.controlStopped()) throw new Error(CONTROL_STOPPED_MESSAGE)
        if (wait?.skipped()) return skipMsg()
        if (signal.aborted) throw new Error('Cancelled.')
        throw err
      }
    }
  }

  /** Drain buffered physical user actions and format them in screenshot coordinates for the model. */
  async drainUserActionNotes(): Promise<string> {
    if (!this.settings().reportUserActions) return ''
    return this.formatUserActions(this.overlay.drainUserActions?.() ?? [])
  }

  /** Format physical user takeover actions into concise screenshot-coordinate context for the model. */
  private async formatUserActions(actions: readonly UserActionEvent[]): Promise<string> {
    if (actions.length === 0) return ''
    const lines = await this.userActionLines(actions)
    return `\nRecent user actions during takeover (screenshot coordinates):\n${lines.join('\n')}\nRespect what the user just did and adapt your plan accordingly (do not undo or overwrite their changes).`
  }

  /** One numbered line per physical user action, in screenshot coordinates. */
  async userActionLines(actions: readonly UserActionEvent[]): Promise<string[]> {
    const lines: string[] = []
    for (const [index, a] of actions.entries()) {
      const coord = a.x !== undefined && a.y !== undefined
        ? await this.toModel({ x: a.x, y: a.y }).then(p => ` at (${p.x}, ${p.y})${p.offscreen ? ' (other display)' : ''}`).catch(() => '')
        : ''
      const win = a.exe ? ` in ${a.exe}${a.title ? ` ("${a.title.slice(0, 50)}")` : ''}` : ''
      const target = a.password
        ? 'PasswordField'
        : a.role && a.name
          ? `${a.role} "${a.name}"`
          : a.name
            ? `"${a.name}"`
            : a.role ?? ''
      let desc: string
      if (a.kind === 'double_click') {
        desc = `Double-clicked${target ? ` ${target}` : ''}${coord}${win}`
      } else if (a.kind === 'click') {
        const verb = a.button === 'right' ? 'Right-clicked' : a.button === 'middle' ? 'Middle-clicked' : 'Left-clicked'
        desc = `${verb}${target ? ` ${target}` : ''}${coord}${win}`
      } else if (a.kind === 'scroll') {
        desc = `Scrolled ${a.direction ?? 'down'}${coord}${win}`
      } else {
        desc = `Typed${a.keys && a.keys > 1 ? ` (${a.keys} keys)` : ''}${target ? ` into ${target}` : ''}${win}`
      }
      lines.push(`${index + 1}. ${desc}`)
    }
    return lines
  }

  /** Compare the focused field with what was just typed (ValuePattern only; rich editors report 'sent'). */
  private async readBackTyped(text: string, helper: HelperLike = this.helper): Promise<{ verification: Verification; note: string }> {
    const field = await helper.call<{ readable?: boolean; value?: string; role?: string; name?: string } | null>('focused_value', { maxChars: Math.min(20000, text.length + 4000) }, 1500).catch(() => null)
    if (!field?.readable) return { verification: 'sent', note: '' }
    if (typedTextLanded(text, field.value ?? '')) return { verification: 'observed', note: ' Verified: the focused field contains it.' }
    const what = `${field.role || 'field'}${field.name ? ` "${field.name.slice(0, 40)}"` : ''}`
    return { verification: 'unconfirmed', note: ` Unconfirmed: the focused ${what} does not show the typed text (autocomplete, an input method or a different focus may have taken it). Check before continuing.` }
  }

  /** Run one action. Returns text plus an image for screenshot/zoom. */
  async run(input: ActionInput, call: CallContext): Promise<ActionOutcome> {
    if (call.signal.aborted) throw new Error('Cancelled.')
    await this.overlay.begin(call.agent, Computer.statusOf(input))
    const { action } = input
    const s = this.settings()
    const mode = this.mode(call.session)
    const quiet = mode === 'quiet' || mode === 'background'
    // In quiet / background modes the user keeps working: their typing and clicks are theirs, not an intervention.
    if (quiet) this.overlay.drainUserActions?.()
    const wasPaused = this.overlay.paused
    if (await this.overlay.yieldToUser(call.signal, s.pauseOnUserInput && INPUT.has(action) && !quiet) && INPUT.has(action)) {
      // The screen may have changed under the model's feet: re-plan from a fresh look.
      await this.overlay.begin(call.agent, Computer.statusOf(input))
      const drained = s.reportUserActions ? (this.overlay.drainUserActions?.() ?? []) : []
      const userNotes = await this.formatUserActions(drained)
      const feedback = this.overlay.takeFeedbackNote?.() ?? ''
      const why = feedback
        ? 'you waited while the user gave you feedback on the screen'
        : wasPaused
        ? 'the user paused computer use (Esc) and has now resumed'
        : drained.some(a => a.kind === 'click' || a.kind === 'double_click' || a.kind === 'scroll')
          ? 'the user took over with mouse/keyboard, so you waited until they finished'
          : 'the user was typing on the keyboard, so you were paused until they stopped'
      return {
        text: `Not done: ${why}. ${action} was NOT performed.${feedback ? ` ${feedback}` : ''}${userNotes}\nLook at the new screenshot and re-plan before acting.`,
        ...(call.vision ? { image: await this.screenshot() } : {}),
        skipped: true,
      }
    }
    // User clicked/scrolled/typed between steps (already finished > userIdleMs ago): still pause once and tell the model what the user did!
    if (!quiet && s.pauseOnUserInput && s.reportUserActions && INPUT.has(action) && this.overlay.hasUserActions?.()) {
      const drained = this.overlay.drainUserActions?.() ?? []
      const userNotes = await this.formatUserActions(drained)
      await this.overlay.status('检测到你刚操作了桌面，同步给 AI')
      return {
        text: `Not done: the user intervened on the desktop before this step. ${action} was NOT performed.${userNotes}\nLook at the new screenshot and re-plan before acting.`,
        ...(call.vision ? { image: await this.screenshot() } : {}),
        skipped: true,
      }
    }
    if (!quiet && s.pauseOnUserInput && INPUT.has(action)) {
      const changed = await this.foregroundChanged()
      // Clicking into the DeepSeek Harness card is the user reading the chat, not a new task.
      if (changed && !isHostWindow(changed) && !isTransientShell(changed)) {
        await this.overlay.status('检测到窗口切换，重新查看屏幕')
        const drained = s.reportUserActions ? (this.overlay.drainUserActions?.() ?? []) : []
        const userNotes = await this.formatUserActions(drained)
        const image = call.vision ? await this.screenshot() : undefined
        if (!image) this.seen = changed
        return {
          text: `Not done: since your last look the foreground window changed to ${changed.exe} ("${changed.title.slice(0, 60)}") without you acting, most likely the user opened it. ${action} was NOT performed.${userNotes}\nLook at the new screenshot and decide whether to continue there, switch back, or ask the user.`,
          ...(image ? { image } : {}),
          skipped: true,
        }
      }
    }
    const behind = this.leftBehind
    if (behind && action !== 'wait') this.leftBehind = undefined
    if (behind && !quiet && INPUT.has(action) && action !== 'ui_action') {
      const fg = await this.foreground().catch(() => undefined)
      if (behind.gone || !fg || fg.hwnd !== behind.win.hwnd) {
        const there = fg && !isHostWindow(fg) ? `${fg.exe} ("${fg.title.slice(0, 60)}")` : 'whatever window is there now'
        const what = behind.gone ? 'was closed' : 'is behind the window the user switched to'
        return {
          text: `Not done: ${action} was NOT performed. Your last wait reported that the window you were working in (${behind.win.exe} "${behind.win.title.slice(0, 60)}") ${what}, so this ${action} would land in ${there}. `
            + 'If that is really where you mean to act, look at the screenshot and repeat it; otherwise reopen or switch back to your window first, or ask the user.',
          ...(call.vision ? { image: await this.screenshot() } : {}),
          skipped: true,
        }
      }
    }
    // From here the agent itself may change the foreground; only a new look re-arms the check.
    if (INPUT.has(action)) this.seen = undefined
    if (quiet && MUTATING.has(action)) {
      const done = await this.quietAction(input, call)
      if (done) return done
      if (mode === 'background') {
        throw new Error(`NEEDS_FOREGROUND: ${action} cannot be done here without the user's mouse, keyboard or foreground window, and background mode forbids taking them.${this.quietNote} Try a background route first (target a named control or ui_action, click a field and type into it, or an app's own tool). If there is none, call request_access with foreground: true: the user is asked in DeepSeek Harness to let you use the foreground for this turn.`)
      }
      return this.borrow(call, () => this.perform(input, call))
    }
    return this.perform(input, call)
  }

  /**
   * Quiet mode, when a step has no background route: wait until the user's hands
   * are off the keyboard and mouse, bring the work window forward, act, then put
   * the user's window and pointer back.
   */
  private async borrow(call: CallContext, work: () => Promise<ActionOutcome>): Promise<ActionOutcome> {
    await this.overlay.yieldToUser(call.signal, true)
    const prev = await this.foreground().catch(() => undefined)
    const cursor = await this.cursor().catch(() => undefined)
    const target = await this.workWindow()
    if (target && prev?.hwnd !== target.hwnd) {
      await this.overlay.status('借用前台片刻，马上还给你')
      const result = await this.focus(target).catch(() => undefined)
      if (result?.focused) await sleep(80, undefined, { signal: call.signal })
    }
    let outcome: ActionOutcome
    try {
      outcome = await work()
    } finally {
      await sleep(120)
      const now = await this.foreground().catch(() => undefined)
      // A dialog or window the step opened is where the agent goes on working.
      if (now && now.hwnd !== prev?.hwnd && now.hwnd !== target?.hwnd && !isHostWindow(now) && !isTransientShell(now)) this.setWork(now)
      else if (!target && now && !isHostWindow(now)) this.setWork(now)
      if (cursor) await this.helper.call('move', { ...cursor }).catch(() => undefined)
      if (prev && now?.hwnd !== prev.hwnd) await this.focus(prev).catch(() => undefined)
    }
    return { ...outcome, text: `${outcome.text} (Borrowed the foreground for this step, then gave it back to the user.)` }
  }

  /** The window a background action at `p` goes to: the work window if `p` is in it, else the window there. */
  private async quietWindowAt(p: Point): Promise<WindowInfo | undefined> {
    const work = await this.workWindow()
    if (work && !work.minimized && contains(work, p)) return work
    const hit = await this.windowAt(p)
    return hit && !isHostWindow(hit) && !isTransientShell(hit) ? hit : undefined
  }

  /**
   * Quiet / background modes: do the action inside its window through UI
   * Automation (or the control's own messages), leaving the user's foreground,
   * pointer and keyboard alone. Undefined when it has no background route.
   */
  private async quietAction(input: ActionInput, call: CallContext): Promise<ActionOutcome | undefined> {
    this.quietNote = ''
    const before = await this.foreground().catch(() => undefined)
    const outcome = await this.quietRoute(input, call)
    if (outcome) await this.keepForeground(before)
    return outcome
  }

  /**
   * Some controls activate their window when pressed through UI Automation
   * (Win32 buttons click themselves with a simulated mouse press). Give the
   * user's window back; a dialog the step opened becomes the work window.
   */
  private async keepForeground(before: WindowInfo | undefined): Promise<void> {
    if (!before) return
    const now = await this.foreground().catch(() => undefined)
    if (!now || now.hwnd === before.hwnd || isTransientShell(now)) return
    const work = this.work
    if (isHostWindow(now) || (work && now.pid !== work.pid)) return
    // Only a new top-level window (a dialog) takes over; a control of the work window reported as the foreground does not.
    if (work && now.hwnd !== work.hwnd) {
      const rows = await this.windows().catch(() => [] as WindowInfo[])
      const top = Array.isArray(rows) ? rows.find(win => win.hwnd === now.hwnd) : undefined
      if (top && top.width >= 120 && top.height >= 60) this.setWork(top)
    }
    await this.focus(before).catch(() => undefined)
  }

  /** Why the last action had no background route, for the NEEDS_FOREGROUND message. */
  private quietNote = ''

  /**
   * A Chromium-based window (browsers, Electron apps) that is fully covered
   * pauses its page: input sent in the background would wait until it shows.
   */
  private async pausedWhenCovered(win: WindowInfo): Promise<boolean> {
    if (!win.className?.startsWith('Chrome_WidgetWin')) return false
    const r = await this.helper.call<{ occluded?: boolean } | null>('occluded', { hwnd: win.hwnd }, 3000).catch(() => null)
    if (r?.occluded !== true) return false
    this.quietNote = ` ${win.exe} is Chromium-based and fully covered by other windows, so it pauses its page and background input would only run once it shows.`
    return true
  }

  private async quietRoute(input: ActionInput, call: CallContext): Promise<ActionOutcome | undefined> {
    const { action } = input
    const s = this.settings()
    type BgResult = { performed?: boolean; mechanism?: string; role?: string; name?: string; verified?: boolean; editable?: boolean; foregroundAwayMs?: number; foregroundTakenMs?: number } | null
    const bg = (args: Record<string, unknown>): Promise<BgResult> => this.helper.call<BgResult>('act_bg', args, 8000)
    const desc = (r: BgResult, fallback: string): string => r?.name ? `${r.role || 'control'} "${r.name.slice(0, 50)}"` : (r?.role || fallback)
    const where = async (input: ActionInput): Promise<{ win: WindowInfo; args: Record<string, unknown>; point: Point; label: string; named: boolean; password: boolean } | undefined> => {
      const { point, label, named } = await this.aim(input, call)
      if (named) {
        await this.guardNoGo(named.point)
        await this.assertAllowed(call, named.window, 'act on')
        if (await this.pausedWhenCovered(named.window)) return undefined
        const args = named.element.runtimeId ? { runtimeId: named.element.runtimeId } : { x: named.point.x, y: named.point.y }
        return { win: named.window, args: { hwnd: named.element.windowHwnd ?? named.window.hwnd, ...args }, point: named.point, label, named: true, password: named.element.password === true }
      }
      if (!point) return undefined
      await this.guardNoGo(point)
      const win = await this.quietWindowAt(point)
      if (!win || await this.pausedWhenCovered(win)) return undefined
      this.checkWebContent(await this.assertAllowed(call, win, 'act on'), point)
      return { win, args: { hwnd: win.hwnd, x: point.x, y: point.y }, point, label, named: false, password: false }
    }
    switch (action) {
      case 'left_click': {
        if (parseModifiers(input.modifiers ?? input.text).length > 0) return undefined
        const at = await where(input)
        if (!at) return undefined
        const prefer = !at.named ? this.backendStats.preferredBgClick(at.win.exe) : undefined
        const t0 = Date.now()
        const r = await bg({ ...at.args, action: 'click', ...(prefer ? { prefer } : {}) })
        const latencyMs = Date.now() - t0
        const fgAwayMs = r?.foregroundAwayMs ?? r?.foregroundTakenMs
        this.backendStats.record({
          app: at.win.exe,
          controlType: r?.role,
          action: 'click',
          backend: mechanismToBackend(r?.mechanism, prefer === 'post_click' ? 'post_click' : 'uia'),
          ok: r?.performed === true,
          latencyMs,
          ...(fgAwayMs !== undefined ? { fgAwayMs } : {}),
        })
        if (r?.performed !== true) return undefined
        this.setWork(at.win)
        this.noteClick(at.point, undefined, 'uia', { session: call.session, hwnd: at.win.hwnd, ...(r.name ? { name: r.name } : {}) })
        if (r.editable) {
          this.field = { hwnd: Number(at.args.hwnd), x: at.point.x, y: at.point.y, ...(typeof at.args.runtimeId === 'string' ? { runtimeId: at.args.runtimeId } : {}) }
          return { text: r.mechanism === 'post_click'
            ? `Clicked into ${desc(r, 'text field')}${at.label} in the background; type now goes into it.`
            : `Picked ${desc(r, 'text field')}${at.label} for typing, in the background (nothing was clicked; type now goes into it).` }
        }
        return { text: `Clicked ${desc(r, 'control')}${at.label} in the background (${r.mechanism}); the user's foreground and pointer were not touched.` }
      }
      case 'type': {
        const text = input.text ?? ''
        if (text === '') throw new Error('type needs text.')
        let args: Record<string, unknown> | undefined
        let win: WindowInfo | undefined
        if (input.target || input.coordinate) {
          const at = await where(input)
          if (!at) return undefined
          if (s.protectPasswords && at.password) throw new Error('Refused to type into a password field. Circle the field for the user with show_user (wait: true) so they type it themselves, then continue.')
          args = at.args
          win = at.win
        } else if (this.field) {
          const work = await this.workWindow()
          if (!work || await this.pausedWhenCovered(work)) return undefined
          await this.assertAllowed(call, work, 'type into')
          await this.guardNoGo({ x: this.field.x, y: this.field.y })
          args = { hwnd: this.field.hwnd, ...(this.field.runtimeId ? { runtimeId: this.field.runtimeId } : { x: this.field.x, y: this.field.y }) }
          win = work
        }
        if (!args) return undefined
        const t0 = Date.now()
        const r = await bg({ ...args, action: 'type', text, replace: input.replace === true })
        const latencyMs = Date.now() - t0
        const fgAwayMs = r?.foregroundAwayMs ?? r?.foregroundTakenMs
        if (win) {
          this.backendStats.record({
            app: win.exe,
            controlType: r?.role,
            action: 'type',
            backend: mechanismToBackend(r?.mechanism, 'uia'),
            ok: r?.performed === true && r?.verified !== false,
            latencyMs,
            ...(fgAwayMs !== undefined ? { fgAwayMs } : {}),
          })
        }
        if (r?.performed !== true) return undefined
        if (win) this.setWork(win)
        const check = r.verified === false ? ' (could not read the text back: check the screenshot)' : ''
        return {
          text: `Typed ${text.length} characters into ${desc(r, 'the field')} in the background${input.replace === true ? ' (replaced existing text)' : ''}.${check}`,
          ...(r.verified === undefined ? {} : { verification: r.verified ? 'verified' as Verification : 'unverified' as Verification }),
        }
      }
      case 'scroll': {
        const { point } = await this.aim(input, call)
        const work = await this.workWindow()
        const p = point ?? (work ? { x: Math.round(work.x + work.width / 2), y: Math.round(work.y + work.height / 2) } : undefined)
        if (!p) return undefined
        await this.guardNoGo(p)
        const win = await this.quietWindowAt(p)
        if (!win || await this.pausedWhenCovered(win)) return undefined
        await this.assertAllowed(call, win, 'scroll')
        const amount = Math.max(1, Math.min(30, Math.round(input.scroll_amount ?? 3)))
        const direction = input.scroll_direction ?? 'down'
        const dy = direction === 'down' ? amount : direction === 'up' ? -amount : 0
        const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0
        const t0 = Date.now()
        const r = await bg({ hwnd: win.hwnd, x: p.x, y: p.y, action: 'scroll', dx, dy })
        const latencyMs = Date.now() - t0
        this.backendStats.record({
          app: win.exe,
          controlType: r?.role,
          action: 'scroll',
          backend: mechanismToBackend(r?.mechanism, 'wheel_message'),
          ok: r?.performed === true,
          latencyMs,
        })
        if (r?.performed !== true) return undefined
        this.setWork(win)
        return { text: `Scrolled ${direction} ${amount} in the background (${r.mechanism}).` }
      }
      case 'ui_action': {
        if (typeof input.target !== 'string' || input.target.trim() === '') return undefined
        const op: UiSemanticOperation = input.operation ?? 'invoke'
        if (op === 'focus') return undefined
        const named = await this.locate(input.target, call.signal, TARGET_WAIT_MS, call.session)
        const { window, element, point } = named
        if (!element.runtimeId || await this.pausedWhenCovered(window)) return undefined
        await this.guardNoGo(point)
        await this.assertAllowed(call, window, 'act on')
        if (op === 'set_value' && s.protectPasswords && element.password) throw new Error('Refused to set value on a password field. Circle the field for the user with show_user (wait: true) so they type it themselves, then continue.')
        const res = await this.helper.call<{ performed?: boolean; changed?: boolean; verified?: boolean } | null>('act', {
          hwnd: element.windowHwnd ?? window.hwnd, pid: window.pid, ...point, runtimeId: element.runtimeId, action: op, background: true,
          ...(op === 'set_checked' ? { checked: input.checked !== false } : {}),
          ...(op === 'set_value' ? { value: input.value ?? input.text ?? '' } : {}),
        }, 6000)
        if (res?.performed !== true) return undefined
        this.setWork(window)
        const suffix = res.verified === false ? ' (unverified: look at the screenshot)' : ''
        return { text: `${op} on ${element.role} "${element.name.slice(0, 50)}" done in the background.${suffix}`, ...(res.verified === undefined ? {} : { verified: res.verified }) }
      }
      default:
        return undefined
    }
  }

  private async perform(input: ActionInput, call: CallContext): Promise<ActionOutcome> {
    const { action } = input
    const s = this.settings()
    const report = s.reportUserActions && !this.isQuiet(call.session)
    if (KEYBOARD.has(action)) await this.refocusFromHost()
    if (!LOOK_ONLY.has(action)) this.overlay.breakWaitChain?.()
    try {
    switch (action) {
      case 'screenshot': {
        const drained = report ? (this.overlay.drainUserActions?.() ?? []) : []
        const userNotes = await this.formatUserActions(drained)
        const shot = await this.takeScreenshot({ force: input.force === true || drained.length > 0, ...(input.detail ? { detail: input.detail } : {}) })
        if (shot === 'unchanged') {
          return { text: `Screenshot unchanged for display ${this.currentIndex}: the screen looks identical to your previous screenshot (pass force: true to capture anyway).${userNotes}` }
        }
        const detailNote = input.detail === 'low' ? ` (low detail — coordinates are in ${shot.width}x${shot.height} space until the next standard screenshot)` : ''
        return { text: `Screenshot ${shot.width}x${shot.height} of display ${this.currentIndex}.${detailNote}${userNotes}`, image: shot }
      }
      case 'zoom': {
        const shot = await this.zoom(input.region, { force: input.force === true, ...(input.detail ? { detail: input.detail } : {}) })
        if (shot === 'unchanged') {
          return { text: `Zoomed view of region [${(input.region ?? []).join(', ')}] is unchanged from your previous zoom of this region (pass force: true to capture anyway).` }
        }
        return { text: `Zoomed view of region [${(input.region ?? []).join(', ')}] at ${shot.width}x${shot.height}. The top/left tick ruler shows exact full-screenshot coordinates you can pass directly to click (do NOT use zoomed image pixel offsets).`, image: shot }
      }
      case 'cursor_position': {
        const p = await this.toModel(await this.cursor())
        return { text: `Cursor at (${p.x}, ${p.y})${p.offscreen ? ' — on another display' : ''}.` }
      }
      case 'wait': {
        // Up to `duration`, but done as soon as the screen has been still for a
        // moment or the user clicks "跳过等待" on the floating card.
        const wait = this.overlay.beginWait?.(call.signal, 'screen')
        try {
          if (wait?.ready) await wait.ready
          if (input.until) return { text: await this.waitUntil(input, call.signal, wait) }
          const seconds = Math.min(30, Math.max(0, Number(input.duration ?? 1) || 0))
          const watched = await this.watchedWindow()
          const res = await this.waitForQuiet(seconds * 1000, call.signal, wait)
          const gone = await this.goneNote(watched)
          this.leftBehind = gone && watched ? { win: watched, gone: true } : undefined
          if (gone) return { text: `Waited ${(res.ms / 1000).toFixed(1)}s.${gone}` }
          const moved = await this.focusNote(watched)
          if (moved && watched) this.leftBehind = { win: watched, gone: false }
          const said = (text: string): { text: string } => ({ text: text + moved })
          if (res.skipped) {
            return said(`Wait skipped early by the user after ${(res.ms / 1000).toFixed(1)}s — inspect the new screenshot and continue now.`)
          }
          if (res.checkpoint === true && res.changed === true) {
            return said(`Waited ${(res.ms / 1000).toFixed(1)}s (screen updated — progress checkpoint while still changing; act now if ready, or wait again if still loading).`)
          }
          if (res.checkpoint === true && res.changed === false) {
            return said(`Waited ${(res.ms / 1000).toFixed(1)}s (no major visual change yet — check the screenshot; act if already ready, or wait again).`)
          }
          if (res.changed === true && res.ms < seconds * 1000 - 200) {
            return said(`Waited ${(res.ms / 1000).toFixed(1)}s (screen updated and settled).`)
          }
          if (res.changed === false && seconds >= 4) {
            return said(`Waited ${seconds}s (no major visual change detected).`)
          }
          return said(res.ms < seconds * 1000 - 200 ? `Waited ${(res.ms / 1000).toFixed(1)}s (the screen settled early).` : `Waited ${seconds}s.`)
        } finally {
          wait?.done()
        }
      }
      case 'mouse_move': {
        const { point: p, label } = await this.aim(input, call)
        if (!p) throw new Error('mouse_move needs coordinate or target.')
        const hitWin = await this.windowAt(p).catch(() => undefined)
        const h = await this.helperFor(call, hitWin, 'move mouse over', false)
        await h.call('move', { ...p })
        return { text: `Moved the mouse${label.replace(/^ (at|on)/, ' to')}.` }
      }
      case 'left_click': case 'right_click': case 'middle_click': case 'double_click': case 'triple_click': {
        const { point, label, named } = await this.aim(input, call)
        let p = point
        const hitWin = !named ? await this.checkPointer(call, p, 'click') : undefined
        const targetWin = named?.window ?? hitWin
        const h = await this.helperFor(call, targetWin, 'click')
        const button = action === 'right_click' ? 'right' : action === 'middle_click' ? 'middle' : 'left'
        const count = action === 'double_click' ? 2 : action === 'triple_click' ? 3 : 1
        // Anthropic's schema passes click modifiers in `text`.
        const modifiers = parseModifiers(input.modifiers ?? input.text)
        const clickHwnd = named?.window.hwnd ?? hitWin?.hwnd
        let pointedControl = ''
        const retryAfterUia = action === 'left_click' && modifiers.length === 0 && this.hadRecentUiaClickAt(p, call.session, clickHwnd)
        if (action === 'left_click' && named && modifiers.length === 0 && !retryAfterUia) {
          const semantic = named.element.role === 'Edit' || named.element.editable ? 'focus' : 'invoke'
          if (await this.semanticAction(call, named, semantic)) {
            this.noteClick(p, undefined, 'uia', { session: call.session, hwnd: named.window.hwnd, name: named.element.name })
            return { text: `${semantic === 'focus' ? 'Focused' : 'Invoked'}${label}.` }
          }
        }
        // Element-first background semantic click for plain coordinate left-clicks:
        // triggers native buttons/checkboxes/tabs without moving the user's real pointer.
        // Uses strict tri-state semantics (performed / not_performed / uncertain): only
        // explicit `ok: false` without `uncertain` falls back to physical click, so a slow
        // Invoke() that opened a modal dialog never double-clicks a submit button.
        // If the model explicitly retries the exact same spot in the same session/window
        // after a prior UIA invoke (e.g. Qt/WeChat/Electron controls whose InvokePattern is
        // a no-op — excluding destructive/submit buttons), upgrade to a real physical click.
        const skipUiaAdaptive = this.backendStats.shouldSkipUiaPointClick(hitWin?.exe)
        if (action === 'left_click' && !named && p && modifiers.length === 0 && s.uiaPointClick && !retryAfterUia && !skipUiaAdaptive) {
          let hit: { ok?: boolean; uncertain?: boolean; reason?: string; mechanism?: string; role?: string; name?: string } | null = null
          let uncertainReason: string | undefined
          const t0 = Date.now()
          try {
            hit = await h.call<{ ok?: boolean; uncertain?: boolean; reason?: string; mechanism?: string; role?: string; name?: string } | null>('ui_point_click', {
              x: p.x, y: p.y, ...(hitWin ? { hwnd: hitWin.hwnd } : {}),
            }, 2000)
          } catch (error) {
            uncertainReason = error instanceof Error ? error.message : String(error)
          }
          const latencyMs = Date.now() - t0
          if (hitWin) {
            this.backendStats.record({
              app: hitWin.exe,
              controlType: hit?.role,
              action: 'click',
              backend: 'uia',
              ok: hit?.ok === true,
              latencyMs,
            })
          }
          if (hit?.ok === true) {
            this.invalidateMarks()
            const repeat = this.noteClick(p, undefined, 'uia', { session: call.session, ...(hitWin ? { hwnd: hitWin.hwnd } : {}), ...(hit.name ? { name: hit.name } : {}) })
            const repeatHint = repeat >= 3 ? ` (same spot clicked ${repeat} times — screenshot before clicking again)` : ''
            const desc = hit.name ? `${hit.role || 'control'} "${hit.name.slice(0, 40)}"` : (hit.role || 'control')
            return { text: `Invoked ${desc}${label} in background (${hit.mechanism || 'uia'}).${repeatHint}` }
          }
          if (uncertainReason !== undefined || hit?.uncertain === true || (hit !== null && typeof hit === 'object' && hit.ok !== false)) {
            this.invalidateMarks()
            const why = uncertainReason ?? hit?.reason ?? 'background semantic click did not confirm completion'
            return {
              text: `Uncertain: background semantic click${label} did not confirm whether it executed (${why}). Physical click was NOT performed to avoid double-triggering; inspect the new screenshot before retrying.`,
              ...(call.vision ? { image: await this.screenshot() } : {}),
              skipped: true,
            }
          }
          if (hit?.role) {
            const name = hit.name?.replace(/\s+/g, ' ').trim().slice(0, 60)
            pointedControl = ` UIA at that point before the click: ${hit.role}${name ? ` "${name}"` : ''}.`
          }
        }
        if (named) p = await this.namedClickPoint(call, input.target!, named)
        let snapNote = ''
        if (!named && p && input.coordinate && hitWin && !this.isQuiet(call.session)) {
          const label = typeof input.label === 'string' ? input.label.trim() : ''
          const aimed = label ? await this.aimAtLabel(h, p, label, hitWin) : undefined
          if (aimed) { p = aimed.point; snapNote = aimed.note }
          else {
            const snapped = await this.snapToSmall(h, p, input.coordinate, hitWin)
            if (snapped) { p = snapped.point; snapNote = snapped.note }
          }
        }
        const labelCoord = input.coordinate && !snapNote
          ? { labelX: Math.round(input.coordinate[0]!), labelY: Math.round(input.coordinate[1]!) }
          : p ? await this.toModel(p).then(m => ({ labelX: m.x, labelY: m.y })) : {}
        const tClick = Date.now()
        const clickScope = `${call.session}#${this.turnEpochs.get(call.session) ?? 0}`
        const clickRes = await h.call<ClickResult | null>('click', {
          ...(p ?? {}),
          ...labelCoord,
          button,
          count,
          modifiers,
          scope: clickScope,
          ...(s.restorePointer ? { restorePointer: true } : {}),
        }, CLICK_TIMEOUT_MS)
        if (targetWin) {
          this.backendStats.record({
            app: targetWin.exe,
            controlType: named?.element.role,
            action: 'click',
            backend: 'physical',
            ok: true,
            latencyMs: Date.now() - tClick,
          })
        }
        const clickedAt = p ?? (typeof clickRes?.x === 'number' && typeof clickRes?.y === 'number' ? { x: clickRes.x, y: clickRes.y } : undefined)
        const repeat = this.noteClick(clickedAt, clickRes?.repeat, 'physical', { session: call.session, ...(clickHwnd !== undefined ? { hwnd: clickHwnd } : {}) })
        const repeatHint = repeat >= 3 ? ` (same spot clicked ${repeat} times — screenshot before clicking again)` : ''
        const fallbackNote = retryAfterUia ? ' (physical click after prior UIA invoke at same spot)' : ''
        return { text: `${action.replace('_', ' ')}${label}${modifiers.length ? ` holding ${input.modifiers ?? input.text}` : ''}.${snapNote}${pointedControl}${fallbackNote}${repeatHint}` }
      }
      case 'left_click_drag': {
        const from = await this.point(input.start_coordinate, 'start_coordinate')
        const to = await this.point(input.coordinate)
        const fromWin = await this.checkPointer(call, from, 'drag in')
        const toWin = this.settings().harnessUrl ? await this.checkPointer(call, to, 'drag to') : (await this.guardNoGo(to), await this.windowAt(to).catch(() => undefined))
        const h = await this.helperFor(call, fromWin?.elevated ? fromWin : toWin, 'drag in')
        const closed = fromWin ? await this.closePopupsOutside(h, fromWin, from, call.signal) : 0
        await h.call('drag', { x1: from.x, y1: from.y, x2: to.x, y2: to.y, button: 'left' })
        const note = closed > 0 ? ' (an open menu or flyout was closed with Esc first, so the drag reached the page instead of only dismissing it)' : ''
        return { text: `Dragged from (${input.start_coordinate!.join(', ')}) to (${input.coordinate!.join(', ')}).${note}` }
      }
      case 'left_mouse_down': case 'left_mouse_up': {
        const p = input.coordinate ? await this.point(input.coordinate) : undefined
        let win: WindowInfo | undefined
        if (action === 'left_mouse_down') {
          await this.guardNoGo(p ?? await this.cursor())
          win = await this.windowAt(p ?? await this.cursor())
          if (win && this.overlay.isRememberedWebWindow(win))
            throw new Error('Use a single drag action within the work page instead of holding the mouse button in this browser window.')
          await this.assertAllowed(call, win, 'press the mouse in')
        } else {
          win = await this.windowAt(p ?? await this.cursor()).catch(() => undefined)
        }
        const h = await this.helperFor(call, win, action === 'left_mouse_down' ? 'press the mouse in' : 'release the mouse in')
        await h.call('button', { ...(p ?? {}), button: 'left', up: action === 'left_mouse_up' })
        this.heldButton = action === 'left_mouse_down'
        return { text: `Left button ${action === 'left_mouse_down' ? 'down' : 'up'}.` }
      }
      case 'scroll': {
        const { point: p } = await this.aim(input, call)
        const hitWin = await this.checkPointer(call, p, 'scroll')
        const h = await this.helperFor(call, hitWin, 'scroll')
        const amount = Math.max(1, Math.min(30, Math.round(input.scroll_amount ?? 3)))
        const direction = input.scroll_direction ?? 'down'
        const dy = direction === 'down' ? amount : direction === 'up' ? -amount : 0
        const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0
        await h.call('scroll', { ...(p ?? {}), dx, dy, modifiers: parseModifiers(input.modifiers) }, CLICK_TIMEOUT_MS)
        return { text: `Scrolled ${direction} ${amount}.` }
      }
      case 'type': {
        const text = input.text ?? ''
        if (text === '') throw new Error('type needs text.')
        let into = ''
        if (input.target || input.coordinate) {
          // Click the field first: that is what gives it the keyboard.
          const { point, label, named } = await this.aim(input, call)
          if (s.protectPasswords && named?.element.password) {
            throw new Error(`Refused to type into password field "${named.element.name || 'password'}". Circle the field for the user with show_user (wait: true) so they type it themselves, then continue.`)
          }
          let p = point
          const focused = named && await this.semanticAction(call, named, 'focus')
          if (!focused) {
            let clickWin: WindowInfo | undefined = named?.window
            if (named) p = await this.namedClickPoint(call, input.target!, named)
            else clickWin = await this.checkPointer(call, p, 'click')
            const ch = await this.helperFor(call, clickWin, 'click')
            await ch.call('click', { ...(p ?? {}), button: 'left', count: 1, modifiers: [] }, CLICK_TIMEOUT_MS)
          }
          await sleep(120, undefined, { signal: call.signal })
          if (named) await this.checkNamed(call, named.window)
          into = ` (${focused ? 'focused' : 'clicked'}${label} first)`
        }
        const kbWin = await this.checkKeyboard(call, 'type into')
        const h = await this.helperFor(call, kbWin, 'type into')
        if (s.protectPasswords) {
          const pwd = await h.call<{ password?: boolean; name?: string } | null>('password_focus', {}, 1500).catch(() => null)
          if (pwd?.password) {
            throw new Error(`Refused to type into a password input${pwd.name ? ` ("${pwd.name.slice(0, 40)}")` : ''}. Circle the field for the user with show_user (wait: true) so they type it themselves, then continue.`)
          }
        }
        if (input.replace === true) {
          await this.sendKeys(call, parseKeys('ctrl+a'))
          await sleep(50, undefined, { signal: call.signal })
        }
        const entered = `${await this.enterText(text, call, h)}${input.replace === true ? ' (replaced existing text)' : ''}${into}`
        const check = await this.readBackTyped(text, h)
        return { text: `${entered}${check.note}`, verification: check.verification }
      }
      case 'key': {
        const combos = parseKeys(input.text ?? '')
        await this.sendKeys(call, combos)
        return { text: `Pressed ${input.text}.` }
      }
      case 'hold_key': {
        const combos = parseKeys(input.text ?? '')
        const seconds = Math.min(10, Math.max(0.05, input.duration ?? 0.5))
        await this.sendKeys(call, combos, Math.round(seconds * 1000))
        return { text: `Held ${input.text} for ${seconds}s.` }
      }
      case 'ui_action': {
        if (typeof input.target !== 'string' || input.target.trim() === '') {
          throw new Error('ui_action requires target (e.g. "checkbox:自动保存", "id:AutoSave", or "#2").')
        }
        const op: UiSemanticOperation = input.operation ?? 'invoke'
        const named = await this.locate(input.target, call.signal)
        const { window, element, point } = named
        await this.checkNamedPoint(call, point, window, element)
        if (!element.runtimeId) {
          throw new Error(`Control "${element.name}" has no UIA runtimeId for ui_action "${op}". Use coordinate or left_click instead.`)
        }
        if (op === 'set_value' && this.settings().protectPasswords && element.password) {
          throw new Error(`Refused to set value on password field "${element.name.slice(0, 40)}". Circle the field for the user with show_user (wait: true) so they type it themselves, then continue.`)
        }
        const h = await this.helperFor(call, window, op)
        const desiredChecked = input.checked !== false
        const desiredValue = input.value ?? input.text ?? ''
        const res = await h.call<{
          performed?: boolean
          changed?: boolean
          checked?: boolean
          toggleState?: string
          state?: string
          selected?: boolean
          verified?: boolean
          actualLength?: number
        } | null>('act', {
          hwnd: window.hwnd,
          pid: window.pid,
          ...point,
          runtimeId: element.runtimeId,
          action: op,
          ...(op === 'set_checked' ? { checked: desiredChecked } : {}),
          ...(op === 'set_value' ? { value: desiredValue } : {}),
        }, 4000)
        if (res?.performed !== true) {
          throw new Error(`UI Automation could not perform "${op}" on ${element.role} "${element.name.slice(0, 50)}" (control may not support this pattern).`)
        }
        const desc = `${element.role} "${element.name.slice(0, 50)}"`
        const verified = res.verified === true
        if (op === 'set_checked') {
          const actualState = res.toggleState ?? (res.checked === true ? 'On' : res.checked === false ? 'Off' : desiredChecked ? 'On' : 'Off')
          const suffix = res.verified === false ? ` (unverified: actual state is ${actualState})` : ''
          return { text: `${res.changed === false ? 'Already' : 'Set'} ${desiredChecked ? 'checked' : 'unchecked'} on ${desc}.${suffix}`, verified }
        }
        if (op === 'expand' || op === 'collapse') {
          const suffix = res.verified === false ? ` (unverified: actual state is ${res.state ?? 'unknown'})` : ''
          return { text: `${res.changed === false ? 'Already ' : ''}${op === 'expand' ? 'Expanded' : 'Collapsed'} ${desc}.${suffix}`, verified }
        }
        if (op === 'select') {
          const suffix = res.verified === false ? ' (unverified: control did not report IsSelected=true)' : ''
          return { text: `${res.changed === false ? 'Already selected' : 'Selected'} ${desc}.${suffix}`, verified }
        }
        if (op === 'set_value') {
          const suffix = res.verified === false ? ` (unverified: read back ${res.actualLength ?? 0} chars)` : ''
          return { text: `Set value (${desiredValue.length} chars) on ${desc} via UIA ValuePattern.${suffix}`, verified }
        }
        return { text: `${op === 'focus' ? 'Focused' : 'Invoked'} ${desc}.`, ...(op === 'focus' ? { verified: true } : {}) }
      }
      default:
        throw new Error(`Unknown action: ${String(action)}`)
    }
    } finally {
      if (INPUT.has(action)) this.invalidateMarks()
    }
  }

  /**
   * Enter text the way the settings ask. Long text is pasted (literally: typing
   * Markdown key by key trips editors' auto-formatting); in stream mode block
   * by block so the user watches it appear. Between pieces the user can pause
   * (Esc / typing); if another window comes to the front meanwhile, stop.
   */
  private async enterText(text: string, call: CallContext, helper: HelperLike = this.helper): Promise<string> {
    const s = this.settings()
    const mode = s.typingMode
    const quiet = this.isQuiet(call.session)
    const preview = text.length > 18 ? `“${text.slice(0, 18)}…”` : `“${text}”`
    this.overlay.beginTyping?.(preview)
    try {
      // When the user is not watching (quiet / background mode), take the fastest path.
      if ((mode === 'paste' || (quiet && mode !== 'type')) && text.length > PASTE_OVER) {
        await helper.call('paste', { text, restore: true })
        return `Typed ${text.length} characters (pasted).`
      }
      if (mode === 'stream' && text.length > PASTE_OVER) {
        const blocks = splitBlocks(text)
        await helper.call('clipboard_hold')
        try {
          await this.pieces(blocks, call, async (block, i) => {
            this.overlay.beginTyping?.(`${i + 1}/${blocks.length} 段 · ${preview}`)
            await this.overlay.status(`输入中 ${i + 1}/${blocks.length}`)
            await helper.call('paste', { text: block, restore: false, waitMs: 220 })
          })
        } finally {
          await helper.call('clipboard_release').catch(() => {})
        }
        return `Typed ${text.length} characters (streamed in ${blocks.length} blocks).`
      }
      const delay = mode === 'paste' || (quiet && mode !== 'type') ? 0 : (s.workMode === 'collab' ? 18 : CHAR_DELAY_MS)
      const parts = typingPieces(text)
      let done = 0
      const total = Array.from(text).length
      await this.pieces(parts, call, async part => {
        if (parts.length > 1) this.overlay.beginTyping?.(`${done}/${total} 字 · ${preview}`)
        await helper.call('type', { text: part, charDelay: delay }, 120_000)
        done += Array.from(part).length
      })
      return `Typed ${text.length} characters.`
    } finally {
      this.overlay.endTyping?.()
    }
  }

  /** Run `step` per piece; between pieces yield to the user and make sure the target window is still in front. */
  private async pieces(items: readonly string[], call: CallContext, step: (item: string, index: number) => Promise<void>): Promise<void> {
    const target = await this.foreground().catch(() => undefined)
    let done = 0
    for (const [index, item] of items.entries()) {
      if (call.signal.aborted) throw new Error('Cancelled.')
      if (index > 0 && await this.overlay.yieldToUser(call.signal, this.settings().pauseOnUserInput)) {
        const now = await this.foreground().catch(() => undefined)
        if (target && now && now.hwnd !== target.hwnd) {
          throw new Error(`Stopped after ${done} of ${items.join('').length} characters: the user paused and ${now.exe} is now in front. Check the screen and continue from where the text stops.`)
        }
      }
      if (index > 0 && target && this.overlay.isRememberedWebWindow(target)) await this.checkKeyboard(call, 'type into')
      await step(item, index)
      done += item.length
    }
  }

  /** Release a mouse button left down by an aborted run. */
  async releaseHeld(): Promise<void> {
    if (!this.heldButton) return
    this.heldButton = false
    await this.helper.call('button', { button: 'left', up: true }).catch(() => {})
  }

  /**
   * After a mutating action: wait for the screen to settle, then capture
   * (vision models only). A wait already waited, so it is captured at once:
   * "wait, then look" should be one step, not two.
   */
  async after(inputs: readonly ActionInput[], call: CallContext, detail?: ScreenshotDetail, forceScreenshot = false): Promise<Shot | 'unchanged' | undefined> {
    const s = this.settings()
    if ((!s.autoScreenshot && !forceScreenshot) || !call.vision) return undefined
    const mutating = inputs.some(input => MUTATING.has(input.action))
    if (!forceScreenshot && !mutating && !inputs.some(input => input.action === 'wait')) return undefined
    const t0 = Date.now()
    if (mutating) await this.settle(call.signal)
    const settleMs = Date.now() - t0
    const t1 = Date.now()
    const shot = await this.freshShot(detail ?? inputs.at(-1)?.detail)
    const shotMs = Date.now() - t1
    if (shot === 'unchanged' && inputs.length === 1 && inputs[0]!.action === 'left_click') {
      this.backendStats.markLastNoEffect()
    }
    this.phaseSamples.push({ settleMs, shotMs })
    if (this.phaseSamples.length > 40) this.phaseSamples.shift()
    return shot
  }

  // ------------------------------------------------------------- windows

  /** Bring a window forward and verify it is the foreground window. */
  async focus(win: WindowInfo, call?: CallContext): Promise<WindowInfo & { focused: boolean }> {
    const h = call ? await this.helperFor(call, win, 'focus', false) : this.helper
    return h.call<WindowInfo & { focused: boolean }>('focus', { hwnd: win.hwnd })
  }

  /** Window rectangle in screenshot coordinates, for listings. */
  async windowBox(win: WindowInfo): Promise<string> {
    const a = await this.toModel({ x: win.x, y: win.y })
    const b = await this.toModel({ x: win.x + win.width, y: win.y + win.height })
    return `(${a.x}, ${a.y})-(${b.x}, ${b.y})${a.offscreen && b.offscreen ? ' other display' : ''}`
  }

  // ------------------------------------------------------- collaboration

  /**
   * The user's marks as the model should see them: a fresh full screenshot of
   * the current display with the strokes painted in (it becomes the model's
   * latest view), each stroke's box in its coordinates, and the text inside.
   */
  async sketchView(strokes: readonly (readonly number[])[], noGo: readonly number[] = []): Promise<{ shot: Shot; circles: SketchCircle[] }> {
    await this.refreshDisplays()
    const display = await this.display()
    const budget = this.shotBudget('high')
    const size = screenshotSize(display, budget)
    const shot = (await this.capture(display, size, { mark: true, slot: 'full', quality: budget.jpegQuality, ink: strokes, ...(noGo.length > 0 ? { inkNoGo: noGo } : {}) }))!
    this.lastShot = { displayKey: displayKey(display), size: { width: shot.width, height: shot.height } }
    this.invalidateMarks()
    await this.remember()
    const marks = strokes.map(flat => {
      const b = strokeBounds(flat)
      const dot = b.width < 12 && b.height < 12
      const center = { x: b.x + b.width / 2, y: b.y + b.height / 2 }
      // A dot points at something: read a little around it. A circle: read what it encloses.
      const pad = dot ? Math.round(60 * display.dpi / 96) : 4
      const rect = { x: Math.round(b.x - pad), y: Math.round(b.y - pad), width: Math.round(b.width + 2 * pad), height: Math.round(b.height + 2 * pad) }
      const readable = contains(display, center) && rect.width >= 8 && rect.height >= 8
      return { b, dot, center, rect, readable }
    })
    const texts = await this.readMarks(marks.map(m => m.readable ? m.rect : undefined), display)
    const circles: SketchCircle[] = marks.map((m, i) => {
      const a = toScreenshot({ x: m.b.x, y: m.b.y }, display, shot)
      const z = toScreenshot({ x: m.b.x + m.b.width, y: m.b.y + m.b.height }, display, shot)
      return { box: [a.x, a.y, z.x, z.y], dot: m.dot, offscreen: !contains(display, m.center), text: (texts[i] ?? '').slice(0, 300) }
    })
    return { shot, circles }
  }

  /**
   * The text inside each rectangle. One or two marks: OCR each. More: one OCR
   * over the area they span, its lines handed out by position (one pass instead
   * of up to 12, and every mark reads the same moment of the screen).
   */
  private async readMarks(rects: ReadonlyArray<{ x: number; y: number; width: number; height: number } | undefined>, display: Display): Promise<string[]> {
    const tidy = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim()
    const wanted = rects.filter((r): r is NonNullable<typeof r> => r !== undefined)
    if (wanted.length <= 2) {
      const out: string[] = []
      for (const rect of rects) {
        if (!rect) { out.push(''); continue }
        const ocr = await this.helper.call<{ text?: string }>('ocr', rect, 8000).catch(() => undefined)
        out.push(tidy(ocr?.text))
      }
      return out
    }
    const x1 = Math.max(display.x, Math.min(...wanted.map(r => r.x)))
    const y1 = Math.max(display.y, Math.min(...wanted.map(r => r.y)))
    const x2 = Math.min(display.x + display.width, Math.max(...wanted.map(r => r.x + r.width)))
    const y2 = Math.min(display.y + display.height, Math.max(...wanted.map(r => r.y + r.height)))
    const ocr = await this.helper.call<{ lines?: OcrLine[] }>('ocr', { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }, 12_000).catch(() => undefined)
    const lines = ocr?.lines ?? []
    return rects.map(rect => rect ? tidy(ocrTextIn(lines, rect)) : '')
  }

  /**
   * The physical rectangle `show_user` should circle: a named control, a
   * screenshot region, or a spot around a coordinate.
   */
  async calloutRect(input: { target?: string; region?: number[]; coordinate?: number[] }, signal: AbortSignal): Promise<{ x: number; y: number; width: number; height: number; label: string }> {
    const display = await this.display()
    if (typeof input.target === 'string' && input.target.trim() !== '') {
      const found = await this.locate(input.target, signal)
      const e = found.element
      return { x: e.x, y: e.y, width: e.width, height: e.height, label: e.password ? '密码框' : e.name ? `「${e.name.slice(0, 16)}」` : input.target }
    }
    if (Array.isArray(input.region)) {
      const r = regionToPhysical(input.region, display, this.coordSize(display))
      return { ...r, label: '圈出的区域' }
    }
    if (Array.isArray(input.coordinate)) {
      const p = await this.point(input.coordinate)
      const half = Math.round(36 * display.dpi / 96)
      return { x: p.x - half, y: p.y - Math.round(half * 0.6), width: half * 2, height: Math.round(half * 1.2), label: '这里' }
    }
    throw new Error('show_user needs target, region or coordinate: what to circle for the user.')
  }
}
