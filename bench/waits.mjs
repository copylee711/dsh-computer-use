// Wait bench: how long after a page finishes loading, or an AI-chat style
// answer finishes streaming, does the plugin hand the settled screen back,
// and does it ever call a still-changing screen "settled"?
//
//   pnpm run build && node bench/waits.mjs [--only load-4,chat-pause] [--wait 5] [--rounds N]
//
// Per case it clicks the trigger the way the model would, then keeps calling
// `wait` (duration --wait, default 5 s, the usual model choice) until a call
// returns after the page reported "done". It reports:
//   done    when the page finished, from the click
//   lag     from "done" to the end of the first call that could show it
//   calls   tool calls used (each extra one costs the model a round trip)
//   early   calls that said "settled" while the page was still changing
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeHarness } from './harness.mjs'
import { startLab } from './lab-server.mjs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
if (opt('--trace')) process.env.DSH_CU_TRACE = opt('--trace')
const WAIT = Number(opt('--wait', '5'))
// Pause between calls, like the model reading the screenshot before it acts (0 = back to back).
const GAP = Number(opt('--gap', '0'))

const CASES = [
  { id: 'load-1.5', kind: 'order', cfg: { loadMs: 1500 } },
  { id: 'load-4', kind: 'order', cfg: { loadMs: 4000 } },
  { id: 'load-7', kind: 'order', cfg: { loadMs: 7000 } },
  { id: 'chat-1', kind: 'chat', cfg: { thinkMs: 500, streamMs: 1000 } },
  { id: 'chat-3', kind: 'chat', cfg: { thinkMs: 800, streamMs: 3000 } },
  { id: 'chat-6', kind: 'chat', cfg: { thinkMs: 1200, streamMs: 6000 } },
  { id: 'chat-pause', kind: 'chat', cfg: { thinkMs: 800, streamMs: 3000, pauseMs: 1500 } },
  { id: 'chat-sparse', kind: 'chat', cfg: { thinkMs: 600, streamMs: 4000, chunkMs: 250 } },
  // Skeleton dashboards: cards fill in one by one, with shimmering placeholders or static grey ones.
  { id: 'sk-shimmer', kind: 'sk', cfg: { skSteps: [700, 1500, 2300, 3000] } },
  { id: 'sk-static', kind: 'sk', cfg: { skSteps: [500, 1000, 2400, 3000], skShimmer: false } },
  { id: 'sk-slow', kind: 'sk', cfg: { skSteps: [800, 2600, 4400, 6000], skShimmer: false } },
  // A small animation keeps running somewhere in the window: a click that changes nothing must still return quickly.
  { id: 'click-ambient', kind: 'noop', cfg: { ambient: true } },
  { id: 'load-ambient', kind: 'order', cfg: { loadMs: 2000, ambient: true } },
]

const h = await makeHarness({ overlay: true })
const lab = await startLab()
const rows = []
const only = opt('--only')?.split(',')
const rounds = Number(opt('--rounds', '1'))
console.log(`CU Lab wait bench — wait duration ${WAIT}s, gap ${GAP}ms. Taking over the mouse inside the lab window; keep your hands off it.`)
try {
  await lab.open({ page: 'chat.html' })
  await sleep(800)
  await h.calibrate(lab, 'main', 'CU Lab 助手')
  await h.overlay.begin(undefined, 'CU Lab wait bench')
  await h.act({ action: 'screenshot', force: true })
  for (let r = 0; r < rounds; r++) for (const c of CASES) {
    if (only && !only.includes(c.id)) continue
    lab.cfg = c.cfg
    const doneKey = c.kind === 'order' ? 'orderDone' : c.kind === 'sk' ? 'skDone' : 'chatDone'
    delete lab.state[doneKey]
    if (c.kind === 'chat') {
      await h.act({ action: 'type', coordinate: await h.model(h.physical(lab, 'main', 'chat-input')), text: '怎样提高效率？' })
    }
    const trigger = c.kind === 'order' ? 'order-submit' : c.kind === 'chat' ? 'chat-send' : c.kind === 'sk' ? 'sk-refresh' : 'noop'
    const calls = []
    if (c.cfg.ambient) await sleep(500) // let the page start its animation
    const click = await h.act({ action: 'left_click', coordinate: await h.model(h.physical(lab, 'main', trigger)) })
    calls.push({ what: 'click', ...click })
    if (c.kind === 'noop') {
      rows.push({ id: c.id, click: click.ms, calls: 1, early: 0, steps: [`click ${click.ms}ms "${click.text.split(/\r?\n/)[0].slice(0, 60)}"`] })
      console.log(`${c.id.padEnd(12)} click took ${click.ms}ms (nothing changed but a small animation)`)
      continue
    }
    for (let i = 0; i < 6; i++) {
      const done = lab.state[doneKey]
      // A call that ended well after "done" took its screenshot of the finished page.
      if (done && calls.at(-1).end > done + 150) break
      if (GAP) await sleep(GAP)
      const w = await h.act({ action: 'wait', duration: WAIT })
      calls.push({ what: 'wait', ...w })
    }
    await sleep(200)
    const done = lab.state[doneKey]
    const start = click.t0
    const seen = calls.find(x => done && x.end > done + 150)
    const early = calls.filter(x => x.what === 'wait' && (!done || x.end < done) && /settled/i.test(x.text)).length
    const row = {
      id: c.id,
      done: done ? done - start : undefined,
      lag: seen && done ? seen.end - done : undefined,
      calls: calls.length,
      early,
      steps: calls.map(x => `${x.what} ${Math.round((x.end - start) / 100) / 10}s${x.text ? ` "${x.text.split('\n')[0].replace(/^(Waited|left click)/, '$1').slice(0, 60)}"` : ''}${x.error ? ` ERR ${x.error}` : ''}`),
    }
    rows.push(row)
    console.log(`${c.id.padEnd(12)} done ${String(row.done ?? '-').padStart(5)}ms  lag ${String(row.lag ?? '-').padStart(5)}ms  calls ${row.calls}  early ${row.early}`)
    for (const s of row.steps) console.log(`               ${s}`)
    await sleep(600)
  }
} finally {
  await h.close()
  await lab.close()
}
const lags = rows.map(r => r.lag).filter(x => x !== undefined).sort((a, b) => a - b)
const summary = {
  cases: rows.length,
  lagMedian: lags[lags.length >> 1],
  lagMax: lags.at(-1),
  extraCalls: rows.reduce((a, r) => a + r.calls - 1, 0),
  earlySettled: rows.reduce((a, r) => a + r.early, 0),
}
console.log('\nsummary', summary)
mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
writeFileSync(new URL(`./results/waits-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ wait: WAIT, gap: GAP, summary, rows }, null, 2))
process.exit()
