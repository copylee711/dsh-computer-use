// Extended multi-UI-technology bench matrix: compares foreground click accuracy,
// OCR/UIA coverage, background operation coverage (fg stolen, real input, flash ms),
// and adaptive backend recommendations across Windows UI stacks:
//
//   Win32      — native CreateWindowEx HWND target (bench/targets/win32-target.cs)
//   WinForms   — native WinForms target (bench/targets/winforms-target.cs)
//   WPF        — native WPF target (bench/targets/wpf-target.cs)
//   WinUI      — Windows Calculator (optional external probe)
//   Chromium   — CU Lab in Chrome / Edge (bench/lab-server.mjs)
//   Electron   — VS Code (optional external probe)
//   Qt         — Qt Designer / --qt-exe (optional external probe)
//   Canvas     — self-drawn GDI+ Canvas with empty UIA tree (bench/targets/canvas-target.cs)
//   Office     — Word / Excel / PowerPoint (optional external probe)
//
// Usage:
//   pnpm run build && node bench/matrix.mjs [--mode foreground|background|both]
//                                           [--targets win32,winforms,wpf,canvas,chromium]
//                                           [--include-external] [--qt-exe <path>]
//                                           [--compile-only]
//
// Takes over the real mouse and keyboard in foreground mode (inside its own test
// windows only). Don't touch the mouse while it runs.
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { makeHarness } from './harness.mjs'
import { startLab } from './lab-server.mjs'

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }

const MODE = opt('--mode', 'both')
const COMPILE_ONLY = flag('--compile-only')
const INCLUDE_EXTERNAL = flag('--include-external')
const QT_EXE = opt('--qt-exe', '')
const ALL_TECHS = ['win32', 'winforms', 'wpf', 'winui', 'chromium', 'electron', 'qt', 'canvas', 'office']
const BUILTIN_TECHS = new Set(['win32', 'winforms', 'wpf', 'canvas', 'chromium'])
const selected = opt('--targets')
  ? opt('--targets').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  : ALL_TECHS

const TARGETS_DIR = fileURLToPath(new URL('./targets/', import.meta.url))
const CACHE_DIR = join(tmpdir(), 'cu-bench-targets')
const FW_DIR = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319'
const CSC = join(FW_DIR, 'csc.exe')

const NATIVE_SPECS = {
  win32: {
    label: 'Win32',
    rep: '自建 Win32 原生控件',
    src: join(TARGETS_DIR, 'win32-target.cs'),
    refs: ['System.dll', 'System.Web.Extensions.dll'],
    winexe: true,
  },
  winforms: {
    label: 'WinForms',
    rep: '自建 WinForms 测试程序',
    src: join(TARGETS_DIR, 'winforms-target.cs'),
    refs: ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll'],
    winexe: true,
  },
  wpf: {
    label: 'WPF',
    rep: '自建 WPF 测试程序',
    src: join(TARGETS_DIR, 'wpf-target.cs'),
    refs: ['System.dll', 'System.Core.dll', 'System.Xaml.dll', 'System.Web.Extensions.dll', 'WindowsBase.dll', 'PresentationCore.dll', 'PresentationFramework.dll'],
    lib: join(FW_DIR, 'WPF'),
    winexe: true,
  },
  canvas: {
    label: '自绘界面',
    rep: 'Canvas 自绘测试程序 (无 UIA)',
    src: join(TARGETS_DIR, 'canvas-target.cs'),
    refs: ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll'],
    winexe: true,
  },
}

const EXTERNAL_META = {
  winui: { label: 'WinUI', rep: 'Windows 计算器' },
  chromium: { label: 'Chromium', rep: 'CU Lab (Chrome / Edge)' },
  electron: { label: 'Electron', rep: 'VS Code' },
  qt: { label: 'Qt', rep: 'Qt Designer / Qt 应用' },
  office: { label: 'Office', rep: 'Word / Excel / PowerPoint' },
}

function compileTarget(key) {
  const spec = NATIVE_SPECS[key]
  if (!spec) throw new Error(`unknown native target: ${key}`)
  if (!existsSync(CSC)) throw new Error(`in-box csc.exe not found at ${CSC}`)
  mkdirSync(CACHE_DIR, { recursive: true })
  const srcText = readFileSync(spec.src, 'utf8')
  const hash = createHash('sha1').update(srcText).digest('hex').slice(0, 10)
  const exe = join(CACHE_DIR, `cu-matrix-${key}-${hash}.exe`)
  if (existsSync(exe)) return exe
  const args = [
    '-nologo',
    '-langversion:5',
    `-target:${spec.winexe ? 'winexe' : 'exe'}`,
    `-out:${exe}`,
    ...(spec.lib ? [`-lib:${spec.lib}`] : []),
    ...spec.refs.map(r => `-r:${r}`),
    spec.src,
  ]
  execFileSync(CSC, args, { stdio: 'pipe' })
  return exe
}

if (COMPILE_ONLY) {
  console.log('Compiling all 4 self-contained C# 5 matrix targets...')
  for (const key of Object.keys(NATIVE_SPECS)) {
    const exe = compileTarget(key)
    console.log(`  ok  ${key.padEnd(10)} -> ${exe}`)
  }
  console.log('All native matrix targets compiled cleanly.')
  process.exit(0)
}

function startReportServer() {
  const events = []
  let rects = {}
  let state = {}
  let hwnd = 0
  let title = ''
  let ready = false
  const server = createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(404).end(); return }
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      try {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (typeof msg.hwnd === 'number' && msg.hwnd > 0) hwnd = msg.hwnd
        if (typeof msg.title === 'string' && msg.title) title = msg.title
        if (msg.rects && typeof msg.rects === 'object') rects = msg.rects
        if (msg.state && typeof msg.state === 'object') state = { ...state, ...msg.state }
        if (msg.kind === 'ready') ready = true
        events.push(msg)
      } catch { /* ignore malformed */ }
      res.writeHead(200).end('ok')
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const url = `http://127.0.0.1:${addr.port}/report`
      resolve({
        url,
        events,
        get rects() { return rects },
        get state() { return state },
        get hwnd() { return hwnd },
        get title() { return title },
        get ready() { return ready },
        async waitFor(fn, ms = 4000) {
          const end = Date.now() + ms
          while (Date.now() < end) {
            const v = fn()
            if (v) return v
            await sleep(40)
          }
          return undefined
        },
        close() { return new Promise(r => server.close(() => r())) },
      })
    })
  })
}

function detectExternalExe(tech) {
  const local = process.env.LOCALAPPDATA ?? ''
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  if (tech === 'winui') {
    const p = 'C:\\Windows\\System32\\calc.exe'
    return existsSync(p) ? { path: p, titleHint: '计算器|Calculator' } : null
  }
  if (tech === 'electron') {
    const candidates = [
      join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      join(pf, 'Microsoft VS Code', 'Code.exe'),
    ]
    const found = candidates.find(existsSync)
    return found ? { path: found, args: ['--new-window', '--disable-extensions'], titleHint: 'Visual Studio Code' } : null
  }
  if (tech === 'qt') {
    if (QT_EXE && existsSync(QT_EXE)) return { path: QT_EXE, titleHint: '' }
    const candidates = [
      join(pf, 'Qt', 'Tools', 'QtCreator', 'bin', 'qtcreator.exe'),
      join(local, 'Programs', 'Qt', 'designer.exe'),
    ]
    const found = candidates.find(existsSync)
    return found ? { path: found, titleHint: 'Qt' } : null
  }
  if (tech === 'office') {
    const candidates = [
      join(pf, 'Microsoft Office', 'root', 'Office16', 'EXCEL.EXE'),
      join(pf86, 'Microsoft Office', 'root', 'Office16', 'EXCEL.EXE'),
      join(pf, 'Microsoft Office', 'root', 'Office16', 'WINWORD.EXE'),
    ]
    const found = candidates.find(existsSync)
    return found ? { path: found, titleHint: 'Excel|Word' } : null
  }
  return null
}

function rectCenter(r) {
  return { x: Math.round(r[0] + r[2] / 2), y: Math.round(r[1] + r[3] / 2) }
}

async function runNativeTarget(tech) {
  const spec = NATIVE_SPECS[tech]
  const exe = compileTarget(tech)
  const report = await startReportServer()
  const child = spawn(exe, ['--report', report.url], { windowsHide: false, stdio: 'ignore' })
  const fgResults = []
  const bgResults = []
  let uiaNodes = 0

  try {
    if (!await report.waitFor(() => report.ready && Object.keys(report.rects).length > 0, 8000)) {
      throw new Error(`${tech} target did not become ready`)
    }
    await sleep(300)

    // Probe UIA coverage
    const probeH = await makeHarness({ overlay: false, workMode: 'efficient' })
    try {
      const els = await probeH.computer.elements('window', report.hwnd).catch(() => [])
      uiaNodes = els.length
    } finally {
      await probeH.close()
    }

    // Foreground accuracy & OCR target test
    if (MODE === 'foreground' || MODE === 'both') {
      const h = await makeHarness({ overlay: true, workMode: 'efficient' })
      try {
        await h.helper.call('focus', { hwnd: report.hwnd }).catch(() => {})
        await sleep(250)
        await h.act({ action: 'screenshot', force: true })

        const clickPhysical = async (name, id, check) => {
          const r = report.rects[id]
          if (!r) return
          const c = rectCenter(r)
          const from = report.events.length
          const res = await h.act({ action: 'left_click', coordinate: await h.model(c) })
          const ev = await report.waitFor(() => report.events.slice(from).find(e => e.kind === 'mousedown' || e.kind === 'click' || e.kind === 'change'), 1500)
          const errPx = ev && ev.x > 0 && ev.y > 0 ? Math.round(Math.hypot(ev.x - c.x, ev.y - c.y)) : 0
          const ok = !res.error && Boolean(await report.waitFor(check, 1500))
          fgResults.push({ name, ok, errPx, ms: res.ms, error: res.error })
        }

        if (tech === 'canvas') {
          await clickPhysical('coord btn-save', 'btn-save', () => report.state['hit_btn-save'] === true)
          await clickPhysical('coord btn-small 20px', 'btn-small', () => report.state['hit_btn-small'] === true)
          // OCR target click on zero-UIA canvas row!
          const resOcr = await h.act({ action: 'left_click', target: '我的手机' })
          const okOcr = !resOcr.error && Boolean(await report.waitFor(() => report.state['hit_row-2'] === true, 2000))
          fgResults.push({ name: 'OCR target 我的手机', ok: okOcr, errPx: 0, ms: resOcr.ms, error: resOcr.error })
        } else {
          await clickPhysical('coord btn-ok', 'btn-ok', () => report.state.btnOk === true)
          await clickPhysical('coord btn-small 22px', 'btn-small', () => report.state.btnSmall === true)
          await clickPhysical('coord check-1', 'check-1', () => report.state.check1 === true)
          if (report.rects['input-1']) {
            const res = await h.act({ action: 'type', coordinate: await h.model(rectCenter(report.rects['input-1'])), text: '测试 matrix 123', replace: true })
            const ok = !res.error && Boolean(await report.waitFor(() => String(report.state.input ?? '').includes('测试 matrix 123'), 2000))
            fgResults.push({ name: 'type input-1', ok, errPx: 0, ms: res.ms, error: res.error })
          }
          if (report.rects['tab-alt']) {
            await clickPhysical('coord tab-alt', 'tab-alt', () => report.state.tab === 'tab-alt')
            await clickPhysical('coord tab-main', 'tab-main', () => report.state.tab === 'tab-main')
          }
        }
      } finally {
        await h.close()
      }
    }

    // Background mode coverage test (user window stays in front)
    if (MODE === 'background' || MODE === 'both') {
      const lab = await startLab()
      const h = await makeHarness({ overlay: true, workMode: 'background' })
      const REAL_INPUT = new Set(['move', 'click', 'button', 'drag', 'keys', 'type', 'scroll', 'focus'])
      let sent = [], flashes = []
      const origCall = h.helper.call.bind(h.helper)
      h.helper.call = async (cmd, args, ...rest) => {
        sent.push(cmd)
        const out = await origCall(cmd, args, ...rest)
        if (cmd === 'act_bg' && out?.foregroundTakenMs !== undefined) flashes.push(out.foregroundAwayMs ?? out.foregroundTakenMs)
        return out
      }
      try {
        await lab.openWindow({ x: 860, y: 330, width: 460, height: 380, page: 'user.html', win: 'user', title: 'CU Lab 用户窗口' })
        await sleep(900)
        const fg0 = await origCall('foreground')
        const userHwnd = fg0?.hwnd
        const targetRow = (await h.computer.windows()).find(w => w.hwnd === report.hwnd)
        if (targetRow) h.computer.setWork(targetRow)

        const bgCheck = async (name, input, expectFn, expectRefuse = false) => {
          sent = []; flashes = []
          const res = await h.act(input)
          const reached = expectFn ? Boolean(await report.waitFor(expectFn, 2000)) : !res.error
          await sleep(120)
          const real = sent.filter(c => REAL_INPUT.has(c))
          const fg = await origCall('foreground').catch(() => undefined)
          const stoleFg = Boolean(userHwnd && fg?.hwnd !== userHwnd)
          const refused = /NEEDS_FOREGROUND/.test(res.error ?? '')
          const ok = expectRefuse ? refused && !stoleFg && real.length === 0 : reached && !stoleFg && real.length === 0
          bgResults.push({ name, ok, reached, refused, stoleFg, real: real.length, flashMs: flashes[0] ?? 0, ms: res.ms, error: res.error })
          if (stoleFg && userHwnd) await origCall('focus', { hwnd: userHwnd }).catch(() => {})
        }

        if (tech === 'canvas') {
          // Canvas has no UIA controls -> background click must cleanly refuse with NEEDS_FOREGROUND, never steal focus.
          await bgCheck('bg click (expect refuse)', { action: 'left_click', coordinate: await h.model(rectCenter(report.rects['btn-save'])) }, null, true)
        } else {
          report.state.btnOk = false
          await bgCheck('bg click btn-ok', { action: 'left_click', coordinate: await h.model(rectCenter(report.rects['btn-ok'])) }, () => report.state.btnOk === true)
          const prevCheck = Boolean(report.state.check1)
          await bgCheck('bg click check-1', { action: 'left_click', coordinate: await h.model(rectCenter(report.rects['check-1'])) }, () => Boolean(report.state.check1) !== prevCheck)
          if (report.rects['input-1']) {
            await bgCheck('bg type input-1', { action: 'type', coordinate: await h.model(rectCenter(report.rects['input-1'])), text: 'bg-text-ok', replace: true }, () => String(report.state.input ?? '').includes('bg-text-ok'))
          }
          if (report.rects['list-1']) {
            await bgCheck('bg scroll list-1', { action: 'scroll', coordinate: await h.model(rectCenter(report.rects['list-1'])), scroll_direction: 'down', scroll_amount: 5 }, () => (Number(report.state.topIndex ?? report.state.scrollOffset ?? 0)) > 0)
          }
        }
        const stats = h.computer.backendStats.summary()
        return buildRow(tech, spec.label, spec.rep, 'ok', uiaNodes, fgResults, bgResults, stats[0]?.recommendedBgClick ?? 'auto')
      } finally {
        await h.close()
        await lab.close()
      }
    }

    return buildRow(tech, spec.label, spec.rep, 'ok', uiaNodes, fgResults, bgResults, 'auto')
  } finally {
    try { child.kill() } catch { /* ignore */ }
    await report.close()
  }
}

async function runChromiumTarget() {
  const lab = await startLab()
  const fgResults = []
  const bgResults = []
  let uiaNodes = 0
  try {
    await lab.open({ page: '' })
    await sleep(800)
    const h = await makeHarness({ overlay: true, workMode: MODE === 'background' ? 'background' : 'efficient' })
    try {
      const row = await h.calibrate(lab, 'main', 'CU Lab')
      uiaNodes = (await h.computer.elements('window', row.hwnd).catch(() => [])).length
      if (MODE === 'foreground' || MODE === 'both') {
        await h.act({ action: 'screenshot', force: true })
        for (const [label, id, expectFn] of [
          ['tab 表单', 'tab-forms', () => lab.state.tab === 'tab-forms'],
          ['按钮 14px', 'btn-14', () => lab.since(0, e => e.t === 'btn-14').length > 0],
          ['复选框', 'check-1', () => lab.state['check-1'] === true],
        ]) {
          const p = h.physical(lab, 'main', id)
          const res = await h.act({ action: 'left_click', coordinate: await h.model(p) })
          const ok = !res.error && Boolean(await lab.waitFor(expectFn, 1500))
          fgResults.push({ name: label, ok, errPx: 0, ms: res.ms, error: res.error })
        }
      }
    } finally {
      await h.close()
    }
    if (MODE === 'background' || MODE === 'both') {
      const hBg = await makeHarness({ overlay: true, workMode: 'background' })
      const origCall = hBg.helper.call.bind(hBg.helper)
      let flashes = []
      hBg.helper.call = async (cmd, args, ...rest) => {
        const out = await origCall(cmd, args, ...rest)
        if (cmd === 'act_bg' && out?.foregroundTakenMs !== undefined) flashes.push(out.foregroundAwayMs ?? out.foregroundTakenMs)
        return out
      }
      try {
        await lab.openWindow({ x: 860, y: 330, width: 460, height: 380, page: 'user.html', win: 'user', title: 'CU Lab 用户窗口' })
        await sleep(900)
        const userHwnd = (await origCall('foreground'))?.hwnd
        const labWin = (await hBg.computer.windows()).find(w => w.title === 'CU Lab')
        if (labWin) hBg.computer.setWork(labWin)
        for (const [name, id, expectFn] of [
          ['bg tab 动态', 'tab-feed', () => lab.state.tab === 'tab-feed'],
          ['bg btn-40', 'btn-40', () => lab.since(0, e => e.t === 'btn-40').length > 0],
        ]) {
          flashes = []
          const res = await hBg.act({ action: 'left_click', coordinate: await hBg.model(hBg.physical(lab, 'main', id)) })
          const reached = Boolean(await lab.waitFor(expectFn, 2000))
          const fg = await origCall('foreground').catch(() => undefined)
          const stoleFg = Boolean(userHwnd && fg?.hwnd !== userHwnd)
          bgResults.push({ name, ok: reached && !stoleFg, reached, refused: false, stoleFg, real: 0, flashMs: flashes[0] ?? 0, ms: res.ms, error: res.error })
        }
      } finally {
        await hBg.close()
      }
    }
    return buildRow('chromium', 'Chromium', 'CU Lab (Chrome / Edge)', 'ok', uiaNodes, fgResults, bgResults, 'cdp / post_click')
  } finally {
    await lab.close()
  }
}

async function runExternalProbe(tech) {
  const meta = EXTERNAL_META[tech]
  const found = detectExternalExe(tech)
  if (!found || (!INCLUDE_EXTERNAL && !opt('--targets'))) {
    return buildRow(tech, meta.label, meta.rep, found ? 'skipped (pass --include-external)' : 'skipped (not installed)', 0, [], [], 'auto')
  }
  const child = spawn(found.path, found.args ?? [], { windowsHide: false, stdio: 'ignore', detached: true })
  const h = await makeHarness({ overlay: false, workMode: 'background' })
  try {
    await sleep(2200)
    const re = found.titleHint ? new RegExp(found.titleHint, 'i') : null
    const win = (await h.computer.windows()).find(w => w.pid === child.pid || (re && re.test(w.title)))
    if (!win) return buildRow(tech, meta.label, meta.rep, 'window not detected', 0, [], [], 'auto')
    const els = await h.computer.elements('window', win.hwnd).catch(() => [])
    const strategy = tech === 'office' ? 'office_* COM / UIA' : tech === 'qt' ? 'physical' : tech === 'electron' ? 'workMode / post_click' : 'uia'
    return buildRow(tech, meta.label, meta.rep, 'probed', els.length, [], [], strategy)
  } finally {
    try { process.kill(child.pid) } catch { /* ignore */ }
    await h.close()
  }
}

function buildRow(tech, label, rep, status, uiaNodes, fgResults, bgResults, recommended) {
  const fgPassed = fgResults.filter(r => r.ok).length
  const bgPassed = bgResults.filter(r => r.ok).length
  const errs = fgResults.map(r => r.errPx).filter(n => typeof n === 'number').sort((a, b) => a - b)
  const medianErrPx = errs.length ? errs[errs.length >> 1] : undefined
  const fgStolen = bgResults.filter(r => r.stoleFg).length
  const maxFlashMs = Math.max(0, ...bgResults.map(r => r.flashMs ?? 0))
  return {
    tech,
    label,
    rep,
    status,
    uiaNodes,
    fg: fgResults.length ? `${fgPassed}/${fgResults.length}` : '-',
    medianErrPx: medianErrPx !== undefined ? `${medianErrPx}px` : '-',
    bg: bgResults.length ? `${bgPassed}/${bgResults.length}` : '-',
    fgStolen,
    maxFlashMs,
    recommended,
    fgResults,
    bgResults,
  }
}

console.log(`CU Multi-Technology Matrix Bench — mode=${MODE} targets=${selected.join(',')}`)
const matrix = []
for (const tech of selected) {
  if (!ALL_TECHS.includes(tech)) continue
  try {
    let row
    if (tech === 'chromium') row = await runChromiumTarget()
    else if (NATIVE_SPECS[tech]) row = await runNativeTarget(tech)
    else row = await runExternalProbe(tech)
    matrix.push(row)
    console.log(`  [${row.tech.padEnd(8)}] status=${row.status} uia=${row.uiaNodes} fg=${row.fg} err=${row.medianErrPx} bg=${row.bg} fgStolen=${row.fgStolen} flashMax=${row.maxFlashMs}ms`)
  } catch (e) {
    const meta = NATIVE_SPECS[tech] ?? EXTERNAL_META[tech] ?? { label: tech, rep: tech }
    matrix.push(buildRow(tech, meta.label, meta.rep, `error: ${e instanceof Error ? e.message : String(e)}`, 0, [], [], 'auto'))
  }
}

const mdLines = [
  '# UI Technology Bench Matrix',
  '',
  '| 应用技术 | 代表应用 | 状态 | UIA 节点数 | 前台命中 | 落点中位误差 | 后台覆盖 | 抢焦点次数 | 最大闪烁 | 推荐后端 |',
  '| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- |',
  ...matrix.map(r => `| ${r.label} | ${r.rep} | ${r.status} | ${r.uiaNodes} | ${r.fg} | ${r.medianErrPx} | ${r.bg} | ${r.fgStolen} | ${r.maxFlashMs}ms | ${r.recommended} |`),
  '',
]
console.log('\n' + mdLines.join('\n'))

mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
writeFileSync(new URL(`./results/matrix-${stamp}.json`, import.meta.url), JSON.stringify({ mode: MODE, matrix }, null, 2))
writeFileSync(new URL(`./results/matrix-${stamp}.md`, import.meta.url), mdLines.join('\n'))
process.exit(0)
