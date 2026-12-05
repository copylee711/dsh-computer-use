/**
 * What runs inside a page, in an isolated world of the plugin's own (the
 * page's scripts cannot see it): numbering the controls the agent can use,
 * finding one again by its number, and reading the text. Plus the key table
 * for Input.dispatchKeyEvent.
 */

export interface PageItem {
  id: number
  role: string
  name: string
  x: number
  y: number
  w: number
  h: number
  value?: string
  checked?: boolean
  disabled?: boolean
  password?: boolean
  offscreen?: boolean
}

export interface PageSnapshot {
  title: string
  url: string
  vw: number
  vh: number
  scrollY: number
  scrollH: number
  items: PageItem[]
  truncated: boolean
}

/** The isolated world keeps number -> element (weakly) and element -> number across calls until the page navigates. */
const SETUP = `
var S = globalThis.__dsh || (globalThis.__dsh = { next: 1, ids: new WeakMap(), els: new Map() });
function idOf(el) { var id = S.ids.get(el); if (!id) { id = S.next++; S.ids.set(el, id); S.els.set(id, new WeakRef(el)); } return id; }
function byId(id) { var ref = S.els.get(id); var el = ref && ref.deref(); return el && el.isConnected ? el : null; }
function clean(s) { return String(s || '').replace(/\\s+/g, ' ').trim(); }
function nameOf(el) {
  var label = el.getAttribute('aria-label');
  if (label) return clean(label).slice(0, 80);
  var by = el.getAttribute('aria-labelledby');
  if (by) { var t = by.split(/\\s+/).map(function (i) { var n = document.getElementById(i); return n ? n.innerText : ''; }).join(' '); if (clean(t)) return clean(t).slice(0, 80); }
  if (el.labels && el.labels.length) { var l = clean(el.labels[0].innerText); if (l) return l.slice(0, 80); }
  var tag = el.tagName;
  if (tag === 'INPUT' && (el.type === 'submit' || el.type === 'button' || el.type === 'reset') && el.value) return clean(el.value).slice(0, 80);
  var text = clean(el.innerText || el.textContent);
  if (text && tag !== 'SELECT' && tag !== 'TEXTAREA') return text.slice(0, 80);
  return clean(el.placeholder || el.title || el.alt || (el.querySelector && el.querySelector('img[alt]') ? el.querySelector('img[alt]').alt : '') || el.name || '').slice(0, 80);
}
function roleOf(el) {
  var r = el.getAttribute('role'); if (r) return r;
  var tag = el.tagName;
  if (tag === 'A') return 'link';
  if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
  if (tag === 'SELECT') return 'combobox';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'INPUT') {
    var t = (el.type || 'text').toLowerCase();
    if (t === 'checkbox' || t === 'radio') return t;
    if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
    if (t === 'range') return 'slider';
    return t === 'search' ? 'searchbox' : 'textbox';
  }
  if (el.isContentEditable) return 'textbox';
  return 'clickable';
}
`

const CONTROLS = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=treeitem],[contenteditable=""],[contenteditable=true],[onclick]'

/** Number the visible controls (all of the page with `all`). */
export function snapshotScript(all: boolean, max: number): string {
  return `(() => {${SETUP}
  var vw = innerWidth, vh = innerHeight, out = [], truncated = false, seen = new Set();
  var list = document.querySelectorAll(${JSON.stringify(CONTROLS)});
  for (var i = 0; i < list.length; i++) {
    var el = list[i];
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    var st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
    var inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    if (!inView && !${all}) continue;
    if (out.length >= ${max}) { truncated = true; break; }
    seen.add(el);
    var item = { id: idOf(el), role: roleOf(el), name: nameOf(el), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    if (!inView) item.offscreen = true;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (el.type === 'password') { item.password = true; item.value = el.value ? '[password]' : ''; }
      else if (el.type === 'checkbox' || el.type === 'radio') item.checked = !!el.checked;
      else if (tag === 'SELECT') item.value = clean(el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '').slice(0, 80);
      else item.value = String(el.value || '').slice(0, 120);
    } else if (el.getAttribute('aria-checked')) item.checked = el.getAttribute('aria-checked') === 'true';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    out.push(item);
  }
  if (!truncated) {
    var extra = document.querySelectorAll('li,span,div,th,td,label,p');
    for (var j = 0; j < extra.length; j++) {
      var cand = extra[j];
      if (seen.has(cand)) continue;
      var cr = cand.getBoundingClientRect();
      if (cr.width < 12 || cr.height < 12 || cr.width > 400 || cr.height > 80) continue;
      var cinView = cr.bottom > 0 && cr.right > 0 && cr.top < vh && cr.left < vw;
      if (!cinView && !${all}) continue;
      var cst = getComputedStyle(cand);
      if (cst.cursor !== 'pointer' || cst.visibility === 'hidden' || cst.display === 'none' || Number(cst.opacity) === 0) continue;
      if (cand.closest(${JSON.stringify(CONTROLS)}) || cand.querySelector(${JSON.stringify(CONTROLS)})) continue;
      var parent = cand.parentElement;
      if (parent && getComputedStyle(parent).cursor === 'pointer' && clean(parent.innerText || parent.textContent) === clean(cand.innerText || cand.textContent)) continue;
      var cname = nameOf(cand);
      if (!cname || cname.length > 40) continue;
      if (out.length >= ${max}) { truncated = true; break; }
      seen.add(cand);
      var citem = { id: idOf(cand), role: 'clickable', name: cname, x: Math.round(cr.x), y: Math.round(cr.y), w: Math.round(cr.width), h: Math.round(cr.height) };
      if (!cinView) citem.offscreen = true;
      out.push(citem);
    }
  }
  return { title: document.title, url: location.href, vw: vw, vh: vh, scrollY: Math.round(scrollY), scrollH: Math.round(document.documentElement.scrollHeight), items: out, truncated: truncated };
})()`
}

/** Scroll control `id` into view and report where to click it, and whether something else covers that spot. */
export function aimScript(id: number): string {
  return `(() => {${SETUP}
  var el = byId(${id});
  if (!el) return { missing: true };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  var r = el.getBoundingClientRect();
  var x = r.x + r.width / 2, y = r.y + r.height / 2;
  var hit = document.elementFromPoint(x, y);
  var covered = !!hit && hit !== el && !el.contains(hit) && !hit.contains(el);
  return { x: x, y: y, covered: covered, cover: covered ? (roleOf(hit) + ' "' + nameOf(hit) + '"') : '', role: roleOf(el), name: nameOf(el),
    password: el.type === 'password', disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', tag: el.tagName,
    editable: el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|email|url|tel|password|number|date|datetime-local|month|week|time)?$/i.test(el.type || '')) || /^(textbox|searchbox|combobox)$/.test(el.getAttribute('role') || '') && el.tagName !== 'SELECT' };
})()`
}

/** Scroll the page (or the scrollable box around control `id`) by dx, dy CSS pixels; returns where it ended up. */
export function scrollScript(id: number | undefined, dx: number, dy: number): string {
  return `(() => {${SETUP}
  var el = ${id === undefined ? 'null' : `byId(${id})`};
  var box = null;
  for (var n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    var st = getComputedStyle(n);
    if ((${dy} !== 0 && /(auto|scroll)/.test(st.overflowY) && n.scrollHeight > n.clientHeight) || (${dx} !== 0 && /(auto|scroll)/.test(st.overflowX) && n.scrollWidth > n.clientWidth)) { box = n; break; }
  }
  var target = box || document.scrollingElement || document.documentElement;
  var before = target.scrollTop, beforeX = target.scrollLeft;
  target.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' });
  return { box: !!box, moved: target.scrollTop !== before || target.scrollLeft !== beforeX, top: Math.round(target.scrollTop), max: Math.round(target.scrollHeight - target.clientHeight) };
})()`
}

/** Give control `id` the keyboard focus; with `select`, select its text so typing replaces it. */
export function focusScript(id: number, select: boolean): string {
  return `(() => {${SETUP}
  var el = byId(${id});
  if (!el) return { missing: true };
  el.focus();
  if (${select}) {
    if (typeof el.select === 'function') el.select();
    else if (el.isContentEditable) { var range = document.createRange(); range.selectNodeContents(el); var sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
  }
  var a = document.activeElement;
  return { focused: a === el || el.contains(a), password: el.type === 'password' };
})()`
}

/** Choose an option of a <select> by its text or value. */
export function selectScript(id: number, option: string): string {
  return `(() => {${SETUP}
  var el = byId(${id});
  if (!el || el.tagName !== 'SELECT') return { missing: !el, notSelect: !!el };
  var want = ${JSON.stringify(option)}.trim().toLowerCase();
  var opts = Array.prototype.slice.call(el.options);
  var o = opts.find(function (x) { return clean(x.text).toLowerCase() === want || String(x.value).toLowerCase() === want; })
    || opts.find(function (x) { return clean(x.text).toLowerCase().indexOf(want) >= 0; });
  if (!o) return { options: opts.map(function (x) { return clean(x.text); }).slice(0, 30) };
  el.value = o.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { chosen: clean(o.text) };
})()`
}

/** The page's visible text. */
export function textScript(): string {
  return `(() => ({ title: document.title, url: location.href, text: String(document.body ? document.body.innerText : '') }))()`
}

/**
 * The page text plus what moved since the wait started watching: DOM changes
 * (a counter, so a reply that rewrites the same text still counts) and when
 * someone last typed, clicked or scrolled in the page. Only a wait runs this,
 * and the agent sends no input while it waits, so that input is the user's.
 * The watcher lives in the isolated world and is set up again after a reload.
 */
export function waitProbeScript(): string {
  return `(() => {
    var w = window.__dshWait;
    if (!w) {
      w = window.__dshWait = { muts: 0, input: 0 };
      try { new MutationObserver(function (r) { w.muts += r.length; }).observe(document, { subtree: true, childList: true, characterData: true }); } catch (e) {}
      ['keydown', 'pointerdown', 'wheel', 'input', 'compositionupdate'].forEach(function (t) { addEventListener(t, function () { w.input = Date.now(); }, true); });
    }
    return { title: document.title, url: location.href, text: String(document.body ? document.body.innerText : ''), muts: w.muts, input: w.input, now: Date.now() };
  })()`
}

/** Whether the field that has the keyboard is a password field. */
export function activeIsPasswordScript(): string {
  return `(() => { var a = document.activeElement; return !!a && a.tagName === 'INPUT' && a.type === 'password'; })()`
}

interface KeyDef { key: string; code: string; vk: number; text?: string }

const NAMED: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }, return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 }, escape: { key: 'Escape', code: 'Escape', vk: 27 }, esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 }, delete: { key: 'Delete', code: 'Delete', vk: 46 }, del: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }, down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }, arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 }, end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 }, pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  page_up: { key: 'PageUp', code: 'PageUp', vk: 33 }, page_down: { key: 'PageDown', code: 'PageDown', vk: 34 },
}
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, vk: 111 + i }

const MODIFIERS: Record<string, number> = { alt: 1, ctrl: 2, control: 2, cmd: 4, meta: 4, win: 4, super: 4, shift: 8 }

export interface KeyStroke { def: KeyDef; modifiers: number }

/** "ctrl+a", "Enter", "shift+Tab" ... into key strokes; space separates a sequence ("Tab Tab Enter"). */
export function parsePageKeys(text: string): KeyStroke[] {
  const strokes: KeyStroke[] = []
  for (const combo of text.trim().split(/\s+/).filter(Boolean)) {
    const parts = combo.split('+').map(part => part.trim()).filter(Boolean)
    let modifiers = 0
    let def: KeyDef | undefined
    for (const [index, raw] of parts.entries()) {
      const lower = raw.toLowerCase()
      if (index < parts.length - 1 && MODIFIERS[lower] !== undefined) { modifiers |= MODIFIERS[lower]!; continue }
      if (NAMED[lower]) def = NAMED[lower]
      else if ([...raw].length === 1) {
        const ch = raw
        const upper = ch.toUpperCase()
        const letter = /[a-z]/i.test(ch)
        const digit = /[0-9]/.test(ch)
        def = { key: ch, code: letter ? `Key${upper}` : digit ? `Digit${ch}` : '', vk: letter || digit ? upper.charCodeAt(0) : 0, text: ch }
      } else throw new Error(`Unknown key "${raw}".`)
    }
    if (!def) throw new Error(`No key in "${combo}".`)
    strokes.push({ def, modifiers })
  }
  if (strokes.length === 0) throw new Error('key needs text, e.g. "Enter" or "ctrl+a".')
  return strokes
}
