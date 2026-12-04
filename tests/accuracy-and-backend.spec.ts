import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AccessControl } from '../src/access.js'
import { BackendStatsStore } from '../src/backend-stats.js'
import { Computer, type CallContext, type Settings } from '../src/computer.js'
import { buildDiagnosticSnapshot, formatDiagnosticText } from '../src/diagnostics.js'
import type { HelperEvent, HelperLike } from '../src/helper-client.js'
import { NativeHelper } from '../src/native/native-helper.js'
import type { OverlayController } from '../src/overlay.js'
import { DEFAULTS } from '../src/settings.js'

const DISPLAY = { x: 0, y: 0, width: 2560, height: 1600, workX: 0, workY: 0, workWidth: 2560, workHeight: 1520, primary: true, dpi: 192, name: 'DISPLAY1' }
const QQ_WIN = { hwnd: 100, pid: 200, exe: 'QQ.exe', title: 'QQ', className: 'Chrome_WidgetWin_1', path: 'C:\\QQ\\QQ.exe', x: 180, y: 80, width: 1600, height: 1100, minimized: false, maximized: false, foreground: true }
const QQ_OVERLAY = { ...QQ_WIN, x: 0, y: 0, width: 2560, height: 1600 }

function makeOverlay(): OverlayController {
  return {
    paused: false,
    controller: undefined,
    noGoZones: [],
    begin: async () => {},
    end: async () => {},
    status: async () => {},
    yieldToUser: async () => false,
    isRememberedWebWindow: () => false,
    isWorkTab: () => true,
    drainUserActions: () => [],
    hasUserActions: () => false,
    breakWaitChain: () => {},
  } as unknown as OverlayController
}

function makeCall(session = 's1'): CallContext {
  return { session, agent: undefined, signal: new AbortController().signal, vision: true }
}

describe('clicking accuracy & coordinate fixes', () => {
  it('zoom passes full-screenshot ruler and refreshes lastShotWindow so the next click never trips false WINDOW_CHANGED', async () => {
    let fg = QQ_OVERLAY
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = []
    const helper: HelperLike = {
      async call<T>(cmd: string, args: Record<string, unknown> = {}) {
        calls.push({ cmd, args })
        if (cmd === 'displays') return [DISPLAY] as T
        if (cmd === 'foreground') return fg as T
        if (cmd === 'window_at') return fg as T
        if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: Number(args.outWidth), height: Number(args.outHeight) } as T
        if (cmd === 'click') return { x: args.x, y: args.y, repeat: 1 } as T
        return {} as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all', windowChangeGuard: true }
    const comp = new Computer(helper, new AccessControl(), makeOverlay(), () => settings)
    const call = makeCall('s-zoom')

    // Step 1: full screenshot while QQ screenshot overlay is active
    await comp.run({ action: 'screenshot', force: true }, call)
    // Overlay dismissed -> QQ returns to its normal window size, then model zooms into the toolbar
    fg = QQ_WIN
    const zoomRes = await comp.run({ action: 'zoom', region: [505, 545, 650, 590], force: true }, call)
    expect(zoomRes.text).toContain('tick ruler')
    const zoomCall = calls.find(c => c.cmd === 'screenshot' && c.args.slot === 'zoom')
    expect(Array.isArray(zoomCall?.args.ruler)).toBe(true)
    const ruler = zoomCall?.args.ruler as number[]
    expect(ruler[0]).toBeGreaterThanOrEqual(500)
    expect(ruler[2]).toBeLessThanOrEqual(655)

    // Next click must NOT fail with WINDOW_CHANGED because zoom refreshed lastShotWindow!
    const clickRes = await comp.run({ action: 'left_click', coordinate: [574, 567] }, call)
    expect(clickRes.text).toContain('left click at (574, 567)')
  })

  it('falls back to Windows OCR for target lookup even when a window exposes > 20 UIA chrome nodes', async () => {
    const manyNodes = Array.from({ length: 35 }, (_, i) => ({
      role: 'Button', name: `Toolbar${i}`, x: 100 + i * 20, y: 100, width: 16, height: 16,
    }))
    const helper: HelperLike = {
      async call<T>(cmd: string) {
        if (cmd === 'displays') return [DISPLAY] as T
        if (cmd === 'foreground') return QQ_WIN as T
        if (cmd === 'window_at') return QQ_WIN as T
        if (cmd === 'ui_find') return { elements: [] } as T
        if (cmd === 'ui') return { elements: manyNodes } as T
        if (cmd === 'ocr') {
          return {
            language: 'zh-CN',
            text: '概率论 我的手机',
            x: 180, y: 80, width: 1600, height: 1100,
            lines: [
              { text: '概率论', x: 400, y: 980, width: 120, height: 32, words: [{ text: '概率论', x: 400, y: 980, width: 120, height: 32 }] },
              {
                text: '我的 手机', x: 400, y: 1200, width: 140, height: 32,
                words: [
                  { text: '我的', x: 400, y: 1200, width: 65, height: 32 },
                  { text: '手机', x: 470, y: 1200, width: 70, height: 32 },
                ],
              },
            ],
          } as T
        }
        if (cmd === 'click') return { x: 470, y: 1216, repeat: 1 } as T
        return {} as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all' }
    const comp = new Computer(helper, new AccessControl(), makeOverlay(), () => settings)
    const found = await comp.locate('我的手机', new AbortController().signal, 1000, 's-ocr')
    expect(found.point).toEqual({ x: 470, y: 1216 })
  })

  it('scopes click repeat counts and helper click scope per session and resets on endTurn', async () => {
    const scopes: string[] = []
    const helper: HelperLike = {
      async call<T>(cmd: string, args: Record<string, unknown> = {}) {
        if (cmd === 'displays') return [DISPLAY] as T
        if (cmd === 'foreground') return QQ_WIN as T
        if (cmd === 'window_at') return QQ_WIN as T
        if (cmd === 'click') {
          scopes.push(String(args.scope ?? ''))
          return { x: args.x, y: args.y } as T
        }
        return {} as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all', windowChangeGuard: false }
    const comp = new Computer(helper, new AccessControl(), makeOverlay(), () => settings)

    const first = await comp.run({ action: 'left_click', coordinate: [268, 592] }, makeCall('session-A'))
    expect(first.text).not.toContain('same spot clicked')

    // 3 clicks in the SAME session still warn
    await comp.run({ action: 'left_click', coordinate: [268, 592] }, makeCall('session-A'))
    const third = await comp.run({ action: 'left_click', coordinate: [268, 592] }, makeCall('session-A'))
    expect(third.text).toContain('same spot clicked 3 times')

    // Brand-new session gets its own scope and does NOT inherit session-A's repeat history
    const otherSession = await comp.run({ action: 'left_click', coordinate: [268, 592] }, makeCall('session-B'))
    expect(otherSession.text).not.toContain('same spot clicked')
    expect(scopes[3]).not.toBe(scopes[0])

    // Ending turn advances scope epoch and clears session-A's repeat history
    comp.endTurn('session-A')
    const afterTurn = await comp.run({ action: 'left_click', coordinate: [268, 592] }, makeCall('session-A'))
    expect(afterTurn.text).not.toContain('same spot clicked')
    expect(scopes[4]).not.toBe(scopes[0])
  })

  it('retries transient windowAt occlusion once after closing a popup before failing checkNamedPoint', async () => {
    let windowAtCalls = 0
    const closingPopup = { ...QQ_WIN, hwnd: 999, title: '概率论' }
    const helper: HelperLike = {
      async call<T>(cmd: string) {
        if (cmd === 'displays') return [DISPLAY] as T
        if (cmd === 'foreground') return QQ_WIN as T
        if (cmd === 'ui_find') return { elements: [{ role: 'Edit', name: '搜索', x: 300, y: 150, width: 120, height: 30 }] } as T
        if (cmd === 'window_at') {
          windowAtCalls++
          return (windowAtCalls === 1 ? closingPopup : QQ_WIN) as T
        }
        if (cmd === 'click') return { x: 360, y: 165, repeat: 1 } as T
        return {} as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all' }
    const comp = new Computer(helper, new AccessControl(), makeOverlay(), () => settings)
    const res = await comp.run({ action: 'left_click', target: '搜索' }, makeCall('s-close'))
    expect(windowAtCalls).toBeGreaterThanOrEqual(2)
    expect(res.text).toContain('left click on Edit "搜索"')
  })

  it('notes low-detail coordinate space when screenshot detail is low', async () => {
    const helper: HelperLike = {
      async call<T>(cmd: string, args: Record<string, unknown> = {}) {
        if (cmd === 'displays') return [DISPLAY] as T
        if (cmd === 'foreground') return QQ_WIN as T
        if (cmd === 'screenshot') return { data: Buffer.from('jpg').toString('base64'), width: Number(args.outWidth), height: Number(args.outHeight) } as T
        return {} as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all' }
    const comp = new Computer(helper, new AccessControl(), makeOverlay(), () => settings)
    const res = await comp.run({ action: 'screenshot', detail: 'low', force: true }, makeCall('s-low'))
    expect(res.text).toContain('low detail')
  })

  it('NativeHelper routes screenshot calls with ruler or ink to the C# fallback helper', async () => {
    const fallbackCalls: string[] = []
    const fallback: HelperLike = {
      async call<T>(cmd: string) {
        fallbackCalls.push(cmd)
        return { data: '', width: 100, height: 50 } as T
      },
      onEvent: (_l: (e: HelperEvent) => void) => () => {},
      dispose: () => {},
    }
    // Pass a fake non-null koffiPath so routesNative('screenshot') would otherwise be true
    const nh = new NativeHelper(fallback, () => {}, () => true, 'fake-koffi.node')
    await nh.call('screenshot', { x: 0, y: 0, width: 100, height: 50, outWidth: 100, outHeight: 50, ruler: [10, 10, 110, 60] })
    await nh.call('screenshot', { x: 0, y: 0, width: 100, height: 50, outWidth: 100, outHeight: 50, ink: [[1, 2, 3, 4]] })
    expect(fallbackCalls).toEqual(['screenshot', 'screenshot'])
  })
})

describe('adaptive backend selection (BackendStatsStore)', () => {
  it('auto-skips UIA point-click after repeated failures or no-effect clicks and persists to disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-stats-'))
    const file = join(dir, 'stats.json')
    try {
      const store = new BackendStatsStore(file)
      expect(store.shouldSkipUiaPointClick('QQ.exe')).toBe(false)

      // 3 UIA clicks on QQ.exe where 2 had no visible screen effect
      store.record({ app: 'QQ.exe', controlType: 'ListItem', action: 'click', backend: 'uia', ok: true, latencyMs: 120 })
      store.markLastNoEffect()
      store.record({ app: 'QQ.exe', controlType: 'ListItem', action: 'click', backend: 'uia', ok: true, latencyMs: 130 })
      store.markLastNoEffect()
      store.record({ app: 'QQ.exe', controlType: 'ListItem', action: 'click', backend: 'uia', ok: false, latencyMs: 140 })

      expect(store.shouldSkipUiaPointClick('QQ.exe')).toBe(true)

      // Meanwhile WinForms UIA clicks succeed cleanly -> keep UIA
      for (let i = 0; i < 3; i++) {
        store.record({ app: 'WinFormsApp.exe', controlType: 'Button', action: 'click', backend: 'uia', ok: true, latencyMs: 25 })
      }
      expect(store.shouldSkipUiaPointClick('WinFormsApp.exe')).toBe(false)

      // Background post_click succeeds on QQ.exe -> preferredBgClick recommends post_click
      store.record({ app: 'QQ.exe', controlType: '*', action: 'click', backend: 'post_click', ok: true, latencyMs: 40, fgAwayMs: 0 })
      store.record({ app: 'QQ.exe', controlType: '*', action: 'click', backend: 'post_click', ok: true, latencyMs: 35, fgAwayMs: 0 })
      expect(store.preferredBgClick('QQ.exe')).toBe('post_click')

      await store.flush()
      store.dispose()

      // Reload from disk and verify recommendations survive restart
      const reloaded = new BackendStatsStore(file)
      expect(reloaded.shouldSkipUiaPointClick('QQ.exe')).toBe(true)
      expect(reloaded.preferredBgClick('QQ.exe')).toBe('post_click')

      const snap = buildDiagnosticSnapshot({
        pluginVersion: '1.2.0',
        settings: DEFAULTS,
        displays: [DISPLAY],
        helperStatus: 'ready',
        nativeAvailable: true,
        recentCalls: [],
        backendStats: reloaded.summary(),
      })
      const text = formatDiagnosticText(snap)
      expect(text).toContain('Adaptive Backend Stats')
      expect(text).toContain('qq.exe: click=physical | bg=post_click')
      reloaded.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Computer skips ui_point_click automatically once adaptive stats flag an app', async () => {
    const stats = new BackendStatsStore()
    for (let i = 0; i < 3; i++) {
      stats.record({ app: 'QQ.exe', action: 'click', backend: 'uia', ok: false, latencyMs: 200 })
    }
    const cmds: string[] = []
    const helper: HelperLike = {
      async call<T>(cmd: string, args: Record<string, unknown> = {}) {
        cmds.push(cmd)
        if (cmd === 'displays') return [DISPLAY] as T
        if (cmd === 'foreground') return QQ_WIN as T
        if (cmd === 'window_at') return QQ_WIN as T
        if (cmd === 'click') return { x: args.x, y: args.y, repeat: 1 } as T
        return {} as T
      },
      onEvent: () => () => {},
      dispose: () => {},
    }
    const settings: Settings = { ...DEFAULTS, accessMode: 'allow-all', uiaPointClick: true, windowChangeGuard: false }
    const comp = new Computer(helper, new AccessControl(), makeOverlay(), () => settings, undefined, undefined, stats)
    await comp.run({ action: 'left_click', coordinate: [400, 400] }, makeCall('s-adapt'))
    expect(cmds).not.toContain('ui_point_click')
    expect(cmds).toContain('click')
  })
})
