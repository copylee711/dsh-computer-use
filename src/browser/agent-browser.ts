/**
 * The agent browser: a Chrome or Edge of the plugin's own, with its own
 * profile, driven over --remote-debugging-pipe (no port another program could
 * reach). Its window sits off screen and Chromium is told not to pause pages
 * it considers hidden, so the agent works in it while the user keeps the
 * screen; `show` brings it on screen when the user has to step in (a login).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PipeConnection, type CdpConnection } from './connection.js'

export type AgentBrowserKind = 'auto' | 'chrome' | 'edge'

/** Where the window waits while the agent works: far off every display. */
export const OFFSCREEN = { left: -32000, top: -32000 }
export const WINDOW_SIZE = { width: 1280, height: 900 }

export function chromiumFlags(profile: string): string[] {
  return [
    '--remote-debugging-pipe',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    // Keep pages running while the window is off screen or covered.
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    `--window-position=${OFFSCREEN.left},${OFFSCREEN.top}`,
    `--window-size=${WINDOW_SIZE.width},${WINDOW_SIZE.height}`,
    'about:blank',
  ]
}

function candidates(kind: AgentBrowserKind): Array<{ kind: 'chrome' | 'edge'; path: string }> {
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const local = process.env.LOCALAPPDATA ?? ''
  const chrome = [join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), ...(local ? [join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : [])]
    .map(path => ({ kind: 'chrome' as const, path }))
  const edge = [join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
    .map(path => ({ kind: 'edge' as const, path }))
  return kind === 'edge' ? [...edge, ...chrome] : [...chrome, ...edge]
}

export function findBrowser(kind: AgentBrowserKind, exists: (path: string) => boolean = existsSync): { kind: 'chrome' | 'edge'; path: string } | undefined {
  return candidates(kind).find(item => exists(item.path))
}

function profileRoot(): string {
  return join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-computer-use', 'agent-browser')
}

export class AgentBrowser {
  private child: ChildProcess | undefined
  private connection: CdpConnection | undefined
  private starting: Promise<CdpConnection> | undefined
  /** Which browser runs now. */
  info: { kind: 'chrome' | 'edge'; path: string; pid: number } | undefined

  constructor(private readonly kind: () => AgentBrowserKind, private readonly log: (message: string) => void = () => {}) {}

  get running(): boolean {
    return this.connection !== undefined && !this.connection.closed
  }

  /** The connection, starting the browser if needed. */
  async connect(): Promise<CdpConnection> {
    if (this.connection && !this.connection.closed) return this.connection
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async start(): Promise<CdpConnection> {
    const found = findBrowser(this.kind())
    if (!found) throw new Error('Neither Chrome nor Edge was found for the agent browser.')
    const profile = join(profileRoot(), found.kind)
    await mkdir(profile, { recursive: true })
    const child = spawn(found.path, chromiumFlags(profile), { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: false })
    const out = child.stdio[3] as NodeJS.WritableStream | null
    const input = child.stdio[4] as NodeJS.ReadableStream | null
    if (!out || !input) { child.kill(); throw new Error('Could not open the agent browser’s DevTools pipe.') }
    const connection = new PipeConnection(out, input)
    child.on('exit', () => { connection.close(); if (this.child === child) { this.child = undefined; this.info = undefined } })
    child.on('error', error => { this.log(`agent browser: ${error.message}`); connection.close() })
    try {
      await connection.send('Browser.getVersion', {}, undefined, 20_000)
    } catch (error) {
      child.kill()
      throw new Error(`The agent browser did not start (${error instanceof Error ? error.message : String(error)}). If it is already open from an earlier session, close it and retry.`)
    }
    this.child = child
    this.connection = connection
    this.info = { ...found, pid: child.pid ?? 0 }
    return connection
  }

  /** Close the agent browser (its profile, logins included, stays on disk). */
  async stop(): Promise<void> {
    const connection = this.connection
    this.connection = undefined
    if (connection && !connection.closed) await connection.send('Browser.close', {}, undefined, 3000).catch(() => undefined)
    connection?.close()
    this.child?.kill()
    this.child = undefined
    this.info = undefined
  }
}
