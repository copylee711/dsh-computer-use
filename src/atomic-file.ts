import { readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Write `file` through a temp file and a rename. On Windows the rename fails
 * while another process (a second DSH, an antivirus scan) has the target open,
 * so it is retried briefly; the temp file never outlives the call.
 */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, data)
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
        await sleep(40 * (attempt + 1))
      }
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

/** Remove `<file>.<pid>.tmp` leftovers older than a minute (from writes that died midway). */
export async function sweepTempFiles(file: string): Promise<void> {
  const dir = dirname(file), prefix = `${basename(file)}.`
  const names = await readdir(dir).catch(() => [] as string[])
  const cutoff = Date.now() - 60_000
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^\d+\.tmp$/.test(name.slice(prefix.length))) continue
    const path = join(dir, name)
    const info = await stat(path).catch(() => undefined)
    if (info && info.mtimeMs < cutoff) await rm(path, { force: true }).catch(() => {})
  }
}
