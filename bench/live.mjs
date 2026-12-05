// Live bench: drives the real plugin stack (C# helper, koffi fast path,
// overlay, Computer, tools) against the CU Lab app and measures, per action,
// whether it hit the intended target, how far off it landed and how long it
// took until the input reached the page.
//
//   pnpm run build && node bench/live.mjs [--uia|--no-uia] [--rounds N] [--only name,name] [--no-overlay] [--trace file]
//
// It takes over the real mouse and keyboard, but only ever inside its own
// lab window (a throwaway Chromium profile). Don't touch the mouse while it runs.
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { startLab } from './lab-server.mjs'

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
if (opt('--trace')) process.env.DSH_CU_TRACE = opt('--trace')

const { AccessControl } = await import('../lib/types/access.js')
const { Computer } = await import('../lib/types/computer.js')
const { HelperClient } = await import('../lib/types/helper-client.js')
const { NativeHelper } = await import('../lib/types/native/native-helper.js')
const { OverlayController } = await import('../lib/types/overlay.js')
const { DesktopRouter } = await import('../lib/types/hidden-desktop.js')
const { DEFAULTS, resolveConfig } = await import('../lib/types/settings.js')
const { createTools } = await import('../lib/types/tools.js')

const settings = resolveConfig({
  ...DEFAULTS,
  accessMode: 'allow-all',
  sessionMode: 'on',
  defaultSessionEnabled: true,
  overlay: !flag('--no-overlay'),
  ...(flag('--uia') ? { uiaPointClick: true } : flag('--no-uia') ? { uiaPointClick: false } : {}),
})
const log = m => { if (flag('--verbose')) console.warn('[plugin]', m) }
const helper = new NativeHelper(new HelperClient(log), log, () => settings.nativeHelper)
const overlay = new OverlayController(helper, () => settings, log)
const computer = new Computer(new DesktopRouter(helper), new AccessControl(), overlay, () => settings)
const call = () => ({ session: 'bench-live', agent: undefined, signal: new AbortController().signal, vision: true, autoApprove: true })
const tools = createTools({
  computer,
  async saveImage(shot, name) { return { attachmentId: `bench-${name}`, mediaType: 'image/jpeg', bytes: shot.data.length, width: shot.width, height: shot.height, name } },
  async context() { return call() },
})
const tool = name => tools.find(t => t.name === name)
const computerTool = tool('computer')

const lab = await startLab()
const results = []

/** Physical screen point of a lab target's centre (or of a fraction inside it). */
function physical(win, id, fx = 0.5, fy = 0.5) {
  const w = lab.windows[win]
  const r = w?.rects?.[id]
  if (!r || !w.origin) return undefined
  return { x: Math.round((w.origin.x + r[0] + r[2] * fx) * w.dpr), y: Math.round((w.origin.y + r[1] + r[3] * fy) * w.dpr), w: r[2], h: r[3] }
}
async function model(p) { const m = await computer.toModel(p); return [m.x, m.y] }

/** Hover the window once so its page reports the screen origin of its viewport. */
async function calibrate(win, title) {
  const row = (await computer.windows()).find(w => w.title === title)
  if (!row) throw new Error(`window "${title}" not found`)
  const since = Date.now()
  await helper.call('move', { x: row.x + Math.round(row.width / 2), y: row.y + Math.round(row.height / 2) })
  await sleep(350)
  await helper.call('move', { x: row.x + Math.round(row.width / 2) + 7, y: row.y + Math.round(row.height / 2) + 5 })
  if (!await lab.waitFor(() => lab.windows[win].origin?.at >= since && lab.windows[win].origin, 3000)) throw new Error(`no origin from ${win}`)
  return row
}

async function act(input) {
  const t0 = Date.now()
  let text = ''
  let error
  try { text = (await computerTool.execute(input, {})).text ?? '' } catch (e) { error = e instanceof Error ? e.message : String(e) }
  return { t0, ms: Date.now() - t0, text, error }
}

/** Click a lab target the way the model would (screenshot coordinates) and grade it. */
async function click(name, win, id, { action = 'left_click', expect, fx, fy, label } = {}) {
  const p = physical(win, id, fx, fy)
  if (!p) { results.push({ name, ok: false, why: `target ${id} not visible` }); return }
  const w = lab.windows[win]
  const r = [...w.rects[id]] // where the target was when we aimed (clicking may move it)
  const from = lab.events.length
  const res = await act({ action, coordinate: await model(p), ...(label ? { label } : {}) })
  const downKind = action === 'right_click' ? 'contextmenu' : 'mousedown'
  const ev = await lab.waitFor(() => lab.since(from, e => e.win === win && (e.kind === downKind || e.kind === 'click'))[0], 1500)
  const hitId = ev?.t
  const path = /Invoked|in background/.test(res.text) ? 'uia' : /Uncertain/.test(res.text) ? 'uncertain' : 'pointer'
  // A UIA invoke fires a click with no pointer position: there is no landing point to measure.
  const offTarget = [fx, fy].some(f => f !== undefined && (f < 0 || f > 1))
  const errPx = ev && path === 'pointer' && !offTarget ? Math.round(Math.hypot((ev.x - (r[0] + r[2] * (fx ?? 0.5))) * w.dpr, (ev.y - (r[1] + r[3] * (fy ?? 0.5))) * w.dpr)) : undefined
  let ok = hitId === id
  if (expect) ok = ok && Boolean(await lab.waitFor(expect, 2000))
  results.push({ name, ok, hit: hitId, errPx, size: `${Math.round(p.w)}x${Math.round(p.h)}`, toInput: ev ? ev.ts - res.t0 : undefined, total: res.ms, path, trusted: ev?.trusted, error: res.error, note: res.error ? undefined : res.text.split('\n')[0].slice(0, 90) })
}

async function step(name, input, check) {
  const res = await act(input)
  const ok = !res.error && (check ? Boolean(await lab.waitFor(check, 3000)) : true)
  results.push({ name, ok, total: res.ms, error: res.error, note: res.error ? undefined : res.text.split('\n')[0].slice(0, 90) })
  return res
}

const SCENARIOS = {
  async tabs() {
    await click('tab 表单', 'main', 'tab-forms', { expect: () => lab.state.tab === 'tab-forms' })
    await click('tab 动态', 'main', 'tab-feed', { expect: () => lab.state.tab === 'tab-feed' })
  },
  async rail() {
    await click('rail 28px 图标', 'main', 'rail-space')
    await click('rail 28px 更多', 'main', 'rail-more')
  },
  async feed() {
    await click('头像 40px', 'main', 'avatar-1')
    await click('昵称链接', 'main', 'name-1')
    await click('时间 12px', 'main', 'time-1')
    await click('点赞 16px', 'main', 'like-1')
    await click('查看全文 12px', 'main', 'more-1', { expect: () => lab.state.expanded === true })
  },
  async sizes() {
    for (const id of ['btn-80', 'btn-40', 'btn-24', 'btn-14']) await click(`按钮 ${id}`, 'main', id)
    // Near misses, as a model aiming from a downscaled screenshot makes them: just off a small button.
    await click('偏左 btn-14', 'main', 'btn-14', { fx: -0.15 })
    await click('偏下 btn-14', 'main', 'btn-14', { fy: 1.35 })
    await click('偏上 btn-24', 'main', 'btn-24', { fy: -0.3 })
    // A coordinate tens of pixels off, as read off a screenshot, with the label the model saw.
    await click('远偏 label 确定', 'main', 'btn-80', { fy: 2.2, label: '确定' })
    await click('远偏 label 表单', 'main', 'tab-forms', { fx: 1.8, fy: 1.6, label: '表单', expect: () => lab.state.tab === 'tab-forms' })
    await act({ action: 'left_click', coordinate: await model(physical('main', 'tab-feed')) })
  },
  async form() {
    await click('复选框', 'main', 'check-1', { expect: () => lab.state['check-1'] === true })
    await click('单选 乙', 'main', 'radio-b', { expect: () => lab.state['radio-b'] === true })
    const p = physical('main', 'input-search')
    await step('输入 中英文', { action: 'type', coordinate: await model(p), text: '你好 lab 123' }, () => lab.state.search === '你好 lab 123')
  },
  async mouse() {
    await click('双击', 'main', 'dbl-1', { action: 'double_click', expect: () => lab.state.dbl === true })
    await click('右键', 'main', 'ctx-1', { action: 'right_click', expect: () => lab.state.menuOpen === true })
    await lab.waitFor(() => lab.windows.main.rects['menu-delete'], 1500)
    await click('右键菜单项', 'main', 'menu-delete', { expect: () => lab.state.menu === 'menu-delete' })
    const k = physical('main', 'knob'), s = physical('main', 'slider', 0.75)
    if (k && s) await step('拖动滑块到 75%', { action: 'left_click_drag', start_coordinate: await model(k), coordinate: await model(s) }, () => Math.abs((lab.state.slider ?? -99) - 75) <= 6)
  },
  async modal() {
    await click('打开弹窗', 'main', 'open-modal', { expect: () => lab.state.modal === true })
    await lab.waitFor(() => lab.windows.main.rects['dialog-ok'], 1500)
    await click('弹窗内小链接', 'main', 'dialog-link')
    await click('弹窗确定', 'main', 'dialog-ok', { expect: () => lab.state.dialog === 'dialog-ok' })
  },
  async scroll() {
    const before = lab.state.listTop ?? 0
    await step('列表滚动', { action: 'scroll', coordinate: await model(physical('main', 'list')), scroll_direction: 'down', scroll_amount: 5 }, () => (lab.state.listTop ?? 0) > before)
    await sleep(200)
    const visible = Object.keys(lab.windows.main.rects).filter(k => /^item-/.test(k))
    const list = lab.windows.main.rects.list
    const inside = visible.find(k => { const r = lab.windows.main.rects[k]; return r[1] > list[1] + 20 && r[1] + r[3] < list[1] + list[3] - 20 })
    if (inside) await click(`滚动后点 ${inside}`, 'main', inside, { expect: () => lab.state.selected === inside })
  },
  async wait() {
    await click('触发延迟加载', 'main', 'late-btn')
    await step('wait 到加载完', { action: 'wait', duration: 4 }, () => lab.state.loaded === true)
  },
  async popup() {
    await click('打开详情窗口', 'main', 'detail-2')
    if (!await lab.waitFor(() => lab.windows.detail?.rects?.['detail-more'], 6000)) { results.push({ name: '详情窗口', ok: false, why: 'popup did not open' }); return }
    await sleep(400)
    await calibrate('detail', 'CU Lab 详情')
    await click('弹出窗口 查看全文', 'detail', 'detail-more', { expect: () => lab.state.detailExpanded === true })
    await click('弹出窗口 赞', 'detail', 'detail-like', { expect: () => lab.state.detailLiked === true })
    await click('弹出窗口 关闭', 'detail', 'detail-close', { expect: () => lab.state.detailClosed === true })
  },
  async read() {
    // What ui_elements text: true gives the model for this Chromium window (QQ, WeChat and other Electron apps are alike).
    const t0 = Date.now()
    let text = '', error
    try { text = (await tool('ui_elements').execute({ text: true }, {})).text ?? '' } catch (e) { error = e instanceof Error ? e.message : String(e) }
    const ok = text.includes('成子轩') && text.includes('林夏')
    results.push({ name: '读窗口文字', ok, total: Date.now() - t0, error, note: text.split('\n')[0].slice(0, 90) })
  },
  async capture() {
    await step('截图', { action: 'screenshot', force: true })
    await step('截图', { action: 'screenshot', force: true })
    const p = physical('main', 'tab-feed')
    const [x, y] = await model(p)
    await step('zoom', { action: 'zoom', region: [x - 100, y - 30, x + 300, y + 170], force: true })
  },
}

const only = opt('--only')?.split(',')
const rounds = Number(opt('--rounds', '1'))
console.log(`CU Lab live bench — uiaPointClick=${settings.uiaPointClick} overlay=${settings.overlay} rounds=${rounds}`)
console.log('Taking over the mouse inside the lab window; keep your hands off the mouse.')
let failed
try {
  await lab.open()
  await sleep(800)
  await calibrate('main', 'CU Lab')
  if (settings.overlay) await overlay.begin(undefined, 'CU Lab bench')
  await act({ action: 'screenshot', force: true }) // the model always starts from a screenshot
  for (let r = 0; r < rounds; r++) {
    for (const [name, run] of Object.entries(SCENARIOS)) {
      if (only && !only.includes(name)) continue
      // Fresh page state each round.
      if (name === 'tabs' && r > 0) { await act({ action: 'key', text: 'F5' }); await sleep(1200); await calibrate('main', 'CU Lab') }
      try { await run() } catch (e) { results.push({ name, ok: false, error: e instanceof Error ? e.message : String(e) }) }
    }
  }
} catch (e) {
  failed = e
} finally {
  await overlay.end().catch(() => {})
  await lab.close()
  helper.dispose?.()
}

const pad = (s, n) => { s = String(s ?? ''); let w = 0; for (const ch of s) w += ch.charCodeAt(0) > 0x2e80 ? 2 : 1; return s + ' '.repeat(Math.max(0, n - w)) }
console.log()
console.log(pad('case', 26), pad('ok', 4), pad('hit', 14), pad('err', 5), pad('size', 8), pad('path', 8), pad('toInput', 8), pad('total', 7), 'note')
for (const r of results) console.log(pad(r.name, 26), pad(r.ok ? 'ok' : 'FAIL', 4), pad(r.hit ?? '', 14), pad(r.errPx ?? '', 5), pad(r.size ?? '', 8), pad(r.path ?? '', 8), pad(r.toInput ?? '', 8), pad(r.total, 7), r.error ?? r.why ?? r.note ?? '')
const clicks = results.filter(r => r.toInput !== undefined)
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0 }
const summary = {
  cases: results.length,
  passed: results.filter(r => r.ok).length,
  clickHits: `${clicks.filter(r => r.hit && r.ok !== false).length}/${clicks.length}`,
  medianErrPx: q(clicks.map(r => r.errPx ?? 0), 0.5),
  toInputMedian: q(clicks.map(r => r.toInput), 0.5),
  toInputP90: q(clicks.map(r => r.toInput), 0.9),
  totalMedian: q(results.map(r => r.total ?? 0), 0.5),
  totalP90: q(results.map(r => r.total ?? 0), 0.9),
  uiaPath: clicks.filter(r => r.path === 'uia').length,
}
console.log('\nsummary', summary)
mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
const file = new URL(`./results/live-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url)
writeFileSync(file, JSON.stringify({ settings: { uiaPointClick: settings.uiaPointClick, overlay: settings.overlay }, summary, results }, null, 2))
if (failed) { console.error('bench aborted:', failed); process.exitCode = 1 }
process.exit()
