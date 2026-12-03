/**
 * The background desktop (helper/Desktop.cs): in background mode, programs the
 * agent starts run on a hidden desktop of their own, so their windows never
 * show on the user's screen or take their foreground, mouse or keyboard.
 *
 * This wrapper keeps the rest of the plugin unaware of it: window lists
 * include the hidden desktop's windows (marked `hidden`), and any helper
 * command aimed at one of them (by hwnd or printHwnd) runs on the helper's
 * thread on that desktop. Screenshots of a hidden window show it alone.
 */
import type { HelperEvent, HelperLike } from './helper-client.js'

interface Row { hwnd: number; pid: number; exe?: string; title?: string; hidden?: boolean }

/** Commands that only make sense on the user's own screen. */
const SCREEN_ONLY = new Set(['focus', 'move', 'click', 'button', 'drag', 'scroll', 'keys', 'type', 'paste'])

export class DesktopRouter implements HelperLike {
  private readonly hidden = new Set<number>()
  private used = false

  constructor(private readonly inner: HelperLike) {}

  /** Whether the agent has started anything on the background desktop in this run. */
  get active(): boolean { return this.used }

  isHidden(hwnd: number | undefined): boolean {
    return hwnd !== undefined && this.hidden.has(hwnd)
  }

  async call<T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (cmd === 'desktop_launch') {
      const result = await this.inner.call<{ pid: number; window?: Row }>(cmd, args, timeoutMs)
      this.used = true
      if (result.window) { result.window.hidden = true; this.hidden.add(result.window.hwnd) }
      return result as T
    }
    if (cmd === 'windows' && this.used) {
      const [mine, theirs] = await Promise.all([
        this.inner.call<Row[]>('windows', args, timeoutMs),
        this.inner.call<Row[]>('desktop_call', { request: { cmd: 'windows' } }, timeoutMs).catch(() => [] as Row[]),
      ])
      this.hidden.clear()
      for (const row of theirs) { row.hidden = true; this.hidden.add(row.hwnd) }
      return [...mine, ...theirs] as T
    }
    const target = typeof args.hwnd === 'number' ? args.hwnd : typeof args.printHwnd === 'number' ? args.printHwnd : undefined
    if (target === undefined || !this.hidden.has(target)) return this.inner.call<T>(cmd, args, timeoutMs)
    // Nothing covers a window on the background desktop, and it can never come to the user's front.
    if (cmd === 'occluded') return { occluded: false } as T
    if (SCREEN_ONLY.has(cmd)) throw new Error('This window is on the background desktop, which the user cannot see: it can only be worked with background actions (named controls, ui_action, typing into a picked field). To hand it to the user, close it there and open it again outside background mode.')
    const wait = timeoutMs ?? 15_000
    return this.inner.call<T>('desktop_call', { request: { cmd, ...args }, timeoutMs: wait }, wait + 2000)
  }

  /** Ask every window on the background desktop to close (an app may still ask to save). */
  async closeAll(): Promise<number> {
    if (!this.used) return 0
    return this.inner.call<number>('desktop_close', {}, 5000).catch(() => 0)
  }

  onEvent(listener: (event: HelperEvent) => void): () => void {
    return this.inner.onEvent(listener)
  }

  dispose(): void {
    this.inner.dispose()
  }
}
