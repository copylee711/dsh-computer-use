// Live check of the pointer glide (moves the real cursor; never clicks).
//   pnpm run build && node scripts/cursor-smoke.mjs
// Samples the cursor position at ~1 kHz while the helper glides between points
// and reports per-move duration, distinct positions and the largest gap between
// position changes (frame pacing: ~8 ms at 120 Hz, ~16 ms at 60 Hz).
import { HelperClient, ensureHelperExe } from '../lib/types/helper-client.js'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const koffi = require('koffi')
const user32 = koffi.load('user32.dll')
const POINT = koffi.struct('POINT_S', { x: 'int32', y: 'int32' })
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT_S *p)')

await ensureHelperExe()
const helper = new HelperClient(console.warn)
const d = (await helper.call('displays')).find(x => x.primary)
await helper.call('overlay_show', { label: 'DeepSeek Harness', status: '光标测试' })
const pts = [[0.2, 0.3], [0.8, 0.7], [0.5, 0.5], [0.55, 0.52], [0.1, 0.9], [0.9, 0.1]].map(([fx, fy]) => [Math.round(d.x + d.width * fx), Math.round(d.y + d.height * fy)])
for (const [x, y] of pts) {
  const samples = []
  let done = false
  const t0 = performance.now()
  const sampler = (async () => { while (!done) { const p = {}; GetCursorPos(p); samples.push([performance.now() - t0, p.x, p.y]); await new Promise(r => setImmediate(r)) } })()
  await helper.call('move', { x, y })
  const total = performance.now() - t0
  done = true; await sampler
  const changes = []
  for (let i = 1; i < samples.length; i++) if (samples[i][1] !== samples[i - 1][1] || samples[i][2] !== samples[i - 1][2]) changes.push(samples[i][0])
  const gaps = changes.slice(1).map((t, i) => t - changes[i])
  const sorted = [...gaps].sort((a, b) => a - b)
  console.log(`to (${x},${y}): ${total.toFixed(0)} ms, ${changes.length} positions, gap median ${(sorted[sorted.length >> 1] ?? 0).toFixed(1)} ms, max ${(sorted.at(-1) ?? 0).toFixed(1)} ms`)
  await new Promise(r => setTimeout(r, 250))
}
await helper.call('overlay_hide', {}).catch(() => {})
helper.dispose?.()
process.exit(0)
