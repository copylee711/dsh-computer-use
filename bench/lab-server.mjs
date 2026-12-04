// Tiny HTTP server for the CU Lab pages, plus the Chromium window that shows
// them. Everything the pages report (events, target rectangles, state) lands
// in memory here for the bench to check against.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('./lab/', import.meta.url))
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }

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
        else if (req.url === '/origin') w.origin = { x: msg.ox, y: msg.oy }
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

  /** Open the lab in its own Chromium app window with a throwaway profile (never the user's browser profile). */
  lab.open = async ({ x = 120, y = 30, width = 1180, height = 760, page = '' } = {}) => {
    const exe = [
      join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    ].find(existsSync)
    if (!exe) throw new Error('Chrome or Edge not found')
    lab.profile = mkdtempSync(join(tmpdir(), 'cu-lab-'))
    lab.browser = spawn(exe, [
      `--user-data-dir=${lab.profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-features=Translate', `--window-position=${x},${y}`, `--window-size=${width},${height}`,
      `--app=${lab.url}${page}`,
    ], { stdio: 'ignore', windowsHide: false })
    const ok = await lab.waitFor(() => lab.windows.main?.rects, 20000)
    if (!ok) throw new Error('lab window did not report in')
    return lab.browser.pid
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
