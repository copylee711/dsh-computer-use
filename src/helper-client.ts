/**
 * Builds and drives the Windows helper (helper/*.cs): compiled once
 * with the in-box .NET Framework csc.exe into a per-source-hash cache folder,
 * then kept running and spoken to as JSON lines over stdio.
 */
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface HelperEvent { event: string; reason?: string; data?: Record<string, unknown> }

export interface HelperLike {
  call<T = unknown>(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>
  onEvent(listener: (event: HelperEvent) => void): () => void
  dispose(): void
}

const REFERENCES = [
  'System.dll', 'System.Core.dll', 'Microsoft.CSharp.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll',
  'System.Web.Extensions.dll', 'UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll',
]

/** A file in helper/ at the package root: one level up from lib/ or src/, two from lib/types/. */
export function helperAssetPath(name: string): string {
  const candidates = [`../helper/${name}`, `../../helper/${name}`].map(rel => fileURLToPath(new URL(rel, import.meta.url)))
  return candidates.find(path => existsSync(path)) ?? candidates[0]!
}

export function helperSourcePath(): string {
  return helperAssetPath('Program.cs')
}

/** All modular C# 5 source files under `helper/` compiled together into `cu-helper.exe`. */
export function helperSourceFiles(): string[] {
  const dir = dirname(helperSourcePath())
  if (!existsSync(dir)) return [helperSourcePath()]
  const files = readdirSync(dir)
    .filter(name => name.endsWith('.cs'))
    .sort((a, b) => a.localeCompare(b))
    .map(name => join(dir, name))
  return files.length > 0 ? files : [helperSourcePath()]
}

function frameworkDir(): string {
  const windir = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  for (const arch of ['Framework64', 'Framework']) {
    const dir = join(windir, 'Microsoft.NET', arch, 'v4.0.30319')
    if (existsSync(join(dir, 'csc.exe'))) return dir
  }
  throw new Error('The .NET Framework 4 C# compiler (csc.exe) was not found. It ships with Windows 10/11; enable ".NET Framework 4.8" in Windows Features.')
}

function cacheRoot(): string {
  return join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-computer-use')
}

let building: Promise<string> | undefined

/** Compile the helper if this source set has no cached exe yet; returns the exe path. */
export async function ensureHelperExe(sources: string | readonly string[] = helperSourceFiles()): Promise<string> {
  const files = Array.isArray(sources) ? [...sources] : [sources]
  building ??= (async () => {
    const hasher = createHash('sha256')
    for (const file of files) {
      hasher.update(basename(file)).update('\0').update(await readFile(file)).update('\0')
    }
    const hash = hasher.digest('hex').slice(0, 12)
    const dir = join(cacheRoot(), `helper-${hash}`)
    const exe = join(dir, 'cu-helper.exe')
    if (existsSync(exe)) return exe
    await mkdir(dir, { recursive: true })
    const fw = frameworkDir()
    const temp = join(dir, `build-${process.pid}-${Date.now()}.exe`)
    const args = [
      '-nologo', '-optimize+', '-target:exe', `-out:${temp}`, `-lib:${join(fw, 'WPF')}`,
      ...REFERENCES.map(ref => `-r:${ref}`), ...files,
    ]
    await new Promise<void>((resolve, reject) => {
      execFile(join(fw, 'csc.exe'), args, { windowsHide: true, timeout: 120_000 }, (error, stdout) => {
        if (error) reject(new Error(`Compiling the computer-use helper failed: ${String(stdout).trim() || error.message}`))
        else resolve()
      })
    })
    try {
      await rename(temp, exe)
    } catch (error) {
      // Another host process won the race; its exe is identical.
      await rm(temp, { force: true })
      if (!existsSync(exe)) throw error
    }
    return exe
  })()
  try {
    return await building
  } catch (error) {
    building = undefined
    throw error
  }
}

/**
 * Set once the unsigned exe has been refused: Smart App Control blocks it with
 * ERROR_ACCESS_DISABLED_BY_POLICY, which libuv reports as UNKNOWN. From then on
 * the same assembly runs inside the signed powershell.exe (helper/host.ps1).
 */
let hostedHelper = false

const POLICY_CODES = new Set(['UNKNOWN', 'EACCES', 'EPERM'])

function isPolicyBlock(error: unknown): boolean {
  return POLICY_CODES.has(String((error as NodeJS.ErrnoException | undefined)?.code)) && (error as NodeJS.ErrnoException).syscall?.startsWith('spawn') === true
}

function powershellPath(): string {
  const windir = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  return join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** For the smoke script: run the helper inside powershell.exe from the start. */
export function useHostedHelper(on = true): void {
  hostedHelper = on
}

interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; child: ChildProcessWithoutNullStreams }

let lagProbe: NodeJS.Timeout | undefined

export class HelperClient implements HelperLike {
  private child: ChildProcessWithoutNullStreams | undefined
  private starting: Promise<ChildProcessWithoutNullStreams> | undefined
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Set<(event: HelperEvent) => void>()
  private readonly cardChildren = new WeakSet<ChildProcessWithoutNullStreams>()
  private readonly overlayChildren = new WeakSet<ChildProcessWithoutNullStreams>()
  private nextId = 0
  private disposed = false
  /** The helper's last "still running" report: which command, and where it was. */
  private slow: { cmd: string; phase: string } | undefined

  constructor(private readonly log: (message: string) => void = () => {}) {}

  onEvent(listener: (event: HelperEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async call<T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    const trace = process.env.DSH_CU_TRACE
    if (!trace) return this.send<T>(cmd, args, timeoutMs)
    if (!lagProbe) {
      let last = Date.now()
      lagProbe = setInterval(() => {
        const now = Date.now()
        if (now - last > 120) try { appendFileSync(trace, `${last} LAG ${now - last - 50} -\n`) } catch {}
        last = now
      }, 50)
      lagProbe.unref()
    }
    const t0 = Date.now()
    const done = (ok: string): void => { try { appendFileSync(trace, `${t0} ${cmd} ${Date.now() - t0} ${ok}\n`) } catch {} }
    return this.send<T>(cmd, args, timeoutMs).then(v => { done('ok'); return v }, (e: unknown) => { done('err'); throw e })
  }

  private async send<T>(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (this.disposed) throw new Error('computer-use helper is shut down')
    const child = await this.ensure()
    if (this.disposed) throw new Error('computer-use helper is shut down')
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const stuck = this.slow?.cmd === cmd && this.slow.phase ? ` (stuck at ${this.slow.phase})` : ''
        reject(new Error(`computer-use helper timed out on "${cmd}"${stuck}`))
        // The helper handles one command at a time; a stuck one blocks the rest.
        this.kill()
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, child })
      // Also recover card state and system cursor if the helper dies abnormally while active.
      if (cmd === 'window_card') this.cardChildren.add(child)
      else if (cmd === 'overlay_show') this.overlayChildren.add(child)
      else if (cmd === 'overlay_hide') this.overlayChildren.delete(child)
      child.stdin.write(`${JSON.stringify({ ...args, id, cmd })}\n`)
    })
  }

  dispose(): void {
    this.disposed = true
    this.kill()
  }

  private kill(): void {
    const child = this.child
    this.child = undefined
    this.starting = undefined
    if (child && child.exitCode === null) {
      try { child.stdin.end() } catch { /* already closed */ }
      setTimeout(() => { if (child.exitCode === null) child.kill() }, 800).unref()
    }
  }

  private ensure(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child && this.child.exitCode === null) return Promise.resolve(this.child)
    this.starting ??= this.start().catch((error: unknown) => {
      this.starting = undefined
      throw error
    })
    return this.starting
  }

  private async start(): Promise<ChildProcessWithoutNullStreams> {
    const exe = await ensureHelperExe()
    if (!hostedHelper) {
      try {
        return await this.launch(exe, [])
      } catch (error) {
        if (!isPolicyBlock(error)) throw error
        this.log(`starting cu-helper.exe was refused (${(error as NodeJS.ErrnoException).code ?? 'unknown'}); running it inside powershell.exe instead`)
        hostedHelper = true
      }
    }
    try {
      return await this.launch(powershellPath(), [
        '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', helperAssetPath('host.ps1'), exe,
      ])
    } catch (error) {
      throw new Error(
        `The computer-use helper could not be started (${error instanceof Error ? error.message : String(error)}). `
        + 'Windows refused to run the helper this plugin compiles (cu-helper.exe), and running it inside powershell.exe failed too. '
        + 'Smart App Control or another application control policy is the usual cause: '
        + 'see Event Viewer > Applications and Services Logs > Microsoft > Windows > CodeIntegrity > Operational.',
      )
    }
  }

  private async launch(command: string, args: string[]): Promise<ChildProcessWithoutNullStreams> {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buffer = ''
    let ready: (() => void) | undefined
    const readyPromise = new Promise<void>((resolve, reject) => {
      ready = resolve
      child.once('error', reject)
      setTimeout(() => reject(new Error('computer-use helper did not start')), 15_000).unref()
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line) this.handle(line, () => ready?.())
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => this.log(`helper stderr: ${chunk.trim()}`))
    child.on('exit', code => {
      if (this.child === child) {
        this.child = undefined
        this.starting = undefined
      }
      for (const [id, entry] of this.pending) {
        if (entry.child !== child) continue
        clearTimeout(entry.timer)
        entry.reject(new Error(`computer-use helper exited (code ${String(code)})`))
        this.pending.delete(id)
      }
      const hadOverlay = this.overlayChildren.delete(child)
      const hadCard = this.cardChildren.delete(child)
      if (!this.disposed) {
        const reason = code === null ? 'killed' : String(code)
        for (const listener of this.listeners) {
          try { listener({ event: 'helper_exit', reason }) } catch { /* listener bug */ }
        }
      }
      // Starting a replacement restores orphaned HWND snapshots before ready.
      // No retry loop: a helper that fails at startup has no cardChildren entry.
      if ((hadCard || hadOverlay) && (!this.disposed || code !== 0)) {
        const recovery = this.disposed ? new HelperClient(this.log) : this
        void recovery.call('window_recover')
          .catch(error => { if (!recovery.disposed) this.log(`recover host window: ${String(error)}`) })
          .finally(() => { if (recovery !== this) recovery.dispose() })
      }
    })
    await readyPromise
    this.child = child
    if (this.disposed) {
      this.kill()
      throw new Error('computer-use helper is shut down')
    }
    return child
  }

  private handle(line: string, onReady: () => void): void {
    let message: { id?: number | null; ok?: boolean; result?: unknown; error?: string; event?: string; reason?: string; data?: Record<string, unknown> }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      this.log(`helper sent a non-JSON line: ${line.slice(0, 200)}`)
      return
    }
    if (typeof message.event === 'string') {
      if (message.event === 'ready') { onReady(); return }
      if (message.event === 'slow_command' && message.data) {
        const phase = typeof message.data.phase === 'string' ? message.data.phase : ''
        this.slow = { cmd: String(message.data.cmd ?? ''), phase }
        this.log(`helper command "${this.slow.cmd}" still running after ${String(message.data.ms)} ms${phase ? ` (at ${phase})` : ''}`)
        const trace = process.env.DSH_CU_TRACE
        if (trace) try { appendFileSync(trace, `${Date.now()} SLOW ${this.slow.cmd} ${phase || '-'}\n`) } catch {}
      }
      for (const listener of this.listeners) {
        try {
          listener({
            event: message.event,
            ...(message.reason === undefined ? {} : { reason: message.reason }),
            ...(message.data !== undefined && message.data !== null && typeof message.data === 'object' ? { data: message.data } : {}),
          })
        } catch { /* listener bug */ }
      }
      return
    }
    if (typeof message.id !== 'number') return
    this.slow = undefined // whatever was slow has finished
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.ok) entry.resolve(message.result ?? null)
    else entry.reject(new Error(message.error ?? 'helper error'))
  }
}
