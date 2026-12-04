/**
 * The "AI is controlling your computer" indicator and the user's controls:
 * an orange glow around every display plus a status pill, both excluded from
 * screenshots. Shown on the first action of a run, hidden when that agent
 * goes idle. A physical Esc pauses / resumes, the stop button cancels the
 * agent, and typing on the keyboard makes the agent wait. While controlling,
 * the DeepSeek Harness window can shrink into an always-on-top card.
 */
import { isHostWindow } from './access.js'
import { isBrowser, isHarnessAddress, readBrowserTab } from './browser-host.js'
import type { HelperLike } from './helper-client.js'
import { noGoRects, parseSketch, sketchStep, type NoGoZone, type Sketch } from './collab.js'

export interface CancellableAgent {
  cancel(cause: { kind: 'user' }): void
}

export type HostWindowMode = 'pet' | 'card' | 'minimize' | 'keep'
export type PetCardSize = 'bar' | 'compact' | 'standard' | 'detailed'

/** Sanitized semantic summary of a physical user takeover action during computer control. */
export interface UserActionEvent {
  at: number
  kind: 'click' | 'double_click' | 'scroll' | 'type'
  button?: 'left' | 'right' | 'middle'
  direction?: 'up' | 'down' | 'left' | 'right'
  x?: number
  y?: number
  exe?: string
  title?: string
  role?: string
  name?: string
  password?: boolean
  keys?: number
}

const MAX_USER_ACTIONS = 20
const MAX_DEMO_ACTIONS = 60
/** Longest the agent waits for the user's feedback to be delivered (screenshot + OCR). */
const HOLD_MAX_MS = 20_000

function parseUserAction(raw: Record<string, unknown>): UserActionEvent | undefined {
  const kind = raw.kind
  if (kind !== 'click' && kind !== 'double_click' && kind !== 'scroll' && kind !== 'type') return undefined
  const out: UserActionEvent = { at: Date.now(), kind }
  if (raw.button === 'left' || raw.button === 'right' || raw.button === 'middle') out.button = raw.button
  if (raw.direction === 'up' || raw.direction === 'down' || raw.direction === 'left' || raw.direction === 'right') out.direction = raw.direction
  if (typeof raw.x === 'number' && Number.isFinite(raw.x)) out.x = Math.round(raw.x)
  if (typeof raw.y === 'number' && Number.isFinite(raw.y)) out.y = Math.round(raw.y)
  if (typeof raw.exe === 'string' && raw.exe.trim() !== '') out.exe = raw.exe.trim()
  if (typeof raw.title === 'string' && raw.title.trim() !== '') out.title = raw.title.trim().slice(0, 80)
  if (typeof raw.role === 'string' && raw.role.trim() !== '') out.role = raw.role.trim()
  if (typeof raw.name === 'string' && raw.name.trim() !== '') out.name = raw.name.trim().slice(0, 60)
  if (raw.password === true) out.password = true
  if (typeof raw.keys === 'number' && Number.isFinite(raw.keys)) out.keys = Math.max(1, Math.round(raw.keys))
  return out
}

function userActionCardSummary(a: UserActionEvent): string {
  const target = a.password ? '密码框' : a.name ? `「${a.name.slice(0, 16)}」` : a.role ? a.role : a.exe ?? '桌面'
  if (a.kind === 'double_click') return `你双击了 ${target}`
  if (a.kind === 'click') return `你${a.button === 'right' ? '右键' : a.button === 'middle' ? '中键' : '点击'}了 ${target}`
  if (a.kind === 'scroll') return `你滚动了 ${a.exe ?? '页面'}`
  return `你在 ${target} 输入了文字`
}

/** The slice of a DSH assistant-stream frame the progress card reads. */
export interface StreamFrame {
  type: string
  chunk?: { type: string; text?: string; name?: string }
}

/** Markdown reduced to one plain line for the progress card. */
export function plainLine(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|`|~~)/g, '')
    .replace(/\s+/g, ' ')
}

/** Friendly names of common tools on the card's activity line. */
const TOOL_NAMES: Record<string, string> = {
  computer: '操作电脑', computer_batch: '批量操作', open_application: '打开应用', windows: '窗口', ui_elements: '读取界面元素',
  clipboard: '剪贴板', request_access: '请求授权', pwsh: '运行命令', bash: '运行命令', shell: '运行命令',
  read: '读取文件', write: '写入文件', edit: '编辑文件', web_search: '搜索网页', web_fetch: '读取网页', todo_write: '更新待办',
}

/** Thinking kept for the card's one-line view. */
const KEEP_THINKING = 300
/**
 * Reply text hands focus back to DeepSeek Harness only once it keeps streaming on its own:
 * this long after the first reply character with no reasoning or tool call in between, and
 * at least REPLY_HANDOFF_CHARS long. A sentence or two before the next tool call does not
 * flip the window back and forth. A reply this long hands over at once.
 */
export const REPLY_HANDOFF_MS = 2200
export const REPLY_HANDOFF_CHARS = 40
export const REPLY_HANDOFF_LONG = 260
/** Recent steps on the card's timeline. */
const KEEP_STEPS = 8
/** How long the "done" card stays up after a run (longer while the pointer rests on it). */
const FINISH_HOLD_MS = 4000

export interface OverlaySettings {
  harnessUrl?: string | undefined
  overlay: boolean
  overlayLabel: string
  hostWindow: HostWindowMode
  petSize: PetCardSize
  cardOpacity: number
  userIdleMs: number
  /** Quiet / background modes work beside the user, so their input does not hold the agent. */
  workMode?: string | undefined
  /** false: never block waiting for the user on screen (they may be away or on remote control). */
  handOff?: boolean | undefined
}

interface WindowRow { hwnd: number; pid: number; exe: string; title: string; minimized: boolean; maximized?: boolean; foreground?: boolean; x: number; y: number; width: number; height: number }
interface DisplayRow { x: number; y: number; width: number; height: number; workX: number; workY: number; workWidth: number; workHeight: number; primary: boolean; dpi: number }

/**
 * Fallback only (the host normally reports the agent going idle): hide after
 * this long without any sign of life from the agent. Model output and tool
 * starts of any plugin count, so a slow shell command does not end the run.
 */
const IDLE_HIDE_MS = 10 * 60_000
/**
 * The agent stays busy but has stopped operating the computer (it looked at the screen once and went on with
 * other tools): the glow and the card go after this long without a computer action, or sooner once it has
 * started this many tools of other plugins in a row. The next computer action brings them back.
 */
const UNUSED_HIDE_MS = 90_000
const UNUSED_AFTER_TOOLS = 3
/** A wait starting within this long after the previous one ended continues its count. */
const WAIT_CHAIN_MS = 20_000
/** A pause longer than this ends the tool call with a message for the model. */
const MAX_PAUSE_MS = 25 * 60_000

/** Card rectangle in the bottom-right corner of a display's work area. */
export function cardRect(display: DisplayRow): { x: number; y: number; width: number; height: number } {
  const scale = display.dpi / 96
  const margin = Math.round(16 * scale)
  const width = Math.round(Math.min(Math.max(display.workWidth * 0.28, 400 * scale), 560 * scale, display.workWidth - 2 * margin))
  const height = Math.round(Math.min(display.workHeight * 0.66, display.workHeight - 2 * margin))
  return {
    x: display.workX + display.workWidth - width - margin,
    y: display.workY + display.workHeight - height - margin,
    width,
    height,
  }
}

export const CONTROL_STOPPED_MESSAGE =
  'The user stopped computer control and returned to DeepSeek Harness. Do not perform further desktop actions unless the user asks again; summarize your progress and reply in DeepSeek Harness.'

export interface WaitHandle {
  readonly signal: AbortSignal
  readonly ready: Promise<void>
  skipped(): boolean
  controlStopped(): boolean
  done(): void
}

export class OverlayController {
  private agent: CancellableAgent | undefined
  private visible = false
  private idleTimer: NodeJS.Timeout | undefined
  private unusedTimer: NodeJS.Timeout | undefined
  private otherTools = 0
  private hostWindows: Array<{ hwnd: number; mode: 'card' | 'minimize'; maximized?: boolean | undefined }> = []
  private returnTo: { window: WindowRow; web: boolean; tab?: string | undefined } | undefined
  private ending: Promise<void> | undefined
  private workTab: string | undefined
  private starting: Promise<void> | undefined
  private helperLost = false
  private reattaching: Promise<void> | undefined
  private stopping = false
  private readonly waitSkippers = new Set<() => void>()
  private lastWait: { chain: string; endedAt: number } | undefined
  private readonly stoppedAgents = new WeakSet<object>()
  private controlAbort: AbortController | undefined
  /** Progress card lines: host-provided reasoning, brief mid-turn reply, and recent operations. */
  private streamAgent: unknown
  private thinking = ''
  private reply = ''
  /** Recent steps (tool actions), oldest first. */
  private steps: string[] = []
  /** Steps this run in all (the list keeps only the last few). */
  private stepTotal = 0
  private resume: { agent: CancellableAgent; host: WindowRow; target: WindowRow; tab?: string | undefined } | undefined
  private pushTimer: NodeJS.Timeout | undefined
  /** Pending hand-back to DSH while a reply streams (see REPLY_HANDOFF_MS). */
  private replyTimer: NodeJS.Timeout | undefined
  /** An instruction the user typed into the progress card. */
  onMessage: ((agent: CancellableAgent, text: string) => void) | undefined
  /** Marks the user drew on the ink layer (with their note). */
  onSketch: ((agent: CancellableAgent, sketch: Sketch) => void | Promise<void>) | undefined
  /** The user finished demonstrating a step: their actions, in order. */
  onDemo: ((agent: CancellableAgent, actions: UserActionEvent[]) => void | Promise<void>) | undefined
  /** Areas (physical px) the user marked off-limits for the rest of this turn. */
  noGoZones: NoGoZone[] = []
  /** Feedback being delivered: the agent waits as if paused until it is in its queue. */
  private holds = 0
  /** Said to the agent by the action that waited for that feedback. */
  private feedbackNote = ''
  /** Recording of a demonstration in progress (undefined when none). */
  private demoActions: UserActionEvent[] | undefined
  /** The user's answer to the last pick layer. */
  private lastPick: { index: number; label: string; note: string } | undefined
  /** Called when control starts (before the first action), e.g. to remember the window layout. */
  onStart: (() => Promise<void>) | undefined
  onRelease: (() => Promise<void>) | undefined
  /** Opacity the card was last given, to apply setting changes while it floats. */
  private cardOpacity = 100
  /** Paused by Esc or the pill; actions wait until resumed. */
  paused = false
  /** When the user last typed or clicked physically while the overlay was up (ms epoch). */
  lastUserInput = 0
  /** Which physical key/action that was, for the log. */
  private lastUserKey = ''
  /** Bounded sanitized ring buffer of physical user actions since the model last saw them. */
  private userActions: UserActionEvent[] = []

  constructor(
    private readonly helper: HelperLike,
    private readonly settings: () => OverlaySettings,
    private readonly log: (message: string) => void,
    /** Absolute path of the pill icon (PNG). */
    private readonly iconPath = '',
  ) {
    helper.onEvent(event => {
      if (event.event === 'helper_exit') {
        if (!this.visible || this.stopping) {
          this.helperLost = false
          return
        }
        this.helperLost = true
        this.log(`computer-use helper exited while overlay was active (${event.reason ?? 'unknown'}); restoring overlay`)
        void this.reattachOverlay()
        return
      }
      if (event.event === 'stop') this.stopControl(event.reason ?? 'user')
      else if (event.event === 'skip_wait') this.skipActiveWaits()
      else if (event.event === 'pause') this.paused = true
      else if (event.event === 'open_host') void this.openHost()
      else if (event.event === 'resume') this.paused = false
      else if (event.event === 'user_input') { this.lastUserInput = Date.now(); this.lastUserKey = event.reason ?? '' }
      else if (event.event === 'user_action' && event.data) {
        const parsed = parseUserAction(event.data)
        if (!parsed) return
        this.lastUserInput = parsed.at
        this.lastUserKey = parsed.kind
        this.recordUserAction(parsed)
        this.step(userActionCardSummary(parsed))
      }
      else if (event.event === 'pick') {
        const d = event.data ?? {}
        const index = Number.isInteger(Number(d.index)) ? Number(d.index) : -1
        this.lastPick = { index, label: typeof d.label === 'string' ? d.label : '', note: typeof d.note === 'string' ? d.note.trim().slice(0, 500) : '' }
        this.step(index >= 0 ? `你选了 ${index + 1}${this.lastPick.label ? ` ${this.lastPick.label}` : ''}` : this.lastPick.note ? `你：${this.lastPick.note}` : '你选了「都不是」')
      }
      else if (event.event === 'demo_start') {
        this.userActions = []
        this.demoActions = []
        this.step('你开始示范')
      }
      else if (event.event === 'demo_done') {
        const agent = this.agent
        this.holdWhile(async () => {
          // Clicks are described on a worker thread in the helper: let the last one land.
          await new Promise(resolve => setTimeout(resolve, 400))
          const actions = this.demoActions ?? []
          this.demoActions = undefined
          this.step(`你示范了 ${actions.length} 步`)
          if (agent) await this.onDemo?.(agent, actions)
        }, 'The user demonstrated this step; the demonstration follows as a user message: continue their way.')
      }
      else if (event.event === 'sketch') {
        const agent = this.agent
        const sketch = parseSketch(event.data)
        if (!agent || !sketch) return
        this.step(sketchStep(sketch))
        // The zones apply at once; the agent waits until the note is in its queue.
        const zones = noGoRects(sketch)
        if (zones.length > 0) void this.setNoGo([...this.noGoZones, ...zones])
        this.holdWhile(() => this.onSketch?.(agent, sketch), 'The user sent on-screen feedback; it follows as a user message: act on it first.')
      }
      else if (event.event === 'message' && event.reason) {
        const agent = this.agent
        if (!agent) return
        this.step(`你：${event.reason}`)
        this.onMessage?.(agent, event.reason)
      }
    })
  }

  /** Whether the user stopped computer control for this agent's current turn. */
  isControlStopped(agent: unknown): boolean {
    return Boolean(agent && typeof agent === 'object' && this.stoppedAgents.has(agent))
  }

  /** Clear the per-turn control-stopped guard once the agent finishes its turn. */
  clearControlStopped(agent: unknown): void {
    if (agent && typeof agent === 'object') this.stoppedAgents.delete(agent)
  }

  /** Wake any active `wait` action early when the user clicks "跳过等待". */
  private skipActiveWaits(): void {
    if (this.waitSkippers.size === 0) return
    const skippers = [...this.waitSkippers]
    this.waitSkippers.clear()
    this.log('computer use wait skipped early by the user')
    this.step('已跳过等待，立即继续')
    for (const skip of skippers) {
      try { skip() } catch { /* ignore */ }
    }
  }

  /** Register an active wait so the Pet card / pill exposes the "跳过等待" button. */
  /**
   * `chain` names what is being waited for (the screen, a browser tab). A wait
   * that follows another on the same thing with no other action in between
   * (see breakWaitChain) keeps the pill's seconds counting instead of restarting.
   */
  beginWait(signal: AbortSignal, chain?: string): WaitHandle {
    const continued = chain !== undefined && this.lastWait?.chain === chain && Date.now() - this.lastWait.endedAt < WAIT_CHAIN_MS
    const ctrl = new AbortController()
    let wasSkipped = false
    let wasStopped = false
    let closed = false
    const onParentAbort = () => ctrl.abort(signal.reason)
    const controlSignal = this.controlAbort?.signal
    const onControlAbort = () => {
      wasStopped = true
      ctrl.abort('control_stopped')
    }
    const skip = () => {
      if (closed || signal.aborted || wasStopped) return
      wasSkipped = true
      ctrl.abort('skip_wait')
    }
    if (signal.aborted) ctrl.abort(signal.reason)
    else signal.addEventListener('abort', onParentAbort, { once: true })
    if (controlSignal?.aborted) onControlAbort()
    else controlSignal?.addEventListener('abort', onControlAbort, { once: true })
    this.waitSkippers.add(skip)
    const ready = this.helper.call('overlay_waiting', { waiting: true, ...(continued ? { continued: true } : {}) }, 2000).then(() => {}, () => {})
    return {
      signal: ctrl.signal,
      ready,
      skipped: () => wasSkipped && !signal.aborted && !wasStopped,
      controlStopped: () => wasStopped,
      done: () => {
        if (closed) return
        closed = true
        this.lastWait = chain !== undefined && !wasSkipped ? { chain, endedAt: Date.now() } : undefined
        this.waitSkippers.delete(skip)
        signal.removeEventListener('abort', onParentAbort)
        controlSignal?.removeEventListener('abort', onControlAbort)
        if (this.waitSkippers.size === 0) {
          void this.helper.call('overlay_waiting', { waiting: false }).catch(() => {})
        }
      },
    }
  }

  /** Any action other than waiting or looking: the next wait counts from zero again. */
  breakWaitChain(): void {
    this.lastWait = undefined
  }

  /** Mark that the computer-use tool finished and we are now waiting for the LLM API response. */
  awaitingModel(agent: unknown): void {
    if (!this.visible || this.paused || this.stopping) return
    if (agent !== undefined && this.agent !== undefined && agent !== this.agent) return
    this.thinking = ''
    this.reply = ''
    void this.helper.call('overlay_phase', { phase: 'llm' }).catch(() => {})
  }

  /** Immediately show "正在输入" in the pet bar / card (no debounce) while text is being entered. */
  beginTyping(detail = ''): void {
    if (!this.visible || this.paused || this.stopping) return
    const clean = plainLine(detail).trim().slice(0, 40)
    void this.helper.call('overlay_phase', { phase: 'typing', ...(clean ? { detail: clean } : {}) }).catch(() => {})
  }

  /** Restore normal tool phase after text entry completes. */
  endTyping(): void {
    if (!this.visible || this.paused || this.stopping) return
    void this.helper.call('overlay_phase', { phase: 'tool' }).catch(() => {})
  }

  private recordUserAction(action: UserActionEvent): void {
    const buffer = this.demoActions ?? this.userActions
    const limit = this.demoActions ? MAX_DEMO_ACTIONS : MAX_USER_ACTIONS
    const prev = buffer.at(-1)
    // Coalesce consecutive typing bursts in the same window/control into one clean entry.
    if (action.kind === 'type' && prev?.kind === 'type' && prev.exe === action.exe && prev.role === action.role && prev.name === action.name && action.at - prev.at < 8000) {
      prev.keys = (prev.keys ?? 1) + (action.keys ?? 1)
      prev.at = action.at
      return
    }
    // Upgrade a freshly recorded left click into double_click instead of duplicating it.
    if (action.kind === 'double_click' && prev?.kind === 'click' && prev.button === 'left' && action.at - prev.at <= 700
      && prev.x !== undefined && action.x !== undefined && Math.abs(prev.x - action.x) <= 8
      && prev.y !== undefined && action.y !== undefined && Math.abs(prev.y - action.y) <= 8) {
      buffer[buffer.length - 1] = action
      return
    }
    buffer.push(action)
    if (buffer.length > limit) buffer.shift()
  }

  /** Whether the user has performed physical mouse/keyboard actions not yet reported to the model. */
  hasUserActions(): boolean {
    return this.userActions.length > 0
  }

  /** Return and clear buffered user takeover actions so the model receives them once. */
  drainUserActions(): UserActionEvent[] {
    if (this.userActions.length === 0) return []
    const items = this.userActions
    this.userActions = []
    return items
  }

  /** The agent currently driving the computer, if any. */
  get controller(): CancellableAgent | undefined {
    return this.agent
  }

  /** Did the user type after `since`? */
  userTypedSince(since: number): boolean {
    return this.lastUserInput > since
  }

  /**
   * Hold the next action while the user has paused (Esc) or is typing.
   * Returns whether it had to wait, so the caller can re-check the screen.
   */
  async yieldToUser(signal: AbortSignal, waitForTyping: boolean): Promise<boolean> {
    const idleMs = this.settings().userIdleMs
    const typing = (): boolean => waitForTyping && Date.now() - this.lastUserInput < idleMs
    if (!this.paused && this.holds === 0 && !typing()) return false
    if (!this.paused) this.log(`computer use waits: the user is typing (${this.lastUserKey})`)
    const started = Date.now()
    while (this.paused || this.holds > 0 || typing()) {
      if (signal.aborted) throw new Error('Cancelled.')
      if (this.controlAbort?.signal.aborted || this.isControlStopped(this.agent)) {
        throw new Error(CONTROL_STOPPED_MESSAGE)
      }
      if (Date.now() - started > MAX_PAUSE_MS) {
        throw new Error('Computer use has been paused by the user for a long time. Stop here and ask the user whether to continue.')
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    if (this.controlAbort?.signal.aborted || this.isControlStopped(this.agent)) {
      throw new Error(CONTROL_STOPPED_MESSAGE)
    }
    return true
  }

  /** Why the agent cannot wait for the user on screen right now (undefined: it can). */
  handOffBlocker(): string | undefined {
    const s = this.settings()
    if (s.handOff === false) return 'Waiting for the user on screen is turned off in settings (they may be away or using remote control): ask them in chat instead.'
    if (!this.visible || !(s.overlay || s.hostWindow === 'pet')) return 'The progress card is hidden, so the user cannot continue you from the screen: ask them in chat instead.'
    return undefined
  }

  /** Whether the user can see the card or border right now (so a hand-off can show and be continued). */
  canHandOff(): boolean {
    return this.handOffBlocker() === undefined
  }

  /**
   * Ring candidates (physical px) and wait until the user clicks one, writes a
   * note instead, or dismisses it (index -1). Computer use stays paused meanwhile.
   */
  async pick(rects: ReadonlyArray<{ x: number; y: number; width: number; height: number }>, labels: readonly string[], text: string, signal: AbortSignal): Promise<{ index: number; label: string; note: string; ms: number }> {
    const started = Date.now()
    this.lastPick = undefined
    this.paused = true
    try {
      await this.helper.call('pick_show', { rects: rects.map(r => [r.x, r.y, r.width, r.height]), labels, text: text.slice(0, 60) })
      await this.yieldToUser(signal, false)
    } catch (error) {
      await this.helper.call('pick_clear', {}).catch(() => {})
      if (this.paused) {
        this.paused = false
        await this.helper.call('overlay_pause', { paused: false }).catch(() => {})
      }
      throw error
    }
    const answer = this.lastPick ?? { index: -1, label: '', note: '' }
    this.lastPick = undefined
    return { ...answer, ms: Date.now() - started }
  }

  /**
   * Hold the agent (as if paused) while `work` delivers the user's feedback, so
   * no action of the old plan runs before the agent has it. Bounded by HOLD_MAX_MS.
   */
  private holdWhile(work: () => void | Promise<void>, note: string): void {
    this.holds++
    this.feedbackNote = note
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      clearTimeout(timer)
      this.holds = Math.max(0, this.holds - 1)
    }
    const timer = setTimeout(release, HOLD_MAX_MS)
    timer.unref?.()
    let running: void | Promise<void>
    try { running = work() } catch (error) { running = Promise.reject(error) }
    void Promise.resolve(running).catch(error => this.log(`feedback: ${String(error)}`)).finally(release)
  }

  /** What the agent should know about feedback that arrived while it waited (read once). */
  takeFeedbackNote(): string {
    const note = this.feedbackNote
    this.feedbackNote = ''
    return note
  }

  /** Outline the user's no-go zones on screen and keep them for the action guard (until this turn ends). */
  async setNoGo(zones: readonly NoGoZone[]): Promise<void> {
    this.noGoZones = zones.map(z => ({ ...z }))
    if (this.noGoZones.length === 0) await this.helper.call('nogo_clear', {}).catch(() => {})
    else await this.helper.call('nogo_show', { rects: this.noGoZones.map(z => [z.x, z.y, z.width, z.height]) }).catch(() => {})
  }

  /**
   * Hand a step to the user: the card says what to do and computer use stays
   * paused until they press continue (or stop). Returns how long they took.
   */
  async handOff(text: string, signal: AbortSignal): Promise<number> {
    const started = Date.now()
    this.paused = true
    await this.helper.call('overlay_handoff', { text: text.slice(0, 80) }).catch(() => {})
    try {
      await this.yieldToUser(signal, false)
    } catch (error) {
      if (this.paused) {
        this.paused = false
        await this.helper.call('overlay_pause', { paused: false }).catch(() => {})
      }
      throw error
    }
    return Date.now() - started
  }

  /** Called before every action: shows the overlay once and updates its status line. */
  async begin(agent: CancellableAgent | undefined, status: string): Promise<void> {
    if (agent && this.stoppedAgents.has(agent)) {
      throw new Error(CONTROL_STOPPED_MESSAGE)
    }
    await this.ending
    await this.starting
    await this.reattaching
    if (agent && this.stoppedAgents.has(agent)) {
      throw new Error(CONTROL_STOPPED_MESSAGE)
    }
    if (agent) this.agent = agent
    this.cancelReplyHandoff()
    if (!this.controlAbort || this.controlAbort.signal.aborted) {
      this.controlAbort = new AbortController()
    }
    this.reply = ''
    this.armIdle()
    this.armUnused()
    const settings = this.settings()
    if (!this.visible) {
      this.visible = true
      this.helperLost = false
      this.paused = false
      this.userActions = []
      this.starting = this.start(agent, status, settings)
      try { await this.starting } finally { this.starting = undefined }
      return
    }
    if (this.helperLost) {
      await this.reattachOverlay(status)
    }
    if (settings.hostWindow === 'pet' && !this.hostWindows.some(win => win.mode === 'card')) await this.cardIfShown()
    if (this.hostWindows.some(win => win.mode === 'card') && settings.cardOpacity !== this.cardOpacity) {
      this.cardOpacity = settings.cardOpacity
      await this.helper.call('card_opacity', { opacity: settings.cardOpacity }).catch(() => {})
    }
    void this.helper.call('overlay_phase', { phase: 'tool' }).catch(() => {})
    await this.status(status)
  }

  private async showOverlay(status: string, settings: OverlaySettings): Promise<boolean> {
    const pet = settings.hostWindow === 'pet'
    if (!settings.overlay && !pet) return true
    try {
      await this.helper.call('overlay_show', {
        label: pet ? `${settings.overlayLabel || 'DeepSeek Harness'} 正在操控` : `${settings.overlayLabel || 'DeepSeek Harness'} 正在操控你的电脑`,
        status,
        icon: this.iconPath,
        iconLight: this.iconPath.replace(/deepseek-white\.png$/, 'deepseek-black.png'),
        idleMs: settings.userIdleMs,
        // Quiet / background modes work beside the user: their typing and clicks don't hold the agent.
        userPauses: settings.workMode !== 'quiet' && settings.workMode !== 'background',
        glow: settings.overlay,
        pet,
        petSize: settings.petSize,
        petOpacity: settings.cardOpacity,
        thinking: this.thinking,
      })
      return true
    } catch (error) {
      this.log(`overlay: ${String(error)}`)
      return false
    }
  }

  private reattachOverlay(status?: string): Promise<void> {
    if (this.reattaching) return this.reattaching
    const work = (async () => {
      if (!this.visible || this.stopping || !this.helperLost) return
      const settings = this.settings()
      const ok = await this.showOverlay(status ?? this.steps.at(-1) ?? '', settings)
      if (!ok) return
      this.helperLost = false
      if (!this.visible || this.stopping) {
        await this.helper.call('overlay_hide').catch(() => {})
        return
      }
      if (this.noGoZones.length > 0) {
        await this.helper.call('nogo_show', { rects: this.noGoZones.map(z => [z.x, z.y, z.width, z.height]) }).catch(() => {})
      }
      if (this.paused) {
        await this.helper.call('overlay_pause', { paused: true }).catch(() => {})
      }
      if (settings.hostWindow === 'pet' && (this.steps.length > 0 || this.thinking || this.reply)) {
        await this.helper.call('pet_update', {
          thinking: this.thinking.trim(),
          ...(this.reply.trim() ? { reply: this.reply.trim() } : {}),
          steps: this.steps,
          total: this.stepTotal,
        }).catch(() => {})
      }
    })()
    this.reattaching = work
    void work.finally(() => { if (this.reattaching === work) this.reattaching = undefined })
    return work
  }

  private async start(agent: CancellableAgent | undefined, status: string, settings: OverlaySettings): Promise<void> {
    await this.rememberHost(settings.harnessUrl).catch(error => this.log(`remember host: ${String(error)}`))
    const resume = this.resume
    this.resume = undefined
    const host = this.returnTo?.window
    const foreground = resume && await this.helper.call<WindowRow | null>('foreground').catch(() => null)
    await this.onStart?.().catch(error => this.log(`overlay start: ${String(error)}`))
    await this.shrinkHost(settings.hostWindow)
    if (resume && resume.agent === agent && host?.hwnd === resume.host.hwnd && host.pid === resume.host.pid
      && foreground?.hwnd === host.hwnd && foreground.pid === host.pid) {
      const { hwnd, pid } = resume.target
      const focused = await this.helper.call<{ focused?: boolean }>('focus', { hwnd, pid }, 3000).catch(() => undefined)
      if (focused?.focused && resume.tab) {
        const selected = await this.helper.call<{ selected?: boolean }>('browser_tab', { hwnd, pid, select: resume.tab }, 2500).catch(() => undefined)
        if (selected?.selected) this.rememberWorkTab(resume.target, resume.tab)
      }
    }
    const pet = settings.hostWindow === 'pet'
    if (settings.overlay || pet) {
      if (this.streamAgent !== agent) this.thinking = ''
      this.steps = status ? [status] : []
      this.stepTotal = this.steps.length
      await this.showOverlay(status, settings)
    }
  }

  async status(status: string): Promise<void> {
    const settings = this.settings()
    if (!this.visible) return
    this.armUnused()
    if (settings.hostWindow === 'pet') { this.step(status); return }
    if (settings.overlay) await this.helper.call('overlay_status', { status }).catch(() => {})
  }

  /** One more step on the card's timeline. */
  private step(text: string): void {
    const line = plainLine(text).trim()
    if (line === '' || this.steps.at(-1) === line) return
    this.steps = [...this.steps, line].slice(-KEEP_STEPS)
    this.stepTotal++
    this.schedulePush()
  }

  /** Live model output (DSH agent/assistant-stream) for the progress card. */
  stream(agent: unknown, frame: StreamFrame): void {
    if (this.visible && agent !== this.agent) return
    if (agent !== this.streamAgent) { this.streamAgent = agent; this.thinking = ''; this.reply = ''; this.steps = [] }
    if (frame.type === 'start') {
      this.cancelReplyHandoff()
      this.thinking = ''
      this.reply = ''
      if (this.visible && agent === this.agent) void this.helper.call('overlay_phase', { phase: 'llm' }).catch(() => {})
      this.schedulePush()
      return
    }
    if (this.visible && agent === this.agent) this.armIdle()
    const chunk = frame.type === 'chunk' ? frame.chunk : undefined
    if (!chunk) return
    if (chunk.type === 'text-delta' && chunk.text) {
      if (this.visible && this.agent && agent === this.agent && !this.paused && !this.stopping) {
        void this.helper.call('overlay_phase', { phase: '' }).catch(() => {})
        // Brief mid-turn notes stay on the card; a reply that keeps streaming goes back to DSH
        // while it is still being written, not only once it is done.
        if (this.settings().hostWindow === 'pet') {
          this.reply = plainLine(this.reply + chunk.text).slice(-KEEP_THINKING)
          this.schedulePush()
        }
        this.replyChars += chunk.text.length
        if (this.replyChars >= REPLY_HANDOFF_LONG) this.handOffReply()
        else if (!this.replyTimer && chunk.text.trim()) {
          this.replyTimer = setTimeout(() => {
            this.replyTimer = undefined
            if (this.replyChars >= REPLY_HANDOFF_CHARS) this.handOffReply()
            else this.replyChars = 0
          }, REPLY_HANDOFF_MS)
          this.replyTimer.unref?.()
        }
      }
      return
    }
    // Anything else (reasoning, a tool call being written) means the text was only a note.
    this.cancelReplyHandoff()
    if (chunk.type !== 'reasoning-delta' || !chunk.text) return
    if (this.thinking === '' && this.visible && agent === this.agent) {
      void this.helper.call('overlay_phase', { phase: '' }).catch(() => {})
    }
    this.reply = ''
    this.thinking = plainLine(this.thinking + chunk.text).slice(-KEEP_THINKING)
    this.schedulePush()
  }

  private replyChars = 0

  private cancelReplyHandoff(): void {
    if (this.replyTimer) clearTimeout(this.replyTimer)
    this.replyTimer = undefined
    this.replyChars = 0
  }

  private handOffReply(): void {
    this.cancelReplyHandoff()
    const agent = this.agent
    if (!agent || !this.visible || this.paused || this.stopping) return
    void this.end(agent, true).catch(error => this.log(`reply handoff: ${String(error)}`))
  }

  /** A tool of another plugin started (computer-use tools report their own steps). */
  toolStarted(agent: unknown, name: string, detail: string): void {
    if (agent === this.agent) this.cancelReplyHandoff()
    if (agent !== this.streamAgent) return
    if (this.visible && agent === this.agent) {
      this.armIdle()
      if (++this.otherTools >= UNUSED_AFTER_TOOLS && !this.paused) {
        this.log('computer use not used for a while (other tools running): overlay released')
        void this.end()
        return
      }
    }
    this.step(`${TOOL_NAMES[name] ?? name}${detail ? `：${detail}` : ''}`)
  }

  private schedulePush(): void {
    if (!this.visible || this.settings().hostWindow !== 'pet' || this.agent !== this.streamAgent || this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined
      if (!this.visible) return
      void this.helper.call('pet_update', {
        thinking: this.thinking.trim(),
        ...(this.reply.trim() ? { reply: this.reply.trim() } : {}),
        steps: this.steps,
        total: this.stepTotal,
      }).catch(() => {})
    }, 80)
    this.pushTimer.unref?.()
  }

  /** Agent finished (idle), was cancelled, or the plugin is stopping. */
  async end(agent?: CancellableAgent, replying = false): Promise<void> {
    if (this.starting) await this.starting
    if (agent !== undefined && this.agent !== undefined && agent !== this.agent) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    if (this.unusedTimer) clearTimeout(this.unusedTimer)
    this.unusedTimer = undefined
    this.otherTools = 0
    this.cancelReplyHandoff()
    this.agent = undefined
    this.paused = false
    this.helperLost = false
    this.demoActions = undefined
    this.holds = 0
    this.feedbackNote = ''
    if (this.noGoZones.length > 0) {
      this.noGoZones = []
      void this.helper.call('nogo_clear', {}).catch(() => {})
    }
    if (this.waitSkippers.size > 0) {
      this.waitSkippers.clear()
      void this.helper.call('overlay_waiting', { waiting: false }).catch(() => {})
    }
    if (!this.visible) return this.ending
    this.visible = false
    if (this.reattaching) await this.reattaching
    if (this.pushTimer) { clearTimeout(this.pushTimer); this.pushTimer = undefined }
    // The progress card says "done" for a moment; a stop by the user hides at once.
    this.ending = (async () => {
      await this.onRelease?.().catch(error => this.log(`release input: ${String(error)}`))
      if (replying && agent && this.returnTo) {
        const host = this.returnTo.window
        const target = await this.helper.call<WindowRow | null>('foreground').catch(() => null)
        if (target?.hwnd && (target.hwnd !== host.hwnd || this.workTab))
          this.resume = { agent, host, target, tab: target.hwnd === host.hwnd ? this.workTab : undefined }
      }
      if (!replying && this.settings().hostWindow === 'pet' && !this.stopping) await this.helper.call('pet_finish', { holdMs: FINISH_HOLD_MS }).catch(() => {})
      else await this.helper.call('overlay_hide').catch(() => {})
      await this.restoreHost()
      await this.focusRememberedHost().catch(error => this.log(`restore focus: ${String(error)}`))
    })()
    try { await this.ending } finally { this.ending = undefined }
  }

  isRememberedWebWindow(win: { hwnd: number; pid: number }): boolean {
    const target = this.returnTo
    return target?.web === true && target.window.hwnd === win.hwnd && target.window.pid === win.pid
  }

  forgetResume(agent: unknown): void {
    const clear = () => { if (this.resume?.agent === agent) this.resume = undefined }
    if (this.ending) void this.ending.then(clear, clear)
    else clear()
  }

  rememberWorkTab(win: { hwnd: number; pid: number }, tab: string): void {
    if (this.isRememberedWebWindow(win)) this.workTab = tab
  }

  rememberWebHost(win: WindowRow, tab: string): void {
    if (!this.returnTo) this.returnTo = { window: win, web: true, tab }
  }

  isWorkTab(tab: string): boolean {
    return this.workTab === tab && this.returnTo?.tab !== tab
  }

  private async rememberHost(harnessUrl: string | undefined): Promise<void> {
    const foreground = await this.helper.call<WindowRow | null>('foreground')
    if (foreground?.hwnd && isHostWindow(foreground)) {
      this.returnTo = { window: foreground, web: false }
      return
    }
    if (foreground?.hwnd && harnessUrl && isBrowser(foreground)) {
      const state = await readBrowserTab(this.helper, foreground)
      if (isHarnessAddress(state?.url, harnessUrl)) {
        this.returnTo = { window: foreground, web: true, tab: state?.tab }
        return
      }
    }
    const rows = await this.helper.call<WindowRow[]>('windows')
    const desktop = rows.filter(win => isHostWindow(win) && !win.minimized).sort((a, b) => b.width * b.height - a.width * a.height)[0]
    if (desktop) this.returnTo = { window: desktop, web: false }
  }

  private async focusRememberedHost(): Promise<void> {
    const target = this.returnTo
    this.returnTo = undefined
    this.workTab = undefined
    if (!target) return
    const { hwnd, pid } = target.window
    const result = await this.helper.call<{ focused?: boolean }>('focus', { hwnd, pid }, 3000)
    if (result?.focused && target.web && target.tab)
      await this.helper.call('browser_tab', { hwnd, pid, select: target.tab }, 2500)
  }

  /**
   * Stop computer control and hand focus back to DeepSeek Harness without
   * cancelling the whole conversation turn. Any in-flight wait exits at once
   * and subsequent desktop tool calls in this turn are refused cleanly until
   * the agent finishes its turn (goes idle).
   */
  private stopControl(reason: string): void {
    if (this.stopping) return
    this.stopping = true
    const agent = this.agent
    if (agent) this.stoppedAgents.add(agent)
    this.log(`computer use control stopped by the user (${reason}); returning to DeepSeek Harness`)
    this.waitSkippers.clear()
    try { this.controlAbort?.abort('control_stopped') } catch { /* ignore */ }
    void this.end().finally(() => { this.stopping = false })
  }

  /** Counted from the last computer action only: model output and other tools do not keep the overlay up. */
  private armUnused(): void {
    this.otherTools = 0
    if (this.unusedTimer) clearTimeout(this.unusedTimer)
    this.unusedTimer = setTimeout(() => {
      // Waiting for the user (paused) is not "unused": the run resumes where it stopped.
      if (this.paused) { this.armUnused(); return }
      this.log('computer use not used for a while: overlay released')
      void this.end()
    }, UNUSED_HIDE_MS)
    this.unusedTimer.unref()
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => { void this.end() }, IDLE_HIDE_MS)
    this.idleTimer.unref()
  }

  /** Card: shrink the DSH window to an always-on-top corner card; minimize: get it out of the way. */
  private async shrinkHost(mode: HostWindowMode): Promise<void> {
    if (mode === 'keep') return
    try {
      const rows = (await this.helper.call<WindowRow[]>('windows')).filter(row => isHostWindow(row) && !row.minimized)
      if (rows.length === 0) return
      if (mode === 'minimize' || mode === 'pet') {
        for (const row of rows) await this.helper.call('window_cmd', { hwnd: row.hwnd, op: 'minimize' })
        this.hostWindows = rows.map(row => ({ hwnd: row.hwnd, mode: 'minimize' as const, maximized: row.maximized }))
        return
      }
      // The window the user is looking at (foreground), else the largest one.
      const main = rows.find(row => row.foreground) ?? rows.reduce((a, b) => (a.width * a.height >= b.width * b.height ? a : b))
      const displays = await this.helper.call<DisplayRow[]>('displays')
      const cx = main.x + main.width / 2
      const cy = main.y + main.height / 2
      const display = displays.find(d => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height) ?? displays.find(d => d.primary) ?? displays[0]
      if (!display) return
      this.cardOpacity = this.settings().cardOpacity
      await this.helper.call('window_card', { hwnd: main.hwnd, opacity: this.cardOpacity, ...cardRect(display) })
      this.hostWindows = [{ hwnd: main.hwnd, mode: 'card' }]
    } catch (error) {
      this.log(`host window ${mode}: ${String(error)}`)
    }
  }

  /**
   * Pet mode minimizes DeepSeek Harness; if the user opens it again while the
   * agent works, it floats as the see-through card instead of covering the
   * screen (the agent neither sees nor clicks it).
   */
  private async cardIfShown(): Promise<void> {
    try {
      const shown = (await this.helper.call<WindowRow[]>('windows')).filter(row => isHostWindow(row) && !row.minimized)
      if (shown.length === 0) return
      const before = this.hostWindows
      await this.shrinkHost('card')
      // Restore the other minimized windows too when control ends.
      this.hostWindows = [...this.hostWindows, ...before.filter(win => !this.hostWindows.some(card => card.hwnd === win.hwnd))]
    } catch (error) {
      this.log(`host window card: ${String(error)}`)
    }
  }

  /** The card's menu asked for DeepSeek Harness: bring it back as the see-through corner card. */
  private async openHost(): Promise<void> {
    if (!this.visible) return
    try {
      for (const win of this.hostWindows.filter(win => win.mode === 'minimize'))
        await this.helper.call('window_cmd', { hwnd: win.hwnd, op: 'restore' })
      await this.cardIfShown()
    } catch (error) {
      this.log(`open host: ${String(error)}`)
    }
  }

  private async restoreHost(): Promise<void> {
    const windows = this.hostWindows
    this.hostWindows = []
    for (const win of windows) {
      if (win.mode === 'card') {
        await this.helper.call('window_uncard', { hwnd: win.hwnd }).catch(() => {})
        // DeepSeek Harness has been seen hiding itself to the tray right after
        // the card is restored: bring it back if that happens.
        setTimeout(() => {
          void this.helper.call<WindowRow[]>('windows')
            .then(rows => rows.some(row => row.hwnd === win.hwnd) ? undefined : this.helper.call('window_cmd', { hwnd: win.hwnd, op: 'restore' }))
            .catch(() => {})
        }, 1200).unref()
      }
      else await this.helper.call('window_cmd', { hwnd: win.hwnd, op: win.maximized ? 'maximize' : 'restore' }).catch(() => {})
    }
  }
}
