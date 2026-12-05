// Instrumentation shared by the lab pages: reports every pointer/key event,
// the screen origin of the page and the rectangles of all [data-t] targets
// to the bench server, so a run can check where each click really landed.
(() => {
  const win = window.name || new URLSearchParams(location.search).get('win') || 'main'
  const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify({ win, ts: Date.now(), ...body }), keepalive: true }).catch(() => {})
  const idOf = el => el && el.closest ? el.closest('[data-t]')?.dataset.t ?? null : null
  for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu']) {
    addEventListener(type, e => post('/ev', { kind: type, t: idOf(e.target), x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY, button: e.button, trusted: e.isTrusted, detail: e.detail }), true)
  }
  addEventListener('keydown', e => post('/ev', { kind: 'key', key: e.key, t: idOf(document.activeElement), trusted: e.isTrusted }), true)
  addEventListener('wheel', e => post('/ev', { kind: 'wheel', t: idOf(e.target), x: e.clientX, y: e.clientY, dy: e.deltaY }), { capture: true, passive: true })
  // On change, and again now and then, so a bench calibrating later still gets a fresh report.
  let lastOrigin = '', lastOriginAt = 0
  addEventListener('mousemove', e => {
    const o = `${e.screenX - e.clientX},${e.screenY - e.clientY}`
    if (o === lastOrigin && Date.now() - lastOriginAt < 300) return
    lastOrigin = o; lastOriginAt = Date.now()
    post('/origin', { ox: e.screenX - e.clientX, oy: e.screenY - e.clientY, dpr: devicePixelRatio })
  }, true)
  let lastRects = ''
  const rects = () => {
    const out = {}
    for (const el of document.querySelectorAll('[data-t]')) {
      const r = el.getBoundingClientRect()
      if (r.width < 1 || r.height < 1) continue
      const style = getComputedStyle(el)
      if (style.visibility === 'hidden' || style.display === 'none') continue
      out[el.dataset.t] = [r.left, r.top, r.width, r.height]
    }
    const body = JSON.stringify({ dpr: devicePixelRatio, inner: [innerWidth, innerHeight], screen: [screenX, screenY, outerWidth, outerHeight], rects: out })
    if (body !== lastRects) { lastRects = body; post('/rects', JSON.parse(body)) }
  }
  addEventListener('load', rects)
  setInterval(rects, 150)
  window.LAB = { state: (key, value) => post('/state', { key, value }) }
  post('/hello', { url: location.pathname })
})()
