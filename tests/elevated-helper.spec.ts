import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { Computer, type Settings } from '../src/computer.js'
import { ElevatedHelperClient } from '../src/elevated-helper.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { OverlayController } from '../src/overlay.js'
import { DEFAULTS } from '../src/settings.js'
import { createTools } from '../src/tools.js'

function fakeHelper(overrides: Partial<Record<string, unknown>> = {}): HelperLike & { calls: Array<{ cmd: string; args: Record<string, unknown> }> } {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
  return {
    calls,
    async call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
      calls.push({ cmd, args })
      if (cmd in overrides) return overrides[cmd] as T
      return null as T
    },
    onEvent: (_listener: (event: HelperEvent) => void) => () => {},
    dispose: () => {},
  }
}

describe.skipIf(process.platform !== 'win32')('ElevatedHelperClient', () => {
  it('authenticates over a named pipe with mutual HMAC-SHA256, rejects bad MACs, and relays commands', async () => {
    const keyDir = mkdtempSync(join(tmpdir(), 'dshcu-elev-'))
    let keyPathSeen = ''
    let launched = 0
    const client = new ElevatedHelperClient(fakeHelper(), () => {}, {
      keyDir,
      connectTimeoutMs: 5000,
      async launch(pipeName, keyFile) {
        launched++
        keyPathSeen = keyFile
        const secret = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex')
        rmSync(keyFile, { force: true })
        const pipePath = `\\\\.\\pipe\\${pipeName}`

        // First: an attacker with the wrong key must be disconnected.
        await new Promise<void>(resolve => {
          const bad = connect(pipePath)
          bad.setEncoding('utf8')
          bad.once('data', () => {
            bad.write(`${JSON.stringify({ type: 'hello', mac: '00'.repeat(32), nonce: 'bad' })}\n`)
          })
          bad.once('close', () => resolve())
        })

        // Second: legitimate elevated helper completes mutual HMAC handshake and serves one command.
        const good = connect(pipePath)
        good.setEncoding('utf8')
        let buf = ''
        let stage: 'challenge' | 'welcome' | 'loop' = 'challenge'
        const clientNonce = 'abcdef1234567890'
        good.on('data', chunk => {
          buf += chunk
          let idx: number
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line) continue
            const msg = JSON.parse(line) as Record<string, unknown>
            if (stage === 'challenge') {
              const mac = createHmac('sha256', secret).update(String(msg.nonce)).digest('hex')
              good.write(`${JSON.stringify({ type: 'hello', mac, nonce: clientNonce })}\n`)
              stage = 'welcome'
            } else if (stage === 'welcome') {
              const expectMac = createHmac('sha256', secret).update(clientNonce).digest('hex')
              if (msg.mac === expectMac) {
                good.write(`${JSON.stringify({ event: 'ready', version: '1', elevated: true })}\n`)
                stage = 'loop'
              } else {
                good.destroy()
              }
            } else {
              good.write(`${JSON.stringify({ id: msg.id, ok: true, result: { echoed: msg.cmd, x: msg.x } })}\n`)
            }
          }
        })
        return { started: true, cancelled: false }
      },
    })

    try {
      const helper = await client.ensure('s1', 'geek64.exe', 'click')
      expect(client.active).toBe(true)
      expect(launched).toBe(1)
      expect(existsSync(keyPathSeen)).toBe(false)
      const res = await helper.call<{ echoed: string; x: number }>('click', { x: 123, y: 456 })
      expect(res).toEqual({ echoed: 'click', x: 123 })
      // Second ensure reuses the active pipe without re-prompting UAC.
      await client.ensure('s1', 'geek64.exe', 'click')
      expect(launched).toBe(1)
    } finally {
      client.dispose()
      rmSync(keyDir, { recursive: true, force: true })
    }
  })

  it('remembers UAC cancellation per session and does not re-prompt', async () => {
    const keyDir = mkdtempSync(join(tmpdir(), 'dshcu-elev-cancel-'))
    let launched = 0
    const client = new ElevatedHelperClient(fakeHelper(), () => {}, {
      keyDir,
      async launch() {
        launched++
        return { started: false, cancelled: true }
      },
    })
    try {
      await expect(client.ensure('s-cancel', 'geek64.exe', 'click')).rejects.toThrow(/cancelled/i)
      await expect(client.ensure('s-cancel', 'geek64.exe', 'click')).rejects.toThrow(/declined/i)
      expect(launched).toBe(1)
    } finally {
      client.dispose()
      rmSync(keyDir, { recursive: true, force: true })
    }
  })

  it('routes actions on elevated windows to the elevated helper while keeping normal windows on the base helper', async () => {
    const adminWin = { hwnd: 5555, pid: 777, exe: 'geek64.exe', title: 'Geek Uninstaller', className: 'Geek', path: '', x: 0, y: 0, width: 1200, height: 800, minimized: false, maximized: false, elevated: true }
    const normalWin = { ...adminWin, hwnd: 1111, pid: 222, exe: 'notepad.exe', title: '记事本', elevated: false }
    let front = adminWin
    const baseCalls: string[] = []
    const base: HelperLike = {
      async call<T>(cmd: string): Promise<T> {
        baseCalls.push(cmd)
        if (cmd === 'displays') return [{ x: 0, y: 0, width: 1920, height: 1080, primary: true, dpi: 96, name: 'D1' }] as T
        if (cmd === 'windows') return [adminWin, normalWin] as T
        if (cmd === 'foreground' || cmd === 'window_at') return front as T
        if (cmd === 'ui_point_click') return { ok: false } as T
        if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: 1280, height: 720 } as T
        if (cmd === 'click') return { x: 400, y: 300, repeat: 1 } as T
        return null as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const elevCalls: string[] = []
    let elevateCount = 0
    const elevHelper: HelperLike = {
      async call<T>(cmd: string): Promise<T> {
        elevCalls.push(cmd)
        if (cmd === 'ui_point_click') return { ok: false } as T
        if (cmd === 'click') return { x: 400, y: 300, repeat: 1 } as T
        if (cmd === 'ui') return { ...adminWin, elements: [{ role: 'Button', name: '卸载', x: 100, y: 100, width: 80, height: 30 }] } as T
        return null as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const elevated = {
      active: true,
      async ensure() { elevateCount++; return elevHelper },
      dispose() {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all', autoScreenshot: false, windowChangeGuard: false }
    const access = new AccessControl()
    const overlay = new OverlayController(base, () => settings, () => {})
    const computer = new Computer(base, access, overlay, () => settings, undefined, elevated)
    const call = { session: 's-route', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true }
    const tools = createTools({
      computer,
      async saveImage(shot, name) { return { attachmentId: 'a', mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } },
      async context() { return call },
    })

    const run = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.execute(args, {} as never)

    await run('windows', { action: 'maximize', hwnd: 5555 })
    await run('computer', { action: 'left_click', coordinate: [400, 300] })
    const uiRes = await run('ui_elements', { hwnd: 5555 }) as { text: string }
    expect(uiRes.text).toContain('卸载')
    expect(elevCalls).toContain('window_cmd')
    expect(elevCalls).toContain('click')
    expect(elevCalls).toContain('ui')
    expect(elevateCount).toBeGreaterThanOrEqual(3)

    const beforeNormal = elevateCount
    front = normalWin
    await run('computer', { action: 'screenshot', force: true })
    await run('computer', { action: 'left_click', coordinate: [400, 300] })
    expect(elevateCount).toBe(beforeNormal)
    expect(baseCalls).toContain('click')
  })
})
