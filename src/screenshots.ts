/**
 * Screenshot cache housekeeping. Every screenshot is an image attachment in
 * DeepSeek Harness's content-addressed store (<DSH_HOME>/attachments/v1/objects/<2>/<sha256>),
 * which has no retention policy yet. Attachments still referenced by a session
 * must stay byte-for-byte (DSH verifies their hash, and a missing one fails the
 * whole turn), so only screenshots no request can need any more are removed:
 * ones this plugin made that no session, archive or plugin store references
 * (e.g. the session was deleted), and ones whose every occurrence in the
 * session logs was offloaded (`image/offload`, see retention.ts): an offloaded
 * image is sent as a text placeholder, so its bytes are never read again.
 */
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { sweepTempFiles, writeFileAtomic } from './atomic-file.js'

const HEX = /^[0-9a-f]{64}$/
/** Newly saved screenshots may not be in a session log yet. */
const GRACE_MS = 24 * 60 * 60_000
/** A screenshot seen offloaded is still left alone this long after it was (last) saved. */
const OFFLOADED_MIN_AGE_MS = 2 * 60_000
/** Places outside the session logs that can reference attachments. */
const OTHER_REFERENCE_DIRS = ['storages', 'rewind-snapshots', 'dsh-session-archive', 'task-board']
const MAX_SCANNED_FILE = 64 * 1024 * 1024

export interface ScreenshotStats {
  /** Screenshots this plugin knows about that still exist on disk. */
  count: number
  bytes: number
  /** Of those, the ones no longer referenced anywhere (safe to delete). */
  orphans: number
  orphanBytes: number
}

export interface CleanResult {
  removed: number
  bytes: number
}

interface Scan {
  /** Attachments some request may still need (a retained occurrence, or any other mention). */
  referenced: Set<string>
  /** Screenshots found in tool results of existing sessions (made before the index existed). */
  ours: Set<string>
  /** Attachments seen with at least one offloaded occurrence. */
  offloaded: Set<string>
}

interface FileScan extends Scan { mtimeMs: number; size: number }

type ZstdDecompress = (data: Uint8Array) => Buffer

export class ScreenshotCache {
  private index: Map<string, number> | undefined
  private saving: Promise<void> = Promise.resolve()
  private busy: Promise<unknown> = Promise.resolve()
  /** Parsed session logs keyed by path, reused while their size and mtime stay the same. */
  private files = new Map<string, FileScan>()
  private soon: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly dshHome = process.env.DSH_HOME || join(homedir(), '.dsh'),
    private readonly indexFile = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'dsh-computer-use', 'screenshots.json'),
    private readonly log: (message: string) => void = () => {},
  ) {}

  private get objects(): string {
    return join(this.dshHome, 'attachments', 'v1', 'objects')
  }

  private path(hex: string): string {
    return join(this.objects, hex.slice(0, 2), hex)
  }

  /** Remember a screenshot attachment ("sha256:<hex>") this plugin saved. */
  record(attachmentId: string): void {
    const hex = attachmentId.replace(/^sha256:/, '')
    if (!HEX.test(hex)) return
    void this.load().then(index => {
      index.set(hex, Date.now())
      this.persist()
    }).catch(() => {})
  }

  async stats(): Promise<ScreenshotStats> {
    return this.exclusive(async () => {
      const { candidates, orphans } = await this.classify()
      const sizes = await Promise.all([...candidates].map(hex => this.size(hex)))
      let count = 0, bytes = 0, orphanCount = 0, orphanBytes = 0
      ;[...candidates].forEach((hex, i) => {
        const size = sizes[i]
        if (size === undefined) return
        count++
        bytes += size
        if (orphans.has(hex)) { orphanCount++; orphanBytes += size }
      })
      return { count, bytes, orphans: orphanCount, orphanBytes }
    })
  }

  /** Run `clean()` once, `delayMs` after the last call (screenshots were just offloaded). */
  cleanSoon(delayMs = 3 * 60_000): void {
    if (this.soon) clearTimeout(this.soon)
    this.soon = setTimeout(() => {
      this.soon = undefined
      void this.clean().catch(error => this.log(`screenshot cleanup skipped: ${String(error)}`))
    }, delayMs)
    this.soon.unref?.()
  }

  dispose(): void {
    if (this.soon) clearTimeout(this.soon)
    this.soon = undefined
  }

  /** Delete screenshots no request can need any more. */
  async clean(): Promise<CleanResult> {
    return this.exclusive(async () => {
      const { orphans } = await this.classify()
      const index = await this.load()
      let removed = 0, bytes = 0
      for (const hex of orphans) {
        const size = await this.size(hex)
        if (size !== undefined) {
          try {
            const file = this.path(hex)
            await chmod(file, 0o666).catch(() => {}) // the store writes objects read-only
            await unlink(file)
            removed++
            bytes += size
          } catch (error) {
            this.log(`screenshot cleanup: ${String(error)}`)
            continue
          }
        }
        index.delete(hex)
      }
      this.persist()
      await this.saving
      if (removed > 0) this.log(`screenshot cleanup: removed ${removed} screenshots (${(bytes / 1048576).toFixed(1)} MB)`)
      return { removed, bytes }
    })
  }

  // ------------------------------------------------------------- internals

  private async classify(): Promise<{ candidates: Set<string>; orphans: Set<string> }> {
    const index = await this.load()
    const scan = await this.scan()
    // Screenshots seen in session logs join the index, so they are recognised once their session is gone.
    let added = false
    for (const hex of scan.ours) {
      if (!index.has(hex)) { index.set(hex, 0); added = true }
    }
    if (added) this.persist()
    const now = Date.now()
    const candidates = new Set(index.keys())
    const orphans = new Set<string>()
    for (const [hex, savedAt] of index) {
      if (scan.referenced.has(hex)) continue
      const age = savedAt > 0 ? now - savedAt : Infinity
      const grace = scan.offloaded.has(hex) ? OFFLOADED_MIN_AGE_MS : GRACE_MS
      if (age < grace) continue
      orphans.add(hex)
    }
    return { candidates, orphans }
  }

  /** Every attachment id referenced anywhere DSH keeps conversation state. */
  private async scan(): Promise<Scan> {
    const zstd = (zlib as unknown as { zstdDecompressSync?: ZstdDecompress }).zstdDecompressSync
    if (typeof zstd !== 'function') throw new Error('This runtime cannot read DeepSeek Harness session logs (no zstd); cleanup skipped.')
    const referenced = new Set<string>()
    const ours = new Set<string>()
    const offloaded = new Set<string>()
    const seen = new Set<string>()
    const merge = (part: Scan): void => {
      for (const hex of part.referenced) referenced.add(hex)
      for (const hex of part.ours) ours.add(hex)
      for (const hex of part.offloaded) offloaded.add(hex)
    }
    const sessions = join(this.dshHome, 'sessions')
    for (const file of await walk(sessions)) {
      seen.add(file)
      let info
      try { info = await stat(file) } catch { continue } // removed while scanning
      const cached = this.files.get(file)
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) { merge(cached); continue }
      const text = await readText(file, zstd)
      if (text === undefined) throw new Error(`Could not read ${file}; cleanup skipped to stay safe.`)
      const part = { referenced: new Set<string>(), ours: new Set<string>(), offloaded: new Set<string>() }
      collectLog(text, part.referenced, part.ours, part.offloaded)
      this.files.set(file, { ...part, mtimeMs: info.mtimeMs, size: info.size })
      merge(part)
    }
    for (const file of this.files.keys()) if (!seen.has(file)) this.files.delete(file)
    // Anything mentioned elsewhere is kept, offloaded or not.
    for (const dir of OTHER_REFERENCE_DIRS) {
      for (const file of await walk(join(this.dshHome, dir))) {
        const text = await readText(file, zstd)
        if (text !== undefined) collect(text, referenced, ours)
      }
    }
    for (const hex of referenced) offloaded.delete(hex)
    return { referenced, ours, offloaded }
  }

  private async size(hex: string): Promise<number | undefined> {
    try { return (await stat(this.path(hex))).size } catch { return undefined }
  }

  private async load(): Promise<Map<string, number>> {
    if (this.index) return this.index
    void sweepTempFiles(this.indexFile)
    try {
      const raw = JSON.parse(await readFile(this.indexFile, 'utf8')) as { screenshots?: Record<string, number> }
      this.index = new Map(Object.entries(raw.screenshots ?? {}).filter(([hex]) => HEX.test(hex)))
    } catch {
      this.index = new Map()
    }
    return this.index
  }

  private persist(): void {
    const index = this.index
    if (!index) return
    this.saving = this.saving.then(async () => {
      await mkdir(join(this.indexFile, '..'), { recursive: true })
      await writeFileAtomic(this.indexFile, JSON.stringify({ version: 1, screenshots: Object.fromEntries(index) }))
    }).catch(error => this.log(`screenshot index: ${String(error)}`))
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.busy.then(task, task)
    this.busy = run.catch(() => {})
    return run
  }
}

/** Ids in `text`; ids of our own screenshots (tool results named screenshot.jpg) also go to `ours`. */
export function collect(text: string, referenced: Set<string>, ours: Set<string>): void {
  for (const match of text.matchAll(/sha256:([0-9a-f]{64})/g)) referenced.add(match[1]!)
  for (const line of text.split('\n')) {
    if (!line.includes('"tool/result"') || !line.includes('"screenshot.jpg"')) continue
    for (const match of line.matchAll(/"attachmentId":"sha256:([0-9a-f]{64})"[^{}]*?"name":"screenshot\.jpg"/g)) ours.add(match[1]!)
  }
}

const SHA = /sha256:([0-9a-f]{64})/g

interface ImageBlockJson { type?: unknown; offloaded?: unknown; attachment?: { attachmentId?: unknown; name?: unknown } }

function contentOf(event: { type?: unknown; data?: unknown }): unknown[] | undefined {
  const data = event.data as { content?: unknown; message?: { content?: unknown } } | undefined
  const content = event.type === 'tool/result' ? data?.message?.content : event.type === 'user/message' ? data?.content : undefined
  return Array.isArray(content) ? content : undefined
}

/**
 * Read one session log. An image occurrence (message seq, top-level image
 * index) named by an `image/offload` event is offloaded; every other mention
 * of an attachment, in any event, keeps it referenced. Lines that do not parse
 * keep everything they mention.
 */
export function collectLog(text: string, referenced: Set<string>, ours: Set<string>, offloaded: Set<string>): void {
  const occurrences = new Map<number, string[]>()
  const marks = new Set<string>()
  for (const line of text.split('\n')) {
    const mentionsAttachment = line.includes('sha256:')
    if (!mentionsAttachment && !line.includes('"image/offload"')) continue
    let event: { type?: unknown; seq?: unknown; data?: unknown }
    try { event = JSON.parse(line) } catch {
      for (const match of line.matchAll(SHA)) referenced.add(match[1]!)
      continue
    }
    if (event.type === 'image/offload') {
      const targets = (event.data as { targets?: unknown } | undefined)?.targets
      if (Array.isArray(targets)) {
        for (const target of targets as { seq?: unknown; imageIndexes?: unknown }[]) {
          if (typeof target?.seq !== 'number' || !Array.isArray(target.imageIndexes)) continue
          for (const index of target.imageIndexes) if (typeof index === 'number') marks.add(`${target.seq}:${index}`)
        }
      }
      for (const match of line.matchAll(SHA)) referenced.add(match[1]!)
      continue
    }
    if (!mentionsAttachment) continue
    const content = contentOf(event)
    const images: string[] = []
    const counted = new Map<string, number>()
    if (content !== undefined) {
      // Without a seq no image/offload event can name these occurrences: they stay referenced.
      const addressable = typeof event.seq === 'number'
      for (const block of content as ImageBlockJson[]) {
        if (block?.type !== 'image') continue
        const id = String(block.attachment?.attachmentId ?? '')
        const hex = id.startsWith('sha256:') ? id.slice(7) : ''
        if (!HEX.test(hex)) { images.push(''); continue }
        if (event.type === 'tool/result' && block.attachment?.name === 'screenshot.jpg') ours.add(hex)
        if (!addressable) continue
        images.push(block.offloaded === true ? '' : hex) // already offloaded in the message itself
        if (block.offloaded === true) offloaded.add(hex)
        counted.set(hex, (counted.get(hex) ?? 0) + 1)
      }
      if (addressable) occurrences.set(event.seq as number, images)
    }
    // Mentions beyond the image blocks themselves (text, metadata) keep the attachment.
    const mentions = new Map<string, number>()
    for (const match of line.matchAll(SHA)) mentions.set(match[1]!, (mentions.get(match[1]!) ?? 0) + 1)
    for (const [hex, n] of mentions) if (n > (counted.get(hex) ?? 0)) referenced.add(hex)
  }
  for (const [seq, images] of occurrences) {
    images.forEach((hex, index) => {
      if (!HEX.test(hex)) return
      if (marks.has(`${seq}:${index}`)) offloaded.add(hex)
      else referenced.add(hex)
    })
  }
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  let entries: import('node:fs').Dirent[]
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walk(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** File text; zstd logs are a sequence of frames (decoded one by one). */
async function readText(file: string, zstd: ZstdDecompress): Promise<string | undefined> {
  try {
    if ((await stat(file)).size > MAX_SCANNED_FILE) return ''
    const data = await readFile(file)
    if (!file.endsWith('.zstd')) return data.toString('utf8')
    return decodeFrames(data, zstd)
  } catch {
    return undefined
  }
}

/** Split at frame magics; when a split falls inside a frame, merge with the next piece and retry. */
export function decodeFrames(data: Buffer, zstd: ZstdDecompress): string | undefined {
  const starts: number[] = []
  for (let i = data.indexOf(ZSTD_MAGIC); i >= 0; i = data.indexOf(ZSTD_MAGIC, i + 1)) starts.push(i)
  if (starts.length === 0) return data.length === 0 ? '' : undefined
  const parts: Buffer[] = []
  let from = 0
  while (from < starts.length) {
    let decoded: Buffer | undefined
    let to = from + 1
    for (; to <= starts.length; to++) {
      try {
        decoded = zstd(data.subarray(starts[from]!, starts[to] ?? data.length))
        break
      } catch { /* the next magic was inside this frame */ }
    }
    if (decoded === undefined) return undefined
    parts.push(decoded)
    from = to
  }
  return Buffer.concat(parts).toString('utf8')
}
