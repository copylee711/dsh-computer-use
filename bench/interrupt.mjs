// Interrupted-wait bench: the agent waits for an AI-chat answer while the user
// steps in (clicks, types, scrolls, reloads the page, or goes off to answer a
// message in another window). Once the answer is done and the user's hands are
// off, how quickly does the wait hand the screen back, and does it ever call a
// page still streaming "settled"?
//
//   pnpm run build && node bench/interrupt.mjs [--only click,reload] [--leg computer|browser] [--wait 20] [--rounds N]
//
// Two legs:
//   computer  the screen-based `computer wait`, on the CU Lab window, with real
//             mouse and keyboard input standing in for the user (unmarked
//             SendInput, so the plugin sees it as the user's own).
//   browser   the text-based `browser wait`, on the same page opened in the
//             plugin's off-screen agent browser; the "user" acts on that tab
//             through the browser tool's own click / type / scroll / reload.
//
// Per case it sends a question, starts the user's actions on a schedule and
// keeps calling wait (duration --wait, default 20 s like the model usually
// asks) until a call returns after `ready` = the later of the answer's end and
// the user's last action. It reports:
//   ready   ms from the send click
//   lag     from `ready` to the end of the first call that could show it
//   calls   wait calls used (each extra one is a model round trip)
//   early   calls that said "settled" while the answer was still streaming
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeHarness } from './harness.mjs'
import { startLab } from './lab-server.mjs'
import { makeUser } from './user-input.mjs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
const WAIT = Number(opt('--wait', '20'))
const LEGS = (opt('--leg', 'computer,browser')).split(',')
const only = opt('--only')?.split(',')
const rounds = Number(opt('--rounds', '1'))
const STREAM = { thinkMs: 800, streamMs: 5000 }
const VK_F5 = 0x74, VK_CTRL = 0x11, VK_A = 0x41, VK_BACK = 0x08

// Each case: when (ms after the send click) the user starts, and what they do.
// `u` is the computer leg's real input; `b` the browser leg's stand-in on the tab.
const CASES = [
  { id: 'none' },
  // No user at all, but the answer stops for 1.5 s halfway: a wait must not call that the end.
  { id: 'pause', cfg: { pauseMs: 1500 } },
  { id: 'click', at: 1500, u: async (x) => { await x.click('noop'); await sleep(600); await x.click('noop') },
    b: async (x) => { await x.click('noop'); await sleep(600); await x.click('noop') } },
  { id: 'type', at: 1500, u: async (x) => { await x.click('chat-input'); await x.user.type('等一下我补充一句', 6) },
    b: async (x) => { await x.click('chat-input'); await x.type('等一下我补充一句') } },
  { id: 'scroll', at: 1500, u: async (x) => { await x.wheel('chat-input', -5); await sleep(800); await x.wheel('chat-input', 5) },
    b: async (x) => { await x.scroll('up'); await sleep(800); await x.scroll('down') } },
  { id: 'reload', at: 2500, u: async (x) => { await x.click('noop'); await x.user.press(VK_F5) },
    b: async (x) => { await x.reload() } },
  // Off to another window to answer a message, then back.
  { id: 'away', at: 1500, computerOnly: true, u: async (x) => {
    await x.user.click(x.at('user', 'user-text').x, x.at('user', 'user-text').y)
    await x.user.type('好的，五分钟后到', 6)
    await x.click('chat-input')
  } },
  // The user keeps typing past the answer's end, then stops.
  { id: 'type-late', at: 4500, u: async (x) => { await x.click('chat-input'); await x.user.type('这个回答我再看看，顺便问下一个问题', 6); await x.user.press(VK_A, [VK_CTRL]); await x.user.press(VK_BACK) },
    b: async (x) => { await x.click('chat-input'); await x.type('这个回答我再看看'); await sleep(2500); await x.type('顺便问下一个问题') } },
]

const h = await makeHarness({ overlay: true, browser: LEGS.includes('browser') })
const lab = await startLab()
const user = await makeUser(h.helper)
const rows = []
const closes = []
console.log(`CU Lab interrupted-wait bench — wait ${WAIT}s, legs ${LEGS.join('+')}. Taking over the mouse and keyboard inside the lab windows; keep your hands off them.`)

/** The computer leg's helpers for a case script. */
const computerUser = {
  user,
  at: (win, id) => h.physical(lab, win, id),
  async click(id) { const p = h.physical(lab, 'main', id); await user.click(p.x, p.y) },
  async wheel(id, notches) { const p = h.physical(lab, 'main', id, 0.5, -3); await user.wheel(p.x, p.y, notches) },
}

/** A wait loop until a call ends after `ready`. */
async function waitLoop(call, readyAt) {
  const calls = []
  for (let i = 0; i < 6; i++) {
    const ready = readyAt()
    if (ready && calls.length && calls.at(-1).end > ready + 150) break
    calls.push(await call())
  }
  return calls
}

function row(leg, c, start, calls, userEnd) {
  const done = lab.state.chatDone
  const ready = done && userEnd ? Math.max(done, userEnd) : done
  const seen = calls.find(x => ready && x.end > ready + 150)
  const early = calls.filter(x => (!done || x.end < done) && /settled/i.test(x.text)).length
  const r = {
    leg, id: c.id,
    done: done ? done - start : undefined,
    ready: ready ? ready - start : undefined,
    lag: seen && ready ? seen.end - ready : undefined,
    calls: calls.length, early,
    reloaded: lab.state.chatReloaded > start || undefined,
    steps: calls.map(x => `wait ${Math.round((x.end - start) / 100) / 10}s "${(x.error ? `ERR ${x.error}` : x.text.split('\n')[0]).slice(0, 90)}"`),
  }
  rows.push(r)
  console.log(`${leg.padEnd(8)} ${c.id.padEnd(10)} done ${String(r.done ?? '-').padStart(5)}  ready ${String(r.ready ?? '-').padStart(5)}  lag ${String(r.lag ?? '-').padStart(5)}ms  calls ${r.calls}  early ${r.early}${r.reloaded ? '  (page reloaded)' : ''}`)
  for (const s of r.steps) console.log(`                    ${s}`)
}

try {
  lab.cfg = STREAM
  await lab.open({ page: 'chat.html', width: 1100 })
  await sleep(800)
  await h.calibrate(lab, 'main', 'CU Lab 助手')
  await lab.openWindow({ x: 1240, y: 60, width: 420, height: 360, page: 'user.html', win: 'user', title: 'CU Lab 用户窗口' })
  await sleep(500)
  await h.calibrate(lab, 'user', 'CU Lab 用户窗口')
  await h.overlay.begin(undefined, 'CU Lab interrupted-wait bench')
  await h.act({ action: 'screenshot', force: true })

  for (let round = 0; round < rounds; round++) {
    if (LEGS.includes('computer')) for (const c of CASES) {
      if (only && !only.includes(c.id)) continue
      if (!c.u && !['none', 'pause'].includes(c.id)) continue
      lab.cfg = { ...STREAM, ...c.cfg }
      delete lab.state.chatDone
      // Bring the lab back in front and type the question the way the model would.
      await h.act({ action: 'type', coordinate: await h.model(h.physical(lab, 'main', 'chat-input')), text: '怎样提高效率？' })
      const click = await h.act({ action: 'left_click', coordinate: await h.model(h.physical(lab, 'main', 'chat-send')) })
      const start = click.t0
      let userEnd
      const acting = c.u ? (async () => {
        await sleep(Math.max(0, start + c.at - Date.now()))
        await c.u(computerUser)
        userEnd = Date.now()
      })() : Promise.resolve()
      const calls = await waitLoop(() => h.act({ action: 'wait', duration: WAIT }), () => (c.u && !userEnd ? undefined : lab.state.chatDone && Math.max(lab.state.chatDone, userEnd ?? 0)))
      await acting
      // The next model step would see what the user did: drain it so it does not spill into the next case.
      h.overlay.drainUserActions?.()
      await sleep(200)
      row('computer', c, start, calls, userEnd)
      // Reloads re-report rects: let the page settle before the next case.
      await sleep(800)
    }

    if (LEGS.includes('browser')) {
      const opened = await h.browse({ action: 'open', url: `${lab.url}chat.html?win=agent` })
      if (opened.error) { console.log('browser leg skipped:', opened.error); break }
      const tab = /tab (t\d+)/i.exec(opened.text)?.[1]
      await lab.waitFor(() => lab.windows.agent?.rects, 10000)
      const pt = id => { const r = lab.windows.agent.rects[id]; return [Math.round(r[0] + r[2] / 2), Math.round(r[1] + r[3] / 2)] }
      // The "user" acts on the tab through the lanes directly, like hands on a page the agent is watching.
      const tabOf = () => h.lanes.get('bench-live', tab)
      const browserUser = {
        async click(id) { const [x, y] = pt(id); await h.lanes.click(tabOf(), { x, y }) },
        async type(text) { await h.lanes.type(tabOf(), text) },
        async scroll(direction) { await h.lanes.scroll(tabOf(), direction, 5) },
        async reload() { await h.lanes.navigate(tabOf(), 'reload') },
      }
      for (const c of CASES) {
        if (only && !only.includes(c.id)) continue
        if (c.computerOnly || (!c.b && !['none', 'pause'].includes(c.id))) continue
        lab.cfg = { ...STREAM, ...c.cfg }
        delete lab.state.chatDone
        await h.lanes.click(tabOf(), { x: pt('chat-input')[0], y: pt('chat-input')[1] })
        await h.lanes.type(tabOf(), '怎样提高效率？')
        const [sx, sy] = pt('chat-send')
        const start = Date.now()
        await h.lanes.click(tabOf(), { x: sx, y: sy })
        let userEnd
        const acting = c.b ? (async () => {
          await sleep(Math.max(0, start + c.at - Date.now()))
          await c.b(browserUser)
          userEnd = Date.now()
        })() : Promise.resolve()
        const calls = await waitLoop(() => h.browse({ action: 'wait', tab, duration: WAIT }), () => (c.b && !userEnd ? undefined : lab.state.chatDone && Math.max(lab.state.chatDone, userEnd ?? 0)))
        await acting
        await sleep(200)
        row('browser', c, start, calls, userEnd)
        await sleep(800)
      }
      // The user closes the tab mid-answer (from outside the agent: as the browser would report it).
      if (!only || only.includes('close')) {
        lab.cfg = STREAM
        await h.lanes.click(tabOf(), { x: pt('chat-input')[0], y: pt('chat-input')[1] })
        await h.lanes.type(tabOf(), '怎样提高效率？')
        const start = Date.now()
        await h.lanes.click(tabOf(), { x: pt('chat-send')[0], y: pt('chat-send')[1] })
        let closedAt
        const acting = (async () => {
          await sleep(2000)
          const conn = await h.lanes['connection']('agent')
          await conn.send('Target.closeTarget', { targetId: tabOf().targetId })
          closedAt = Date.now()
        })()
        const w = await h.browse({ action: 'wait', tab, duration: WAIT })
        await acting
        const next = await h.browse({ action: 'read', tab })
        const again = await h.browse({ action: 'open', url: `${lab.url}chat.html?win=agent` })
        closes.push({
          leg: 'browser', id: 'close-tab',
          react: closedAt ? w.end - closedAt : undefined,
          told: /is gone|closed/i.test(w.error ?? w.text),
          next: (next.error ?? next.text).split('\n')[0].slice(0, 110),
          reopen: again.error ? `ERR ${again.error}` : 'ok',
          wait: (w.error ? `ERR ${w.error}` : w.text.split('\n')[0]).slice(0, 110),
        })
        console.log('browser  close-tab', closes.at(-1))
        const reopened = /tab (t\d+)/i.exec(again.text)?.[1]
        if (reopened) await h.browse({ action: 'close', tab: reopened })
      } else await h.browse({ action: 'close', tab })
    }

    // The user switches to another window mid-answer and stays there (replying to a message).
    if (LEGS.includes('computer') && (!only || only.includes('focus'))) {
      lab.cfg = STREAM
      await h.act({ action: 'type', coordinate: await h.model(h.physical(lab, 'main', 'chat-input')), text: '怎样提高效率？' })
      const inputAt = await h.model(h.physical(lab, 'main', 'chat-input'))
      await h.act({ action: 'left_click', coordinate: await h.model(h.physical(lab, 'main', 'chat-send')) })
      let stoleAt
      const acting = (async () => {
        await sleep(2000)
        const p = h.physical(lab, 'user', 'user-text')
        await user.click(p.x, p.y)
        await user.type('稍等，我先回个消息', 6)
        stoleAt = Date.now()
      })()
      const w = await h.act({ action: 'wait', duration: WAIT })
      await acting
      // What the model's next step would meet: a click on the chat box, now behind the user's window.
      const next = await h.act({ action: 'left_click', coordinate: inputAt })
      await sleep(300)
      closes.push({
        leg: 'computer', id: 'focus-steal',
        react: stoleAt && lab.state.chatDone ? w.end - Math.max(stoleAt, lab.state.chatDone) : undefined,
        told: /switched to another window/i.test(w.error ?? w.text),
        next: (next.error ?? next.text).split('\n')[0].slice(0, 110),
        clickedBlind: !/NOT performed|Not done/i.test(next.error ?? next.text),
        wait: (w.error ? `ERR ${w.error}` : w.text.split('\n')[0]).slice(0, 110),
      })
      console.log('computer focus-steal', closes.at(-1))
      // The user is done: back to the lab, and the agent's next step goes through.
      await computerUser.click('noop')
      h.overlay.drainUserActions?.()
      await sleep(500)
      await h.act({ action: 'screenshot', force: true })
    }

    // Last, as it ends the lab window: the user closes the app being worked in.
    if (LEGS.includes('computer') && (!only || only.includes('close'))) {
      lab.cfg = STREAM
      await h.act({ action: 'type', coordinate: await h.model(h.physical(lab, 'main', 'chat-input')), text: '怎样提高效率？' })
      const sendAt = await h.model(h.physical(lab, 'main', 'chat-send'))
      const inputAt = await h.model(h.physical(lab, 'main', 'chat-input'))
      await h.act({ action: 'left_click', coordinate: sendAt })
      let closedAt
      const acting = (async () => {
        await sleep(2000)
        await computerUser.click('noop')
        await user.press(0x73, [0x12]) // Alt+F4
        closedAt = Date.now()
      })()
      const w = await h.act({ action: 'wait', duration: WAIT })
      await acting
      // What the model's next step would meet: a click where the chat box used to be.
      const next = await h.act({ action: 'left_click', coordinate: inputAt })
      closes.push({
        leg: 'computer', id: 'close-window',
        react: closedAt ? w.end - closedAt : undefined,
        told: /was closed/i.test(w.error ?? w.text),
        next: (next.error ?? next.text).split('\n')[0].slice(0, 110),
        clickedBlind: !/NOT performed|Not done/i.test(next.error ?? next.text),
        wait: (w.error ? `ERR ${w.error}` : w.text.split('\n')[0]).slice(0, 110),
      })
      console.log('computer close-window', closes.at(-1))
    }
  }
} finally {
  await h.close()
  await lab.close()
}

const summary = {}
for (const leg of LEGS) {
  const mine = rows.filter(r => r.leg === leg)
  if (!mine.length) continue
  const lags = mine.map(r => r.lag).filter(x => x !== undefined).sort((a, b) => a - b)
  summary[leg] = {
    cases: mine.length,
    lagMedian: lags[lags.length >> 1],
    lagMax: lags.at(-1),
    missed: mine.filter(r => r.lag === undefined).length,
    extraCalls: mine.reduce((a, r) => a + Math.max(0, r.calls - 1), 0),
    earlySettled: mine.reduce((a, r) => a + r.early, 0),
  }
}
if (closes.length) summary.closed = closes
console.log('\nsummary', JSON.stringify(summary, null, 2))
mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
writeFileSync(new URL(`./results/interrupt-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ wait: WAIT, stream: STREAM, summary, rows, closes }, null, 2))
process.exit()
