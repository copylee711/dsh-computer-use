// The real plugin stack (C# helper, koffi fast path, overlay, Computer, tools)
// wired the way src/index.ts wires it, for the live benches. Needs a build.
export async function makeHarness(overrides = {}, { verbose = false } = {}) {
  const { AccessControl } = await import('../lib/types/access.js')
  const { Computer } = await import('../lib/types/computer.js')
  const { HelperClient } = await import('../lib/types/helper-client.js')
  const { NativeHelper } = await import('../lib/types/native/native-helper.js')
  const { OverlayController } = await import('../lib/types/overlay.js')
  const { DesktopRouter } = await import('../lib/types/hidden-desktop.js')
  const { DEFAULTS, resolveConfig } = await import('../lib/types/settings.js')
  const { createTools } = await import('../lib/types/tools.js')

  const settings = resolveConfig({ ...DEFAULTS, accessMode: 'allow-all', sessionMode: 'on', defaultSessionEnabled: true, ...overrides })
  const log = m => { if (verbose) console.warn('[plugin]', m) }
  const helper = new NativeHelper(new HelperClient(log), log, () => settings.nativeHelper)
  const overlay = new OverlayController(helper, () => settings, log)
  const computer = new Computer(new DesktopRouter(helper), new AccessControl(), overlay, () => settings)
  const call = () => ({ session: 'bench-live', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true })
  // { browser: true }: the browser tool too, on the plugin's own off-screen agent browser.
  let lanes, agentBrowser
  if (overrides.browser) {
    const { AgentBrowser } = await import('../lib/types/browser/agent-browser.js')
    const { BrowserLanes } = await import('../lib/types/browser/lane.js')
    agentBrowser = new AgentBrowser(() => settings.agentBrowser, log)
    lanes = new BrowserLanes({ settings: () => ({ ...settings, browserLane: 'agent' }), agent: agentBrowser, log })
  }
  const tools = createTools({
    computer,
    ...(lanes ? { browser: lanes } : {}),
    async saveImage(shot, name) { return { attachmentId: `bench-${name}`, mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } },
    async context() { return call() },
  })
  const tool = name => tools.find(t => t.name === name)

  /** Run a `computer` action the way the model would; never throws. */
  async function act(input) {
    const t0 = Date.now()
    let text = '', error
    try { text = (await tool('computer').execute(input, {})).text ?? '' } catch (e) { error = e instanceof Error ? e.message : String(e) }
    return { t0, end: Date.now(), ms: Date.now() - t0, text, error }
  }

  /** Physical screen point of a lab target (fractions inside it). */
  function physical(lab, win, id, fx = 0.5, fy = 0.5) {
    const w = lab.windows[win]
    const r = w?.rects?.[id]
    if (!r || !w.origin) return undefined
    return { x: Math.round((w.origin.x + r[0] + r[2] * fx) * w.dpr), y: Math.round((w.origin.y + r[1] + r[3] * fy) * w.dpr), w: r[2], h: r[3] }
  }
  async function model(p) { const m = await computer.toModel(p); return [m.x, m.y] }

  /** Hover the window once so its page reports the screen origin of its viewport. */
  async function calibrate(lab, win, title) {
    const row = (await computer.windows()).find(w => w.title === title)
    if (!row) throw new Error(`window "${title}" not found`)
    const since = Date.now()
    await helper.call('move', { x: row.x + Math.round(row.width / 2), y: row.y + Math.round(row.height / 2) })
    await new Promise(r => setTimeout(r, 350))
    await helper.call('move', { x: row.x + Math.round(row.width / 2) + 7, y: row.y + Math.round(row.height / 2) + 5 })
    if (!await lab.waitFor(() => lab.windows[win].origin?.at >= since && lab.windows[win].origin, 3000)) throw new Error(`no origin from ${win}`)
    return row
  }

  /** Run a `browser` action the way the model would; never throws. */
  async function browse(input) {
    const t0 = Date.now()
    let text = '', error
    try { text = (await tool('browser').execute(input, {})).text ?? '' } catch (e) { error = e instanceof Error ? e.message : String(e) }
    return { t0, end: Date.now(), ms: Date.now() - t0, text, error }
  }

  async function close() {
    await agentBrowser?.stop().catch(() => {})
    await overlay.end().catch(() => {})
    helper.dispose?.()
  }
  return { settings, helper, overlay, computer, tools, tool, act, browse, lanes, physical, model, calibrate, close }
}
