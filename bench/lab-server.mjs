// Tiny HTTP server for the CU Lab pages, plus the Chromium window that shows
// them. Everything the pages report (events, target rectangles, state) lands
// in memory here for the bench to check against.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('./lab/', import.meta.url))

// The plugin's in-process fast path loads the koffi.node that DSH ships. A bench
// runs from this repo, outside DSH, so point it at the DSH CLI's copy (as the
// headless bench profile would find it) instead of silently measuring the
// slower C#-only path.
if (!process.env.DSH_KOFFI_PATH) {
  const cli = join(homedir(), 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node')
  if (existsSync(cli)) process.env.DSH_KOFFI_PATH = cli
  else console.warn('bench: DSH koffi.node not found; the native fast path is off for this run')
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }

/** Move a top-level window by title (in DIPs; this process is not DPI aware) without activating it. */
async function placeWindow(title, { x, y, width, height }) {
  const { createRequire } = await import('node:module')
  const { findKoffi } = await import('../lib/types/native/koffi-path.js')
  const koffi = createRequire(import.meta.url)(findKoffi())
  const user32 = koffi.load('user32.dll')
  const FindWindowW = user32.func('void* __stdcall FindWindowW(str16 cls, str16 title)')
  const SetWindowPos = user32.func('int __stdcall SetWindowPos(void* hwnd, void* after, int x, int y, int w, int h, uint32_t flags)')
  for (let i = 0; i < 20; i++) {
    const hwnd = FindWindowW(null, title)
    if (hwnd) { SetWindowPos(hwnd, null, x, y, width, height, 0x0004 | 0x0010); return } // NOZORDER | NOACTIVATE
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error(`window "${title}" not found`)
}

export async function startLab() {
  const lab = {
    events: [],
    state: {},
    windows: {}, // win name -> { rects, dpr, inner, screen, origin }
    listeners: new Set(),
    url: '',
    browser: null,
    profile: '',
    cfg: {}, // timings the pages read from /cfg (load, think, stream, pause)
  }
  const notify = () => { for (const fn of lab.listeners) fn() }
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        res.end('ok')
        let msg
        try { msg = JSON.parse(body) } catch { return }
        const w = lab.windows[msg.win] ??= {}
        if (req.url === '/ev') lab.events.push(msg)
        else if (req.url === '/state') lab.state[msg.key] = msg.value
        else if (req.url === '/rects') Object.assign(w, { rects: msg.rects, dpr: msg.dpr, inner: msg.inner, screen: msg.screen, at: msg.ts })
        else if (req.url === '/origin') w.origin = { x: msg.ox, y: msg.oy, at: Date.now() }
        else if (req.url === '/hello') w.hello = msg.ts
        notify()
      })
      return
    }
    if ((req.url ?? '').split('?')[0] === '/cfg') { res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(lab.cfg)); return }
    const name = (req.url ?? '/').split('?')[0] === '/' ? 'index.html' : (req.url ?? '').split('?')[0].replace(/^\/+/, '')
    const file = join(ROOT, name)
    if (!file.startsWith(ROOT) || !existsSync(file)) { res.statusCode = 404; res.end(); return }
    res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream')
    res.setHeader('cache-control', 'no-store')
    res.end(readFileSync(file))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  lab.url = `http://127.0.0.1:${server.address().port}/`

  /** Resolve once `pred()` is truthy (checked on every report), or after `ms` with undefined. */
  lab.waitFor = (pred, ms = 5000) => new Promise(resolve => {
    const hit = pred()
    if (hit) return resolve(hit)
    const timer = setTimeout(() => { lab.listeners.delete(check); resolve(undefined) }, ms)
    function check() {
      const v = pred()
      if (v) { clearTimeout(timer); lab.listeners.delete(check); resolve(v) }
    }
    lab.listeners.add(check)
  })

  lab.browserExe = () => {
    const exe = [
      join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    ].find(existsSync)
    if (!exe) throw new Error('Chrome or Edge not found')
    return exe
  }
  /** Command line for the lab's app window, on a fresh throwaway profile. */
  lab.browserArgs = ({ x = 120, y = 30, width = 1180, height = 760, page = '' } = {}) => {
    lab.profile = mkdtempSync(join(tmpdir(), 'cu-lab-'))
    return [
      `--user-data-dir=${lab.profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-features=Translate', `--window-position=${x},${y}`, `--window-size=${width},${height}`,
      `--app=${lab.url}${page}`,
    ]
  }
  /** Open the lab in its own Chromium app window with a throwaway profile (never the user's browser profile). */
  lab.open = async (opts = {}) => {
    lab.browser = spawn(lab.browserExe(), lab.browserArgs(opts), { stdio: 'ignore', windowsHide: false })
    const ok = await lab.waitFor(() => lab.windows.main?.rects, 20000)
    if (!ok) throw new Error('lab window did not report in')
    return lab.browser.pid
  }

  /** Another app window of the same throwaway browser (its page reports under its own window name). */
  lab.openWindow = async ({ x, y, width, height, page, win, title }) => {
    if (!lab.browser) throw new Error('open the main window first')
    const exe = lab.browser.spawnfile
    spawn(exe, [
      `--user-data-dir=${lab.profile}`, '--no-first-run', '--no-default-browser-check',
      `--window-position=${x},${y}`, `--window-size=${width},${height}`, `--app=${lab.url}${page}`,
    ], { stdio: 'ignore', windowsHide: false })
    if (!await lab.waitFor(() => lab.windows[win]?.rects, 15000)) throw new Error(`${win} window did not report in`)
    // A second window of a running browser opens where the first one is, whatever --window-position says: move it.
    await placeWindow(title, { x, y, width, height })
  }

  lab.close = async () => {
    try { lab.browser?.kill() } catch {}
    server.close()
    await new Promise(r => setTimeout(r, 500))
    try { rmSync(lab.profile, { recursive: true, force: true }) } catch {}
  }

  /** Events since index `from` that match. */
  lab.since = (from, pred = () => true) => lab.events.slice(from).filter(pred)
  return lab
}
