// Agent bench: gives a real model (headless DSH, `bench` profile) tasks on the
// CU Lab app and checks the outcome against what the page itself recorded.
// Measures success, wall time, model steps, tool calls, tool time and tokens.
//
//   pnpm run build && node bench/agent.mjs [--only id,id] [--rounds N] [--mode background|quiet]
//
// --mode runs the profile in that work mode for this run (restored afterwards),
// with a stand-in "user window" kept in front of the lab, and counts how often
// and for how long the foreground left it while the model worked.
//
// Needs the `bench` DSH profile (headless + this plugin, see AGENTS.md).
// Takes over the real mouse inside the lab window while the model works.
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { startLab } from './lab-server.mjs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
const DSH = join(homedir(), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const WORKSPACE = opt('--cwd', 'D:\\AI\\Workspace\\bench')
const PROFILE = opt('--profile', 'bench')
const MODE = opt('--mode')
// Tasks a background run can do without the foreground (no right / double click, no drag).
const BACKGROUND_TASKS = ['expand', 'form', 'list', 'modal', 'tiny', 'popup', 'order', 'chat', 'form-long', 'scroll-find', 'toast']

const hits = (lab, id) => lab.events.some(e => e.kind === 'mousedown' && e.t === id || e.kind === 'click' && e.t === id)
const TASKS = [
  { id: 'expand', text: '屏幕上有个“CU Lab”窗口。把“动态”里成子轩那条动态展开全文，然后告诉我这条动态最后一句话是什么。',
    check: (lab, answer) => lab.state.expanded === true && /早点睡觉/.test(answer) },
  { id: 'form', text: '在“CU Lab”窗口里勾选“自动登录”，单选选“乙”，再在搜索框里输入“测试123”。',
    check: lab => lab.state['check-1'] === true && lab.state['radio-b'] === true && lab.state.search === '测试123' },
  { id: 'list', text: '在“CU Lab”窗口右侧的列表里选中“项目 37”。',
    check: lab => lab.state.selected === 'item-37' },
  { id: 'slider', text: '在“CU Lab”窗口里把右侧的滑块拖到大约一半（50% 左右）。',
    check: lab => typeof lab.state.slider === 'number' && Math.abs(lab.state.slider - 50) <= 12 },
  { id: 'context', text: '在“CU Lab”窗口里右键“右键我”，在弹出的菜单里选“删除”。',
    check: lab => lab.state.menu === 'menu-delete' },
  { id: 'modal', text: '在“CU Lab”窗口点“打开弹窗”，然后在弹窗里点“确定”。',
    check: lab => lab.state.dialog === 'dialog-ok' },
  { id: 'tiny', text: '在“CU Lab”窗口“尺寸”那一行里，点最小的那个按钮（上面是一个小圆点）。',
    check: lab => hits(lab, 'btn-14') },
  { id: 'popup', text: '在“CU Lab”窗口打开林夏那条动态的详情窗口；在详情窗口里点“查看全文”，再点“赞”，最后点“关闭”。',
    check: lab => lab.state.detailExpanded === true && lab.state.detailLiked === true && lab.state.detailClosed === true },
  // Waiting tasks (chat.html): a loading page and AI-chat style streamed answers.
  // `react` is how long the model took to act after the page finished.
  { id: 'order', page: 'chat.html', cfg: { loadMs: 4000 }, done: 'orderDone',
    text: '屏幕上有个“CU Lab 助手”窗口。点右侧的“提交订单”，等它提交完成，告诉我订单编号。',
    check: (lab, answer) => Boolean(lab.state.orderNo) && answer.includes(lab.state.orderNo) },
  { id: 'chat', page: 'chat.html', cfg: { thinkMs: 1000, streamMs: 5000 }, done: 'chatDone',
    text: '在“CU Lab 助手”窗口的输入框里问“怎样提高效率？”并发送，等回答完整显示后，告诉我回答的最后一句话。',
    check: (lab, answer) => Boolean(lab.state.chatDone) && /祝你今天顺利/.test(answer) },
  { id: 'chat-short', page: 'chat.html', cfg: { thinkMs: 400, streamMs: 1000 }, done: 'chatDone',
    text: '在“CU Lab 助手”窗口的输入框里问“你好”并发送，等回答完整显示后，告诉我回答的最后一句话。',
    check: (lab, answer) => Boolean(lab.state.chatDone) && /祝你今天顺利/.test(answer) },
  { id: 'skeleton', page: 'chat.html', cfg: { skSteps: [800, 2000, 3200, 4200], skShimmer: false }, done: 'skDone',
    text: '在“CU Lab 助手”窗口右侧的数据看板点“刷新数据”，等数据全部加载出来后，告诉我本月营收是多少。',
    check: (lab, answer) => Boolean(lab.state.skDone) && /38,?520/.test(answer) },
  // Work chores (work.html): long typing, finding a row far down a list, a toast that hides itself.
  { id: 'form-long', page: 'work.html',
    text: '在“CU Lab 工作台”窗口的收货信息里：收件人填“欧阳 Lab”，电话填“138-0013-8000”，地址填三行，第一行“北京市海淀区中关村大街 27 号”，第二行“创新大厦 B 座 1203 室”，第三行“（工作日 9:00-18:00 收货）”；然后点“保存”。',
    check: lab => lab.state.form?.name === '欧阳 Lab' && lab.state.form?.phone === '138-0013-8000' && lab.state.form?.addr?.replace(/\r/g, '') === '北京市海淀区中关村大街 27 号\n创新大厦 B 座 1203 室\n（工作日 9:00-18:00 收货）' },
  { id: 'scroll-find', page: 'work.html',
    text: '在“CU Lab 工作台”窗口的通知列表里找到“第 48 条通知”，点它右边的“确认”。',
    check: lab => lab.state.ack === 48 },
  { id: 'toast', page: 'work.html', cfg: { toastMs: 4000 },
    text: '在“CU Lab 工作台”窗口点“复制链接”，然后点底部弹出提示里的“撤销”。注意提示几秒后会自动消失。',
    check: lab => Boolean(lab.state.undo) },
]

/** Run one task through headless DSH, collecting its JSON events with arrival times. */
function runDsh(text) {
  return new Promise(resolve => {
    const t0 = Date.now()
    const child = spawn(process.execPath, [DSH, '--profile', PROFILE, '--json', `${text}（只通过操作屏幕完成，不要用命令行、网页抓取或读取源码。）`], { cwd: WORKSPACE, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const events = []
    let stderr = ''
    createInterface({ input: child.stdout }).on('line', line => { try { events.push({ at: Date.now() - t0, ...JSON.parse(line) }) } catch {} })
    child.stderr.on('data', c => { stderr += c })
    const kill = setTimeout(() => child.kill(), 6 * 60_000)
    child.on('exit', code => { clearTimeout(kill); resolve({ code, t0, ms: Date.now() - t0, events, stderr }) })
  })
}

function analyse(run) {
  const ev = run.events
  const steps = ev.filter(e => e.type === 'status' && e.phase === 'step_end')
  const tokens = steps.reduce((a, s) => ({ input: a.input + (s.usage?.inputTokens ?? 0), output: a.output + (s.usage?.outputTokens ?? 0), cached: a.cached + (s.usage?.cacheReadTokens ?? 0) }), { input: 0, output: 0, cached: 0 })
  // Tool time: from a tool call event to its result event.
  const calls = ev.filter(e => /tool/.test(e.type) && /call|start/.test(e.type) || e.type === 'tool_call')
  const results = ev.filter(e => /tool/.test(e.type) && /result|end/.test(e.type) || e.type === 'tool_result')
  let toolMs = 0
  for (const r of results) {
    const c = calls.find(c => (c.callId ?? c.id) !== undefined && (c.callId ?? c.id) === (r.callId ?? r.id))
    if (c) toolMs += r.at - c.at
  }
  const names = calls.map(c => c.name ?? c.toolName ?? c.tool?.name ?? '?')
  const errors = results.filter(r => r.isError || r.error).length
  const final = ev.find(e => e.type === 'final')
  return { steps: steps.length, tools: calls.length, toolNames: names, toolMs, errors, tokens, answer: final?.text ?? '', reason: final?.reason?.kind ?? `exit ${run.code}` }
}

const only = opt('--only')?.split(',') ?? (MODE === 'background' ? BACKGROUND_TASKS : undefined)

// Switch the profile's work mode for this run.
const PATCH = join(homedir(), '.dsh', 'profiles', PROFILE, 'cordis.patch.yml')
let restorePatch
if (MODE) {
  const before = readFileSync(PATCH, 'utf8')
  if (!/^ {4}workMode: \w+$/m.test(before)) throw new Error(`no workMode line in ${PATCH}`)
  writeFileSync(PATCH, before.replace(/^ {4}workMode: \w+$/m, `    workMode: ${MODE}`))
  restorePatch = () => writeFileSync(PATCH, before)
  process.on('exit', restorePatch)
}

/** Sample the foreground window while a task runs (koffi from the DSH CLI, as the bench lab sets up). */
async function foregroundWatch(userTitle) {
  const { createRequire } = await import('node:module')
  const { findKoffi } = await import('../lib/types/native/koffi-path.js')
  const koffi = createRequire(import.meta.url)(findKoffi())
  const user32 = koffi.load('user32.dll')
  const GetForegroundWindow = user32.func('void* __stdcall GetForegroundWindow()')
  const FindWindowW = user32.func('void* __stdcall FindWindowW(str16 cls, str16 title)')
  const user = koffi.address(FindWindowW(null, userTitle))
  const away = [] // [start, end] spans with the foreground elsewhere
  let since
  const timer = setInterval(() => {
    const fg = koffi.address(GetForegroundWindow())
    if (fg !== user && since === undefined) since = Date.now()
    else if (fg === user && since !== undefined) { away.push(Date.now() - since); since = undefined }
  }, 50)
  return {
    inFront: () => koffi.address(GetForegroundWindow()) === user,
    stop() { clearInterval(timer); if (since !== undefined) away.push(Date.now() - since); return away },
  }
}
const rounds = Number(opt('--rounds', '1'))
const rows = []
console.log(`CU Lab agent bench — profile ${PROFILE}, ${rounds} round(s). Taking over the mouse inside the lab window; keep your hands off it.`)
for (let r = 0; r < rounds; r++) {
  for (const task of TASKS) {
    if (only && !only.includes(task.id)) continue
    const lab = await startLab()
    try {
      lab.cfg = task.cfg ?? {}
      await lab.open({ page: task.page ?? '' })
      await sleep(600)
      let watch
      if (MODE) {
        await lab.openWindow({ x: 860, y: 330, width: 520, height: 440, page: 'user.html', win: 'user', title: 'CU Lab 用户窗口' })
        await sleep(800)
        watch = await foregroundWatch('CU Lab 用户窗口')
        if (!watch.inFront()) { watch.stop(); throw new Error('the user window is not in front; not starting') }
      }
      const run = await runDsh(task.text)
      const away = watch?.stop()
      await sleep(500)
      const a = analyse(run)
      const ok = Boolean(task.check(lab, a.answer))
      const clicks = lab.events.filter(e => e.kind === 'mousedown').length
      // Reaction: from the page finishing to the model's next action (tool call or final answer).
      const done = task.done && lab.state[task.done]
      const next = done ? run.events.find(e => (e.type === 'tool_call' || e.type === 'final') && run.t0 + e.at > done) : undefined
      const react = next ? run.t0 + next.at - done : undefined
      rows.push({ task: task.id, ok, ms: run.ms, ...a, clicks, react, state: lab.state, ...(ok ? {} : { downs: lab.events.filter(e => e.kind === 'mousedown').map(e => ({ t: e.t, x: e.x, y: e.y })), rects: lab.windows?.main?.rects }), ...(away ? { away } : {}), exitAfterFinal: run.events.find(e => e.type === 'final') ? run.ms - run.events.find(e => e.type === 'final').at : undefined, stderr: run.code ? run.stderr.slice(-300) : undefined, events: run.events })
      console.log(`${task.id.padEnd(10)} ${ok ? 'ok  ' : 'FAIL'} ${String(Math.round(run.ms / 100) / 10).padStart(5)}s steps ${String(a.steps).padStart(2)} tools ${String(a.tools).padStart(2)} (${(a.toolMs / 1000).toFixed(1)}s) clicks ${clicks} err ${a.errors} tok ${a.tokens.input}/${a.tokens.output}${react !== undefined ? ` react ${(react / 1000).toFixed(1)}s` : ''}${away ? ` fg-away ${away.length}× (max ${Math.max(0, ...away)}ms)` : ''}  ${a.reason}  ${a.answer.replace(/\s+/g, ' ').slice(0, 60)}`)
    } finally {
      await lab.close()
    }
  }
}
const passed = rows.filter(r => r.ok)
const med = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0 }
const summary = { tasks: rows.length, passed: passed.length, medianSeconds: med(rows.map(r => r.ms)) / 1000, medianSteps: med(rows.map(r => r.steps)), toolErrors: rows.reduce((a, r) => a + r.errors, 0), inputTokens: rows.reduce((a, r) => a + r.tokens.input, 0), reactMedian: med(rows.map(r => r.react).filter(x => x !== undefined)) / 1000 }
console.log('\nsummary', summary)
mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
writeFileSync(new URL(`./results/agent-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ summary, rows }, null, 2))
process.exit()
