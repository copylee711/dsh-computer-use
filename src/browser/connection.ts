/**
 * A DevTools-protocol connection to a whole browser (flattened sessions):
 * commands go out with an optional sessionId, results and events come back.
 * Two transports share it: the agent browser's --remote-debugging-pipe, and
 * the browser extension's relay (see extension-bridge.ts).
 */

export interface CdpEvent { method: string; params: Record<string, unknown>; sessionId?: string }

export interface CdpConnection {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<T>
  on(listener: (event: CdpEvent) => void): () => void
  onClose(listener: () => void): () => void
  readonly closed: boolean
  close(): void
}

/** Shared bookkeeping: ids, pending replies, listeners; the transport only writes and feeds messages in. */
export abstract class MessageConnection implements CdpConnection {
  private nextId = 0
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; method: string }>()
  private readonly listeners = new Set<(event: CdpEvent) => void>()
  private readonly closeListeners = new Set<() => void>()
  closed = false

  protected abstract write(message: Record<string, unknown>): void

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The browser connection is closed.'))
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`The browser did not answer ${method} in time.`))
      }, timeoutMs)
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer, method })
      try {
        this.write({ id, method, params, ...(sessionId ? { sessionId } : {}) })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  protected receive(message: Record<string, unknown>): void {
    if (typeof message.id === 'number') {
      const waiting = this.pending.get(message.id)
      if (!waiting) return
      this.pending.delete(message.id)
      clearTimeout(waiting.timer)
      const error = message.error as { message?: string } | undefined
      if (error) waiting.reject(new Error(`${waiting.method}: ${error.message ?? 'failed'}`))
      else waiting.resolve(message.result ?? {})
      return
    }
    if (typeof message.method === 'string') {
      const event: CdpEvent = { method: message.method, params: (message.params ?? {}) as Record<string, unknown>, ...(typeof message.sessionId === 'string' ? { sessionId: message.sessionId } : {}) }
      for (const listener of this.listeners) {
        try { listener(event) } catch { /* a listener's bug must not break the connection */ }
      }
    }
  }

  protected closedByPeer(): void {
    if (this.closed) return
    this.closed = true
    for (const [, waiting] of this.pending) {
      clearTimeout(waiting.timer)
      waiting.reject(new Error('The browser connection closed.'))
    }
    this.pending.clear()
    for (const listener of this.closeListeners) {
      try { listener() } catch { /* ignore */ }
    }
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  abstract close(): void
}

/** --remote-debugging-pipe: messages are JSON separated by NUL bytes on fds 3 (to the browser) and 4 (from it). */
export class PipeConnection extends MessageConnection {
  private buffer = ''

  constructor(private readonly out: NodeJS.WritableStream, input: NodeJS.ReadableStream) {
    super()
    input.on('data', (chunk: Buffer | string) => {
      this.buffer += chunk.toString()
      for (let at = this.buffer.indexOf('\0'); at >= 0; at = this.buffer.indexOf('\0')) {
        const raw = this.buffer.slice(0, at)
        this.buffer = this.buffer.slice(at + 1)
        try { this.receive(JSON.parse(raw) as Record<string, unknown>) } catch { /* skip a malformed message */ }
      }
    })
    input.on('close', () => this.closedByPeer())
    input.on('error', () => this.closedByPeer())
    // A write error (EPIPE when the browser closed its end) and a closed
    // writable both mean the pipe is gone; without these listeners an emitted
    // error crashes the host as an uncaught exception.
    out.on('error', () => this.closedByPeer())
    out.on('close', () => this.closedByPeer())
  }

  protected write(message: Record<string, unknown>): void {
    const out = this.out as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean; writable?: boolean }
    if (this.closed || out.destroyed || out.writableEnded || out.writable === false) {
      this.closedByPeer()
      throw new Error('The browser connection is closed.')
    }
    try {
      this.out.write(`${JSON.stringify(message)}\0`)
    } catch (error) {
      this.closedByPeer()
      throw error
    }
  }

  close(): void {
    this.closedByPeer()
  }
}
