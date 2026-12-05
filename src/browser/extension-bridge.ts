/**
 * The plugin's end of the browser extension: the named pipe its native-messaging
 * host (the helper exe, copied as browser-host-<hash>.exe; see helper/BrowserHost.cs)
 * serves, and the one-click install that puts the extension, the host and its
 * registration in place.
 *
 * The host owns the pipe and the plugin connects to it: DSH may run elevated,
 * and a pipe an elevated process creates refuses the browser's processes.
 *
 * Both ends prove they hold the secret written at install time (an HMAC over
 * the other side's nonce) before any protocol message passes.
 */
import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageConnection, type CdpConnection } from './connection.js'
import type { ExtensionLike } from './lane.js'
import { pipeReady } from './pipe-probe.js'
import { ensureHelperExe } from '../helper-client.js'

export const HOST_NAME = 'com.copylee.dsh_computer_use'
export const EXTENSION_ID = 'jcbhdmbfgadmpmaamojffgkopehmkbad'
const REGISTRY_KEYS = {
  chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
}

function root(): string {
  return join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-computer-use')
}
export const extensionDir = (): string => join(root(), 'browser-extension')
const hostDir = (): string => join(root(), 'browser-host')
const secretPath = (): string => join(hostDir(), 'secret.key')
const manifestPath = (): string => join(hostDir(), `${HOST_NAME}.json`)

/** One pipe per Windows user, so two people on one machine never meet. */
export function pipeName(): string {
  const who = createHash('sha256').update(`${userInfo().username}\0${root()}`).digest('hex').slice(0, 12)
  return `\\\\.\\pipe\\dsh-computer-use-browser-${who}`
}

/** A folder at the package root (lib/ is one level down, src/browser/ two), found by a file it holds. */
function packageDir(name: 'extension'): string {
  const marker = 'manifest.json'
  const candidates = [`../${name}`, `../../${name}`, `../../../${name}`].map(rel => fileURLToPath(new URL(rel, import.meta.url)))
  return candidates.find(path => existsSync(join(path, marker)) && existsSync(join(path, '..', 'package.json'))) ?? candidates[0]!
}

let packagedVersion: Promise<string | undefined> | undefined
/** The extension version this plugin ships (and keeps in the folder the browser loads). */
function packagedExtensionVersion(): Promise<string | undefined> {
  packagedVersion ??= readFile(join(packageDir('extension'), 'manifest.json'), 'utf8')
    .then(text => { const v = (JSON.parse(text) as { version?: unknown }).version; return typeof v === 'string' ? v : undefined })
    .catch(() => undefined)
  return packagedVersion
}

async function treeHash(dir: string): Promise<string> {
  const hash = createHash('sha256')
  const walk = async (at: string): Promise<void> => {
    const entries = await readdir(at, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(at, entry.name)
      hash.update(entry.name).update('\0')
      if (entry.isDirectory()) await walk(path)
      else hash.update(await readFile(path)).update('\0')
    }
  }
  await walk(dir)
  return hash.digest('hex')
}

const hmac = (secret: Buffer, nonce: string): string => createHmac('sha256', secret).update(nonce).digest('hex')
const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** The relay to one browser's extension, as JSON lines over the host's pipe. */
class ExtensionConnection extends MessageConnection {
  product: string | undefined
  version: string | undefined

  constructor(private readonly socket: Socket, onHello: () => void) {
    super()
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        let message: Record<string, unknown>
        try { message = JSON.parse(line) as Record<string, unknown> } catch { continue }
        if (message.type === 'extension-hello') {
          this.product = typeof message.product === 'string' ? message.product : undefined
          this.version = typeof message.version === 'string' ? message.version : undefined
          onHello()
          continue
        }
        this.receive(message)
      }
    })
    socket.on('close', () => this.closedByPeer())
  }

  protected write(message: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify(message)}\n`)
  }

  /** A message for the extension itself rather than a protocol command. */
  tell(message: Record<string, unknown>): void {
    try { this.write(message) } catch { /* the pipe is going away */ }
  }

  close(): void {
    this.socket.destroy()
    this.closedByPeer()
  }
}

const CONNECT_TIMEOUT_MS = 2000

export class ExtensionBridge implements ExtensionLike {
  private started = false
  private connecting = false
  private readonly live: ExtensionConnection[] = []
  private retry: NodeJS.Timeout | undefined
  /** The connect in flight: a busy pipe (another DSH holds the host) makes Windows retry it for 30 s. */
  private attempt: Socket | undefined
  private disposed = false
  private readonly listeners = new Set<() => void>()

  constructor(private readonly log: (message: string) => void = () => {}, private readonly pollMs = 1500) {}

  /** The first browser that connected wins; another one waits until it goes. */
  get connection(): CdpConnection | undefined {
    return this.live.find(conn => !conn.closed && conn.product !== undefined)
  }

  get product(): string | undefined {
    return this.live.find(conn => !conn.closed && conn.product !== undefined)?.product
  }

  /** Called when a browser's extension comes up (BrowserLanes starts listening to it). */
  onConnect(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Look for a browser's host every pollMs while none is connected. */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.poll()
  }

  private poll(): void {
    if (this.disposed) return
    this.retry = setTimeout(() => this.poll(), this.pollMs)
    this.retry.unref?.()
    if (this.connecting || this.live.some(conn => !conn.closed)) return
    // No host, or another DSH window holds it: don't start a connect that Windows would hold for 30 s.
    if (pipeReady(pipeName()) === false) return
    this.connecting = true
    // No host yet (ENOENT), or another DSH window holds it (busy): try again next round.
    const socket = connect(pipeName())
    this.attempt = socket
    // Give up on a busy pipe quickly; it must neither hold up polling nor keep the process alive.
    const giveUp = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT_MS)
    giveUp.unref()
    socket.unref()
    socket.on('close', () => {
      clearTimeout(giveUp)
      if (this.attempt === socket) { this.attempt = undefined; this.connecting = false }
    })
    socket.on('error', () => { this.connecting = false })
    socket.once('connect', () => {
      clearTimeout(giveUp)
      socket.ref()
      if (this.attempt === socket) this.attempt = undefined
      this.accept(socket)
        .catch(() => socket.destroy())
        .finally(() => { this.connecting = false })
    })
  }

  private async accept(socket: Socket): Promise<void> {
    socket.setEncoding('utf8')
    const secret = Buffer.from((await readFile(secretPath(), 'utf8')).trim(), 'hex')
    const nonce = randomBytes(16).toString('hex')
    const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error('handshake timed out')), 5000)
      const onData = (chunk: string) => {
        buffer += chunk
        const at = buffer.indexOf('\n')
        if (at < 0) return
        clearTimeout(timer)
        socket.off('data', onData)
        try { resolve(JSON.parse(buffer.slice(0, at)) as Record<string, unknown>) } catch (error) { reject(error as Error) }
        const rest = buffer.slice(at + 1)
        if (rest) socket.unshift(rest)
      }
      socket.on('data', onData)
      socket.on('error', () => {})
      socket.write(`${JSON.stringify({ type: 'challenge', nonce })}\n`)
    })
    if (hello.type !== 'hello' || !same(hello.mac, hmac(secret, nonce)) || typeof hello.nonce !== 'string') {
      socket.destroy()
      return
    }
    socket.write(`${JSON.stringify({ type: 'welcome', mac: hmac(secret, hello.nonce) })}\n`)
    const conn = new ExtensionConnection(socket, () => {
      this.log(`browser extension connected: ${conn.product ?? '?'}`)
      // An extension older than the files the plugin keeps in its folder reloads itself once.
      void packagedExtensionVersion().then(version => {
        if (version && conn.version && conn.version !== version && !conn.closed) conn.tell({ type: 'expected-version', version })
      })
      if (this.connection === conn) for (const listener of this.listeners) listener()
    })
    this.live.push(conn)
    conn.onClose(() => {
      const index = this.live.indexOf(conn)
      if (index >= 0) this.live.splice(index, 1)
      // The next browser in line takes over.
      if (this.connection) for (const listener of this.listeners) listener()
    })
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.retry)
    this.attempt?.destroy()
    this.attempt = undefined
    for (const conn of this.live.splice(0)) conn.close()
  }
}

function reg(args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    execFile('reg.exe', args, { windowsHide: true, timeout: 10_000 }, error => resolve(!error))
  })
}

/**
 * Make `to` match `from` in place: changed files are copied, stale ones removed.
 * The folder itself never disappears, so a browser that has it loaded, or a
 * folder picker showing it, keeps seeing it.
 */
export async function syncTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  const wanted = new Set<string>()
  for (const entry of await readdir(from, { withFileTypes: true })) {
    wanted.add(entry.name.toLowerCase())
    const src = join(from, entry.name), dst = join(to, entry.name)
    if (entry.isDirectory()) { await syncTree(src, dst); continue }
    const [a, b] = await Promise.all([readFile(src), readFile(dst).catch(() => undefined)])
    if (!b || !a.equals(b)) await writeFile(dst, a)
  }
  for (const name of await readdir(to)) {
    if (!wanted.has(name.toLowerCase())) await rm(join(to, name), { recursive: true, force: true })
  }
}

export interface ExtensionInstallStatus {
  installed: boolean
  connected: boolean
  product?: string | undefined
  extensionDir: string
  extensionId: string
}

export async function extensionStatus(bridge: ExtensionBridge): Promise<ExtensionInstallStatus> {
  return {
    installed: existsSync(manifestPath()) && existsSync(join(extensionDir(), 'manifest.json')),
    connected: bridge.connection !== undefined,
    product: bridge.product,
    extensionDir: extensionDir(),
    extensionId: EXTENSION_ID,
  }
}

/** The host exe for a helper build: named by its build hash, so an update never overwrites one a browser is running. */
async function hostExe(): Promise<{ source: string; target: string }> {
  const source = await ensureHelperExe()
  const hash = basename(dirname(source)).replace(/^helper-/, '')
  return { source, target: join(hostDir(), `browser-host-${hash}.exe`) }
}

/**
 * Put the extension's files where the browser can load them, copy the helper
 * exe in as the host, write its secret and its manifest, and register it for
 * Chrome and Edge (per user, no admin rights).
 */
export async function installExtension(): Promise<void> {
  await syncTree(packageDir('extension'), extensionDir())
  await mkdir(hostDir(), { recursive: true })
  const exe = await hostExe()
  if (!existsSync(exe.target)) await copyFile(exe.source, exe.target)
  await writeFile(join(hostDir(), 'host.json'), JSON.stringify({ pipe: pipeName() }))
  if (!existsSync(secretPath())) await writeFile(secretPath(), randomBytes(32).toString('hex'))
  await writeFile(manifestPath(), JSON.stringify({
    name: HOST_NAME,
    description: 'DeepSeek Harness computer use: browser extension host',
    path: exe.target,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }, null, 2))
  for (const key of Object.values(REGISTRY_KEYS)) {
    if (!await reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath(), '/f'])) throw new Error(`Could not register the browser host (${key}).`)
  }
  // Older hosts: the Node script of 1.0.x and exes of earlier builds (skipped while a browser still runs one).
  for (const name of await readdir(hostDir()).catch(() => [] as string[])) {
    const old = name === 'browser-host.cmd' || name === 'browser-host.mjs' || (/^browser-host-.*\.exe$/i.test(name) && join(hostDir(), name) !== exe.target)
    if (old) await rm(join(hostDir(), name), { force: true }).catch(() => {})
  }
}

/** Keep an installed host in step with this plugin version (run at startup). */
export async function refreshExtensionInstall(): Promise<void> {
  if (!existsSync(manifestPath())) return
  const manifest = await readFile(manifestPath(), 'utf8').catch(() => '')
  const exe = await hostExe()
  const extension = await treeHash(packageDir('extension'))
  const installed = await treeHash(extensionDir())
  const stale = !existsSync(exe.target) || !manifest.includes(JSON.stringify(exe.target).slice(1, -1))
  if (stale || extension !== installed || existsSync(join(hostDir(), 'browser-host.cmd'))) await installExtension()
}

export async function uninstallExtension(): Promise<void> {
  for (const key of Object.values(REGISTRY_KEYS)) await reg(['delete', key, '/f'])
  await rm(hostDir(), { recursive: true, force: true })
  await rm(extensionDir(), { recursive: true, force: true })
}

/** Open the browser's extensions page (to load the unpacked folder) and the folder itself. */
export function openExtensionPages(browserPath: string | undefined): void {
  const page = /msedge\.exe$/i.test(browserPath ?? '') ? 'edge://extensions' : 'chrome://extensions'
  if (browserPath) execFile(browserPath, [page], { windowsHide: false }, () => {})
  execFile('explorer.exe', [extensionDir()], () => {})
}

