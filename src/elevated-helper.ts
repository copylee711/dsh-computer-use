/**
 * On-demand elevated (UAC) helper client: only started when the non-elevated
 * plugin encounters an administrator window blocked by Windows UIPI.
 *
 * The plugin owns the named pipe server and creates a one-time 32-byte secret
 * file; the ordinary helper launches `cu-helper.exe --elevated <pipe> <key>`
 * through Windows UAC (`runas`). After mutual HMAC-SHA256 authentication, the
 * elevated helper speaks the same JSON-lines protocol as HelperClient and exits
 * automatically as soon as the pipe closes.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureHelperExe, type HelperEvent, type HelperLike } from './helper-client.js'

export interface ElevatedHelperLike {
  readonly active: boolean
  ensure(session: string, target: string, verb: string): Promise<HelperLike>
  dispose(): void
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export interface ElevatedLaunchResult {
  started?: boolean
  cancelled?: boolean
}

export interface ElevatedHelperOptions {
  /** Override the UAC launcher (used by tests to simulate an elevated helper without popping a real UAC dialog). */
  launch?: (pipe: string, keyFile: string) => Promise<ElevatedLaunchResult>
  /** How long to wait for the elevated helper to connect after UAC approval. */
  connectTimeoutMs?: number
  /** Directory for temporary one-time secret files. */
  keyDir?: string
}

function hmacHex(secret: Buffer, text: string): string {
  return createHmac('sha256', secret).update(text).digest('hex')
}

function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

export class ElevatedHelperClient implements ElevatedHelperLike {
  private socket: Socket | undefined
  private connecting: Promise<HelperLike> | undefined
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Set<(event: HelperEvent) => void>()
  private readonly declinedSessions = new Set<string>()
  private nextId = 0
  private disposed = false

  private readonly proxy: HelperLike = {
    call: <T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> =>
      this.send<T>(cmd, args, timeoutMs),
    onEvent: (listener: (event: HelperEvent) => void): (() => void) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
    dispose: () => this.dispose(),
  }

  constructor(
    private readonly baseHelper: HelperLike,
    private readonly log: (message: string) => void = () => {},
    private readonly options: ElevatedHelperOptions = {},
  ) {}

  get active(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && !this.disposed)
  }

  async ensure(session: string, target: string, verb: string): Promise<HelperLike> {
    if (this.disposed) throw new Error('elevated computer-use helper is shut down')
    if (this.active) return this.proxy
    if (this.declinedSessions.has(session)) {
      throw new Error(
        `Cannot ${verb} ${target}: administrator elevation (UAC) was declined for this session. Hand this step to the user with show_user, or run DeepSeek Harness as administrator.`,
      )
    }
    this.connecting ??= this.connect(session, target, verb).finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  dispose(): void {
    this.disposed = true
    const sock = this.socket
    this.socket = undefined
    if (sock && !sock.destroyed) sock.destroy()
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('elevated computer-use helper shut down'))
      this.pending.delete(id)
    }
  }

  private async connect(session: string, target: string, verb: string): Promise<HelperLike> {
    const keyDir = this.options.keyDir ?? join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-computer-use')
    await mkdir(keyDir, { recursive: true })
    const pipeName = `dsh-cu-elev-${process.pid}-${randomBytes(6).toString('hex')}`
    const pipePath = `\\\\.\\pipe\\${pipeName}`
    const secret = randomBytes(32)
    const keyFile = join(keyDir, `elev-${randomBytes(8).toString('hex')}.key`)
    await writeFile(keyFile, secret.toString('hex'), { encoding: 'utf8', mode: 0o600 })

    let server: Server | undefined
    const timeoutMs = this.options.connectTimeoutMs ?? 20_000
    let connectedTimer: NodeJS.Timeout | undefined

    try {
      let resolveReady!: (socket: Socket) => void
      let rejectReady!: (error: Error) => void
      const readyPromise = new Promise<Socket>((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })

      let authenticatedSocket: Socket | undefined
      server = createServer(socket => {
        if (authenticatedSocket || this.disposed) {
          socket.destroy()
          return
        }
        const serverNonce = randomBytes(16).toString('hex')
        let buffer = ''
        let stage: 'hello' | 'ready' | 'open' = 'hello'
        socket.setEncoding('utf8')
        socket.write(`${JSON.stringify({ type: 'challenge', nonce: serverNonce })}\n`)

        const onLine = (line: string): void => {
          let msg: Record<string, unknown>
          try { msg = JSON.parse(line) as Record<string, unknown> } catch { socket.destroy(); return }
          if (stage === 'hello') {
            const mac = typeof msg.mac === 'string' ? msg.mac : ''
            const clientNonce = typeof msg.nonce === 'string' ? msg.nonce : ''
            if (msg.type !== 'hello' || !clientNonce || !sameHex(mac, hmacHex(secret, serverNonce))) {
              socket.destroy()
              return
            }
            authenticatedSocket = socket
            stage = 'ready'
            server?.close()
            socket.write(`${JSON.stringify({ type: 'welcome', mac: hmacHex(secret, clientNonce) })}\n`)
            return
          }
          if (stage === 'ready') {
            if (msg.event === 'ready') {
              stage = 'open'
              resolveReady(socket)
              return
            }
          }
          this.handleMessage(msg)
        }

        socket.on('data', (chunk: string) => {
          buffer += chunk
          let idx: number
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (line) onLine(line)
          }
        })
        socket.on('error', () => {
          if (authenticatedSocket === socket && stage !== 'open') {
            rejectReady(new Error('elevated helper pipe error during startup'))
          }
        })
        socket.on('close', () => {
          if (authenticatedSocket === socket && stage !== 'open') {
            rejectReady(new Error('elevated helper disconnected before ready'))
          }
          if (this.socket === socket) {
            this.socket = undefined
            for (const [id, entry] of this.pending) {
              clearTimeout(entry.timer)
              entry.reject(new Error('elevated computer-use helper disconnected'))
              this.pending.delete(id)
            }
          }
        })
      })

      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject)
        server!.listen(pipePath, () => {
          server!.off('error', reject)
          resolve()
        })
      })

      let launched: ElevatedLaunchResult
      if (this.options.launch) {
        launched = await this.options.launch(pipeName, keyFile)
      } else {
        const exe = await ensureHelperExe()
        launched = await this.baseHelper.call<ElevatedLaunchResult>('elevate_launch', { pipe: pipeName, keyFile, exe }, 60_000)
      }

      if (launched?.cancelled) {
        this.declinedSessions.add(session)
        throw new Error(
          `Cannot ${verb} ${target}: administrator elevation (UAC) was cancelled by the user. Hand this step to the user with show_user, or run DeepSeek Harness as administrator.`,
        )
      }
      if (!launched?.started) {
        throw new Error(`Failed to launch elevated helper for ${target}.`)
      }

      const socket = await Promise.race([
        readyPromise,
        new Promise<Socket>((_, reject) => {
          connectedTimer = setTimeout(() => reject(new Error('elevated computer-use helper timed out waiting to connect')), timeoutMs)
          connectedTimer.unref?.()
        }),
      ])

      if (this.disposed) {
        socket.destroy()
        throw new Error('elevated computer-use helper is shut down')
      }
      this.socket = socket
      this.log(`computer-use: elevated helper connected (${pipeName})`)
      return this.proxy
    } catch (error) {
      server?.close()
      throw error
    } finally {
      if (connectedTimer) clearTimeout(connectedTimer)
      void rm(keyFile, { force: true }).catch(() => {})
    }
  }

  private send<T>(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const socket = this.socket
    if (this.disposed || !socket || socket.destroyed) {
      return Promise.reject(new Error('elevated computer-use helper is not connected'))
    }
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`elevated computer-use helper timed out on "${cmd}"`))
        if (this.socket === socket) {
          this.socket = undefined
          socket.destroy()
        }
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      socket.write(`${JSON.stringify({ ...args, id, cmd })}\n`)
    })
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (typeof msg.event === 'string') {
      for (const listener of this.listeners) {
        try {
          listener({
            event: msg.event,
            ...(typeof msg.reason === 'string' ? { reason: msg.reason } : {}),
            ...(msg.data && typeof msg.data === 'object' ? { data: msg.data as Record<string, unknown> } : {}),
          })
        } catch { /* listener bug */ }
      }
      return
    }
    if (typeof msg.id !== 'number') return
    const entry = this.pending.get(msg.id)
    if (!entry) return
    this.pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.ok) entry.resolve(msg.result ?? null)
    else entry.reject(new Error(typeof msg.error === 'string' ? msg.error : 'elevated helper error'))
  }
}
