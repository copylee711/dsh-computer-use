import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { PipeConnection } from '../src/browser/connection.js'

/** A writable whose peer has gone away: every write fails with EPIPE. */
function brokenPipe(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -4047, syscall: 'write' }))
    },
  })
}

describe('PipeConnection when the pipe closes', () => {
  it('rejects the send and closes the connection instead of crashing on an unhandled EPIPE', async () => {
    const conn = new PipeConnection(brokenPipe(), new PassThrough())
    await expect(conn.send('Browser.getVersion')).rejects.toThrow(/closed/i)
    expect(conn.closed).toBe(true)
  })

  it('rejects a send on a destroyed writable and closes the connection', async () => {
    const out = new Writable({ write(_chunk, _encoding, callback) { callback() } })
    out.destroy()
    const conn = new PipeConnection(out, new PassThrough())
    await expect(conn.send('Browser.getVersion')).rejects.toThrow(/closed/i)
    expect(conn.closed).toBe(true)
  })

  it('rejects pending sends when the writable side is destroyed', async () => {
    const out = new Writable({ write(_chunk, _encoding, _callback) { /* never answers */ } })
    const conn = new PipeConnection(out, new PassThrough())
    const pending = conn.send('Browser.getVersion', {}, undefined, 2000)
    out.destroy()
    await expect(pending).rejects.toThrow(/closed/i)
    expect(conn.closed).toBe(true)
  })
})
