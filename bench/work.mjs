// Work bench: everyday chores that cost time beyond a single click, on the
// "CU Lab 工作台" page, driven through the real plugin stack (no model).
//
//   pnpm run build && node bench/work.mjs [--only type,scroll,toast] [--rounds N]
//
//   type    long multi-line Chinese/English text into fields: exact? how fast?
//   scroll  find "第 48 条通知" in a long list by scrolling the way a model
//           would (scroll 5 at a time, look, repeat): how many calls, how long?
//   toast   a "已复制 · 撤销" toast that hides itself after a few seconds: how
//           much of its lifetime is left once the click that showed it returns?
//
// Takes over the mouse and keyboard inside its own lab window only.
import { mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeHarness } from './harness.mjs'
import { startLab } from './lab-server.mjs'

const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
if (opt('--trace')) process.env.DSH_CU_TRACE = opt('--trace')
const only = opt('--only')?.split(',')
const rounds = Number(opt('--rounds', '1'))

const FORM = {
  name: '欧阳 Lab',
  phone: '138-0013-8000',
  addr: '北京市海淀区中关村大街 27 号\n创新大厦 B 座 1203 室\n（工作日 9:00-18:00 收货）',
  note: 'Please call before delivery. 到了先打电话，别放快递柜；如果没人接，就放前台，谢谢！Order #CU-2048 / 2 件。',
}

const h = await makeHarness({ overlay: true })
const lab = await startLab()
const rows = []
const log = (row) => { rows.push(row); console.log(`${row.id.padEnd(16)} ${row.ok ? 'ok  ' : 'FAIL'} ${row.summary}`) }
console.log('CU Lab work bench. Taking over the mouse inside the lab window; keep your hands off it.')

const at = async id => h.model(h.physical(lab, 'main', id))
const visibleIn = (id, box) => {
  const r = lab.windows.main.rects?.[id], b = lab.windows.main.rects?.[box]
  return r && b && r[1] >= b[1] && r[1] + r[3] <= b[1] + b[3]
}

try {
  await lab.open({ page: 'work.html' })
  await sleep(800)
  await h.calibrate(lab, 'main', 'CU Lab 工作台')
  await h.overlay.begin(undefined, 'CU Lab work bench')
  await h.act({ action: 'screenshot', force: true })
  for (let r = 0; r < rounds; r++) {
    if (!only || only.includes('type')) {
      delete lab.state.form
      const times = []
      for (const [field, id] of [['name', 'f-name'], ['phone', 'f-phone'], ['addr', 'f-addr'], ['note', 'f-note']]) {
        const res = await h.act({ action: 'type', coordinate: await at(id), text: FORM[field] })
        times.push({ field, chars: [...FORM[field]].length, ms: res.ms, error: res.error, text: res.text.split('\n')[0].slice(0, 80) })
      }
      await h.act({ action: 'left_click', coordinate: await at('f-save') })
      const got = await lab.waitFor(() => lab.state.form, 2000)
      const wrong = got ? Object.keys(FORM).filter(k => got[k] !== FORM[k]) : Object.keys(FORM)
      const chars = times.reduce((a, t) => a + t.chars, 0), ms = times.reduce((a, t) => a + t.ms, 0)
      log({ id: 'type-long', ok: wrong.length === 0, chars, ms, cps: Math.round(chars / (ms / 1000)), wrong, got: wrong.length ? got : undefined, times,
        summary: `${chars} chars in ${ms}ms (${Math.round(chars / (ms / 1000))}/s, per field ${times.map(t => t.ms).join('/')}ms)${wrong.length ? ` wrong: ${wrong.join(',')} ${JSON.stringify(got)}` : ''}` })
    }
    if (!only || only.includes('scroll')) {
      for (const amount of [5, 10]) {
        // Back to the top first.
        await h.act({ action: 'scroll', coordinate: await at('notices'), scroll_direction: 'up', scroll_amount: 30 })
        await sleep(300)
        const t0 = Date.now()
        let calls = 0, scrollMs = 0
        while (!visibleIn('ack-48', 'notices') && calls < 20) {
          const res = await h.act({ action: 'scroll', coordinate: await at('notices'), scroll_direction: 'down', scroll_amount: amount })
          calls++; scrollMs += res.ms
          await sleep(200) // rect report
        }
        delete lab.state.ack
        const found = visibleIn('ack-48', 'notices')
        if (found) await h.act({ action: 'left_click', coordinate: await at('ack-48') })
        const ok = found && await lab.waitFor(() => lab.state.ack === 48, 2000) === true
        log({ id: `scroll-find-${amount}`, ok, calls, ms: Date.now() - t0, perScroll: Math.round(scrollMs / Math.max(1, calls)),
          summary: `${calls} scroll calls (${Math.round(scrollMs / Math.max(1, calls))}ms each), ${Date.now() - t0}ms to click #48 — each call is also a model round trip` })
      }
    }
    if (!only || only.includes('toast')) {
      for (const toastMs of [3000, 2000]) {
        lab.cfg = { toastMs }
        delete lab.state.undo; delete lab.state.toastShown; delete lab.state.toastHidden
        const click = await h.act({ action: 'left_click', coordinate: await at('toast-copy') })
        const shown = await lab.waitFor(() => lab.state.toastShown, 2000)
        await lab.waitFor(() => lab.windows.main.rects?.['toast-undo'], 1000)
        const left = shown ? shown + toastMs - click.end : undefined
        const undo = lab.windows.main.rects?.['toast-undo'] ? await h.act({ action: 'left_click', coordinate: await at('toast-undo') }) : undefined
        const ok = Boolean(await lab.waitFor(() => lab.state.undo, 1500))
        log({ id: `toast-${toastMs}`, ok, click: click.ms, leftAfterClick: left, undoMs: undo?.ms,
          summary: `click ${click.ms}ms; toast left ${left}ms when it returned; undo click ${undo ? `${undo.ms}ms` : 'not tried'}${/toast|撤销|已复制/.test(click.text) ? '' : ''} → ${ok ? 'undone' : 'missed'}` })
        await sleep(toastMs + 300)
      }
    }
  }
} finally {
  await h.close()
  await lab.close()
}
mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
writeFileSync(new URL(`./results/work-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ rows }, null, 2))
process.exit()
