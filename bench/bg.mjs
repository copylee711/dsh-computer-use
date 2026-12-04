// Background bench: work mode "background" (never take the foreground) on the
// CU Lab window while another window, standing in for the user's app, stays
// in front and covers part of it. Driven through the real plugin stack.
//
//   pnpm run build && node bench/bg.mjs [--mode background|quiet] [--rounds N]
//
// Per action it reports whether it reached the right target, how long it took,
// and whether it broke the promise of the mode:
//   fg      the foreground window changed away from the user's window
//   real    the plugin sent real input (pointer / keyboard / focus) to do it
//   flash   the work window brought itself forward and the helper gave the
//           foreground back; how many ms it stayed in front (a brief flash)
// (The user's own mouse and keyboard stay live, so the bench watches what the
// plugin sends, not where the pointer is.)
// Actions with no background route (double / right click, drag) must refuse
// with NEEDS_FOREGROUND rather than borrow the screen; those count as "refused".
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeHarness } from './harness.mjs'
import { startLab } from './lab-server.mjs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
if (opt('--trace')) process.env.DSH_CU_TRACE = opt('--trace')
const MODE = opt('--mode', 'background')
const rounds = Number(opt('--rounds', '1'))

const h = await makeHarness({ overlay: true, workMode: MODE })
// Every helper command the plugin sends, to tell its own input apart from the user's.
const REAL_INPUT = new Set(['move', 'click', 'button', 'drag', 'keys', 'type', 'scroll', 'focus'])
let sent = [], flashes = []
const callHelper = h.helper.call.bind(h.helper)
h.helper.call = async (cmd, args, ...rest) => {
  sent.push(cmd)
  const out = await callHelper(cmd, args, ...rest)
  // The work window took the foreground and the helper gave it straight back: a flash the user may see.
  if (cmd === 'act_bg' && out?.foregroundTakenMs !== undefined) flashes.push(out.foregroundAwayMs ?? out.foregroundTakenMs)
  return out
}
const lab = await startLab()
const rows = []
console.log(`CU Lab background bench — mode ${MODE}. Opens two windows; the plugin must leave the front one, the pointer and the keyboard alone.`)

const USER = { x: 860, y: 330, width: 520, height: 440 } // DIP, over the lab's lower right
const covered = id => {
  const w = lab.windows.main, r = w.rects?.[id]
  if (!r || !w.origin) return false
  const cx = w.origin.x + r[0] + r[2] / 2, cy = w.origin.y + r[1] + r[3] / 2
  return cx >= USER.x && cx <= USER.x + USER.width && cy >= USER.y && cy <= USER.y + USER.height
}

try {
  await lab.open({ page: '' })
  await sleep(800)
  // Calibrate while the lab is still in front (this moves the pointer once, before any measuring).
  await h.calibrate(lab, 'main', 'CU Lab')
  await lab.openWindow({ ...USER, page: 'user.html', win: 'user', title: 'CU Lab 用户窗口' })
  await sleep(1200)
  const fg0 = await h.helper.call('foreground')
  if (fg0?.title !== 'CU Lab 用户窗口') throw new Error(`the user window is not in front (foreground: "${fg0?.title}"); not starting`)
  const userHwnd = fg0.hwnd
  await h.overlay.begin(undefined, 'CU Lab background bench')

  /** Run one tool call and grade it against the page record and the user's foreground / pointer. */
  async function check(name, run, { expect, refuse = false, target } = {}) {
    sent = []; flashes = []
    const t0 = Date.now()
    let text = '', error
    try { text = (await run()).text ?? '' } catch (e) { error = e instanceof Error ? e.message : String(e) }
    const ms = Date.now() - t0
    const reached = expect ? Boolean(await lab.waitFor(expect, 2500)) : !error
    await sleep(150)
    const real = sent.filter(c => REAL_INPUT.has(c))
    const fg = await callHelper('foreground').catch(() => undefined)
    const stoleFg = fg?.hwnd !== userHwnd
    const refused = /NEEDS_FOREGROUND/.test(error ?? '')
    const ok = refuse ? refused && !stoleFg && real.length === 0 : reached && !stoleFg && real.length === 0
    const row = { name, ok, ms, reached, refused, stoleFg, real, flash: flashes[0], sent: [...new Set(sent)], covered: target ? covered(target) : undefined, note: (error ?? text).split('\n')[0].replace(/^NEEDS_FOREGROUND: .*? taking them\./, 'NEEDS_FOREGROUND:').slice(0, 160) }
    rows.push(row)
    console.log(`${name.padEnd(22)} ${ok ? 'ok  ' : 'FAIL'} ${String(ms).padStart(5)}ms${row.covered ? ' (covered)' : ''}${stoleFg ? ' FG-STOLEN' : ''}${real.length ? ` REAL-INPUT(${real.join(',')})` : ''}${flashes.length ? ` flash ${flashes[0]}ms` : ''}${!reached && !refuse ? ' NOT-REACHED' : ''}  ${row.note}`)
    // Put things back for the next case if a step broke the rules.
    if (stoleFg) await callHelper('focus', { hwnd: userHwnd }).catch(() => {})
    return row
  }
  const act = input => () => h.tool('computer').execute(input, {})
  const at = async id => {
    const p = h.physical(lab, 'main', id)
    if (!p) throw new Error(`target ${id} is not on the page`)
    return h.model(p)
  }
  const click = async (name, id, expect) => check(name, act({ action: 'left_click', coordinate: await at(id) }), { expect, target: id })

  for (let r = 0; r < rounds; r++) {
    const lab0 = (await h.computer.windows()).find(w => w.title === 'CU Lab')
    await check('windows focus (work)', () => h.tool('windows').execute({ action: 'focus', hwnd: lab0.hwnd }, {}))
    await check('screenshot', act({ action: 'screenshot', force: true }))
    await click('tab 表单', 'tab-forms', () => lab.state.tab === 'tab-forms')
    await click('tab 动态', 'tab-feed', () => lab.state.tab === 'tab-feed')
    await click('查看全文 12px', 'more-1', () => lab.state.expanded === true)
    await click('复选框', 'check-1', () => lab.state['check-1'] === true)
    await click('单选 乙', 'radio-b', () => lab.state['radio-b'] === true)
    delete lab.state.search
    await check('输入 中英文', act({ action: 'type', coordinate: await at('input-search'), text: '你好 lab 123' }), { expect: () => lab.state.search === '你好 lab 123', target: 'input-search' })
    await click('按钮 40px', 'btn-40', () => lab.since(0, e => e.t === 'btn-40' && e.kind === 'click').length > 0)
    await click('按钮 14px', 'btn-14', () => lab.since(0, e => e.t === 'btn-14' && e.kind === 'click').length > 0)
    await click('打开弹窗', 'open-modal', () => lab.state.modal === true)
    await lab.waitFor(() => lab.windows.main.rects['dialog-ok'], 1500)
    await click('弹窗确定', 'dialog-ok', () => lab.state.dialog === 'dialog-ok')
    const top0 = lab.state.listTop ?? 0
    await check('列表滚动', act({ action: 'scroll', coordinate: await at('list'), scroll_direction: 'down', scroll_amount: 5 }), { expect: () => (lab.state.listTop ?? 0) > top0, target: 'list' })
    await sleep(300)
    const rects = lab.windows.main.rects, list = rects.list
    const inList = k => list && rects[k][1] >= list[1] && rects[k][1] + rects[k][3] <= list[1] + list[3]
    const item = Object.keys(rects).find(k => /^item-/.test(k) && inList(k) && !covered(k)) ?? Object.keys(rects).find(k => /^item-/.test(k) && inList(k))
    if (item) await click(`列表项 ${item}`, item, () => lab.state.selected === item)
    await click('被挡住的延迟加载', 'late-btn', () => lab.state.loaded === true)
    await check('wait 2s', act({ action: 'wait', duration: 2 }))
    await check('双击 (无后台路径)', act({ action: 'double_click', coordinate: await at('dbl-1') }), { refuse: MODE === 'background', target: 'dbl-1' })
    await check('右键 (无后台路径)', act({ action: 'right_click', coordinate: await at('ctx-1') }), { refuse: MODE === 'background', target: 'ctx-1' })
  }
} finally {
  await h.close()
  await lab.close()
}
const done = rows.filter(r => !r.refused)
const sorted = done.map(r => r.ms).sort((a, b) => a - b)
const summary = {
  mode: MODE,
  cases: rows.length,
  passed: rows.filter(r => r.ok).length,
  foregroundStolen: rows.filter(r => r.stoleFg).length,
  realInput: rows.filter(r => r.real.length > 0).length,
  flashes: rows.filter(r => r.flash !== undefined).length,
  flashMaxMs: Math.max(0, ...rows.map(r => r.flash ?? 0)),
  medianMs: sorted[sorted.length >> 1],
  p90Ms: sorted[Math.floor(sorted.length * 0.9)],
}
console.log('\nsummary', summary)
mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
writeFileSync(new URL(`./results/bg-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ summary, rows }, null, 2))
process.exit()
