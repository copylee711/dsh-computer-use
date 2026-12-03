/**
 * The plugin's end of the browser extension: a named pipe the extension's
 * native-messaging host (host/browser-host.mjs) connects to, and the one-click
 * install that puts the extension, the host and its registration in place.
 *
 * Both ends prove they hold the secret written at install time (an HMAC over
 * the other side's nonce) before any protocol message passes.
 */
import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageConnection, type CdpConnection } from './connection.js'
import type { ExtensionLike } from './lane.js'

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
function packageDir(name: 'extension' | 'host'): string {
  const marker = name === 'extension' ? 'manifest.json' : 'browser-host.mjs'
  const candidates = [`../${name}`, `../../${name}`, `../../../${name}`].map(rel => fileURLToPath(new URL(rel, import.meta.url)))
  return candidates.find(path => existsSync(join(path, marker)) && existsSync(join(path, '..', 'package.json'))) ?? candidates[0]!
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

  close(): void {
    this.socket.destroy()
    this.closedByPeer()
  }
}

export class ExtensionBridge implements ExtensionLike {
  private server: Server | undefined
  private readonly live: ExtensionConnection[] = []
  private retry: NodeJS.Timeout | undefined
  private disposed = false
  private readonly listeners = new Set<() => void>()

  constructor(private readonly log: (message: string) => void = () => {}) {}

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

  start(): void {
    if (this.server || this.disposed) return
    const server = createServer(socket => { this.accept(socket).catch(() => socket.destroy()) })
    server.on('error', (error: NodeJS.ErrnoException) => {
      // Another DSH window already listens: try again later, it may close.
      this.server = undefined
      if (error.code !== 'EADDRINUSE') this.log(`browser extension pipe: ${error.message}`)
      if (!this.disposed) this.retry = setTimeout(() => this.start(), 15_000)
    })
    server.listen(pipeName())
    this.server = server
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
    for (const conn of this.live.splice(0)) conn.close()
    this.server?.close()
    this.server = undefined
  }
}

function reg(args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    execFile('reg.exe', args, { windowsHide: true, timeout: 10_000 }, error => resolve(!error))
  })
}

async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.isDirectory()) await copyTree(join(from, entry.name), join(to, entry.name))
    else await copyFile(join(from, entry.name), join(to, entry.name))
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

/**
 * Put the extension's files where the browser can load them, write the host
 * (run by this same Node), its secret and its manifest, and register it for
 * Chrome and Edge (per user, no admin rights).
 */
export async function installExtension(): Promise<void> {
  await rm(extensionDir(), { recursive: true, force: true })
  await copyTree(packageDir('extension'), extensionDir())
  await mkdir(hostDir(), { recursive: true })
  await copyFile(join(packageDir('host'), 'browser-host.mjs'), join(hostDir(), 'browser-host.mjs'))
  await writeFile(join(hostDir(), 'host.json'), JSON.stringify({ pipe: pipeName() }))
  if (!existsSync(secretPath())) await writeFile(secretPath(), randomBytes(32).toString('hex'))
  const cmd = join(hostDir(), 'browser-host.cmd')
  // ELECTRON_RUN_AS_NODE lets an Electron-hosted DSH's executable run the script as plain Node.
  await writeFile(cmd, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${join(hostDir(), 'browser-host.mjs')}" %*\r\n`)
  await writeFile(manifestPath(), JSON.stringify({
    name: HOST_NAME,
    description: 'DeepSeek Harness computer use: browser extension host',
    path: cmd,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }, null, 2))
  for (const key of Object.values(REGISTRY_KEYS)) {
    if (!await reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath(), '/f'])) throw new Error(`Could not register the browser host (${key}).`)
  }
}

/** Keep an installed host in step with this plugin version and Node (run at startup). */
export async function refreshExtensionInstall(): Promise<void> {
  if (!existsSync(manifestPath())) return
  const cmd = join(hostDir(), 'browser-host.cmd')
  const current = await readFile(cmd, 'utf8').catch(() => '')
  const extension = await treeHash(packageDir('extension'))
  const installed = await treeHash(extensionDir())
  const host = await readFile(join(packageDir('host'), 'browser-host.mjs'), 'utf8').catch(() => '')
  const installedHost = await readFile(join(hostDir(), 'browser-host.mjs'), 'utf8').catch(() => '')
  if (!current.includes(process.execPath) || extension !== installed || host !== installedHost) await installExtension()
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

