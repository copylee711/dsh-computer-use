/**
 * Single-machine desktop control lease: prevents concurrent sessions / subagents
 * from fighting over the mouse, keyboard, or shared Computer state (`lastMarks`,
 * `seen`, `lastShot`). A session acquires the lease while acting and releases it
 * immediately when its turn ends (or after `idleExpiryMs` of inactivity).
 */

export interface LeaseHolder {
  session: string
  activeCalls: number
  acquiredAt: number
  lastActiveAt: number
}

interface Waiter {
  session: string
  resolve(): void
  reject(error: Error): void
  timer: NodeJS.Timeout
  onAbort?: () => void
  signal?: AbortSignal
}

export class DesktopLease {
  private holder: LeaseHolder | undefined
  private readonly waiters: Waiter[] = []
  private tail: Promise<void> = Promise.resolve()

  constructor(
    private readonly idleExpiryMs = 15_000,
    private readonly waitTimeoutMs = 4_000,
  ) {}

  private expireIfIdle(now = Date.now()): void {
    if (this.holder && this.holder.activeCalls === 0 && now - this.holder.lastActiveAt >= this.idleExpiryMs) {
      this.holder = undefined
      this.wakeNext()
    }
  }

  /** Current active lease holder (if not expired). */
  current(): Readonly<LeaseHolder> | undefined {
    this.expireIfIdle()
    return this.holder ? { ...this.holder } : undefined
  }

  /** Explicitly release the lease held by `session` (e.g. when a turn finishes). */
  release(session: string): void {
    if (!this.holder || this.holder.session !== session) return
    if (this.holder.activeCalls > 0) return
    this.holder = undefined
    this.wakeNext()
  }

  /** Acquire the desktop lease for `session`, waiting briefly if another session is finishing up. */
  async acquire(session: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('Cancelled.')
    const now = Date.now()
    this.expireIfIdle(now)

    if (!this.holder) {
      this.holder = { session, activeCalls: 1, acquiredAt: now, lastActiveAt: now }
      return
    }
    if (this.holder.session === session) {
      this.holder.activeCalls++
      this.holder.lastActiveAt = now
      return
    }

    // Another session currently owns the desktop: wait up to waitTimeoutMs for release/expiry.
    const remainingIdle = this.holder.activeCalls === 0
      ? Math.max(0, this.idleExpiryMs - (now - this.holder.lastActiveAt))
      : this.waitTimeoutMs
    const waitMs = Math.min(this.waitTimeoutMs, Math.max(50, remainingIdle))

    await new Promise<void>((resolve, reject) => {
      const cleanup = (w: Waiter) => {
        clearTimeout(w.timer)
        if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort)
        const idx = this.waiters.indexOf(w)
        if (idx >= 0) this.waiters.splice(idx, 1)
      }
      const waiter: Waiter = {
        session,
        resolve: () => { cleanup(waiter); resolve() },
        reject: (err: Error) => { cleanup(waiter); reject(err) },
        timer: setTimeout(() => {
          this.expireIfIdle()
          if (!this.holder || this.holder.session === session) {
            const t = Date.now()
            this.holder = this.holder
              ? { ...this.holder, activeCalls: this.holder.activeCalls + 1, lastActiveAt: t }
              : { session, activeCalls: 1, acquiredAt: t, lastActiveAt: t }
            waiter.resolve()
            return
          }
          waiter.reject(new Error(`DESKTOP_BUSY: Session "${this.holder.session}" is currently controlling the desktop. Wait for it to finish before acting.`))
        }, waitMs),
        ...(signal ? { signal } : {}),
      }
      if (signal) {
        waiter.onAbort = () => waiter.reject(new Error('Cancelled.'))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }

  /** Run `fn` exclusively under `session`'s desktop lease, serializing overlapping calls. */
  async withLease<T>(session: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    await this.acquire(session, signal)
    const run = async (): Promise<T> => {
      try {
        if (signal?.aborted) throw new Error('Cancelled.')
        return await fn()
      } finally {
        if (this.holder && this.holder.session === session) {
          this.holder.activeCalls = Math.max(0, this.holder.activeCalls - 1)
          this.holder.lastActiveAt = Date.now()
          if (this.holder.activeCalls === 0) this.expireIfIdle()
        }
      }
    }
    const prev = this.tail
    let releaseTail!: () => void
    this.tail = new Promise<void>(r => { releaseTail = r })
    await prev
    try {
      return await run()
    } finally {
      releaseTail()
    }
  }

  private wakeNext(): void {
    if (this.holder || this.waiters.length === 0) return
    const next = this.waiters.shift()!
    const now = Date.now()
    this.holder = { session: next.session, activeCalls: 1, acquiredAt: now, lastActiveAt: now }
    next.resolve()
  }
}
