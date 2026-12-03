import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sweepTempFiles, writeFileAtomic } from '../src/atomic-file.js'

describe('atomic file writes', () => {
  it('writes the file and leaves no temp file behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-atomic-'))
    const file = join(dir, 'sessions.json')
    await writeFileAtomic(file, '{"a":1}')
    await writeFileAtomic(file, '{"a":2}')
    expect(readFileSync(file, 'utf8')).toBe('{"a":2}')
    expect(readdirSync(dir)).toEqual(['sessions.json'])
  })

  it('removes the temp file when the rename fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-atomic-'))
    const file = join(dir, 'missing', 'sessions.json')
    await expect(writeFileAtomic(file, 'x')).rejects.toThrow()
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false)
  })

  it('sweeps only old leftovers of that file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-atomic-'))
    const file = join(dir, 'sessions.json')
    const old = join(dir, 'sessions.json.123.tmp'), fresh = join(dir, 'sessions.json.456.tmp'), other = join(dir, 'other.json.1.tmp')
    for (const f of [old, fresh, other]) writeFileSync(f, 'x')
    const past = new Date(Date.now() - 5 * 60_000)
    utimesSync(old, past, past); utimesSync(other, past, past)
    await sweepTempFiles(file)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })
})
