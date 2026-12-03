// Things drawn on top of a design page, inside its shadow root:
//   - added elements (text, shapes, photos) that can be moved, resized and rotated
//   - pencil notes (ink strokes) and sticky notes: never printed
//   - design parts someone removed (hidden, can be restored)
//
// All positions are in page pixels (794 × 1123), whatever the zoom.

import { pageKey } from './page.js';

export const PAGE_W = 794;
export const PAGE_H = 1123;
export const FONTS = {
  serif: "Fraunces, Georgia, serif",
  sans: "'Source Sans 3', Inter, system-ui, sans-serif",
  hand: "Caveat, 'Bradley Hand', 'Segoe Print', cursive",
};

const LAYER_CSS = `
.yb-layer, .yb-ink, .yb-notes, .yb-guides { position:absolute; left:0; top:0; width:${PAGE_W}px; height:${PAGE_H}px; }
.yb-layer { z-index:50; pointer-events:none; }
.yb-el { position:absolute; box-sizing:border-box; pointer-events:auto; touch-action:none; -webkit-user-select:none; user-select:none; -webkit-touch-callout:none; }
:host(:not(.editing)) .yb-el { pointer-events:none; }
:host(.editing) .yb-el { cursor:move; }
:host(.editing) .yb-el:hover { outline:calc(1.5px / var(--zoom, 1)) solid rgba(60,111,194,.45); }
:host(.editing) .yb-el.sel { outline:calc(1.5px / var(--zoom, 1)) solid #3C6FC2; }
.yb-el.t-line::before { content:''; position:absolute; left:0; right:0; top:-10px; bottom:-10px; }
.yb-t { width:100%; min-height:100%; white-space:pre-wrap; overflow-wrap:break-word; outline:none; line-height:1.25; }
.yb-t[contenteditable="true"] { -webkit-user-select:text; user-select:text; cursor:text; }
.yb-el img { width:100%; height:100%; object-fit:cover; display:block; pointer-events:none; }
.yb-h { position:absolute; width:calc(16px / var(--zoom, 1)); height:calc(16px / var(--zoom, 1)); transform:translate(-50%, -50%); background:#fff; border:calc(1.5px / var(--zoom, 1)) solid #3C6FC2; border-radius:50%; box-sizing:border-box; touch-action:none; z-index:2; }
.yb-h::after { content:''; position:absolute; inset:-10px; }
.yb-h[data-h="nw"] { left:0; top:0; cursor:nwse-resize; }
.yb-h[data-h="ne"] { left:100%; top:0; cursor:nesw-resize; }
.yb-h[data-h="sw"] { left:0; top:100%; cursor:nesw-resize; }
.yb-h[data-h="se"] { left:100%; top:100%; cursor:nwse-resize; }
.yb-h[data-h="w"] { left:0; top:50%; cursor:ew-resize; }
.yb-h[data-h="e"] { left:100%; top:50%; cursor:ew-resize; }
.yb-h[data-h="rot"] { left:50%; top:calc(-26px / var(--zoom, 1)); cursor:grab; background:#3C6FC2; }
.yb-ink { z-index:60; pointer-events:none; overflow:visible; }
.yb-ink path { fill:none; stroke-linecap:round; stroke-linejoin:round; }
:host(.notes-mode) .yb-ink { pointer-events:auto; cursor:crosshair; -webkit-user-select:none; user-select:none; -webkit-touch-callout:none; }
:host(.notes-mode.finger) .yb-ink { touch-action:none; }
:host(.notes-mode.erasing) .yb-ink { cursor:cell; }
.yb-notes { z-index:70; pointer-events:none; }
.yb-sticky { position:absolute; width:200px; pointer-events:auto; transform-origin:0 0; transform:scale(calc(1 / var(--zoom, 1))); background:#FFF3B0; color:#3D3524; border-radius:10px; box-shadow:0 8px 22px rgba(60,45,10,.18), 0 1px 3px rgba(60,45,10,.12); font:14px/1.45 Inter, system-ui, -apple-system, sans-serif; transition:opacity .2s, box-shadow .2s; }
.yb-sticky.flash { box-shadow:0 0 0 4px rgba(60,111,194,.5), 0 8px 22px rgba(60,45,10,.18); }
.yb-sticky header { display:flex; align-items:center; gap:4px; padding:5px 4px 0 11px; font-size:11px; color:#8A7A45; cursor:grab; touch-action:none; -webkit-user-select:none; user-select:none; }
.yb-sticky header .who { flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.yb-sticky header button { width:24px; height:24px; border:none; background:none; border-radius:6px; color:#8A7A45; display:grid; place-items:center; cursor:pointer; padding:0; }
.yb-sticky header button:hover { background:rgba(120,100,30,.12); color:#3D3524; }
.yb-sticky header svg { width:15px; height:15px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
.yb-sticky .txt { padding:3px 11px 11px; min-height:44px; outline:none; white-space:pre-wrap; overflow-wrap:break-word; -webkit-user-select:text; user-select:text; cursor:text; }
.yb-sticky .txt:empty::before { content:'Write a note…'; color:#B2A26E; }
.yb-sticky.done { opacity:.6; background:#EEF3E2; }
.yb-sticky.done .txt { text-decoration:line-through; }
:host(.notes-hidden) .yb-ink, :host(.notes-hidden) .yb-notes { display:none; }
.yb-guides { z-index:55; pointer-events:none; }
.yb-guides i { position:absolute; border:0 dashed #D9467A; }
.yb-guides i.v { left:${PAGE_W / 2}px; top:0; bottom:0; border-left-width:calc(1px / var(--zoom, 1)); }
.yb-guides i.h { top:${PAGE_H / 2}px; left:0; right:0; border-top-width:calc(1px / var(--zoom, 1)); }
@media print {
  .yb-ink, .yb-notes, .yb-guides, .yb-h { display:none !important; }
  .yb-el { outline:none !important; }
}`;

const SVGNS = 'http://www.w3.org/2000/svg';
const ICON = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

const zoomNow = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--zoom')) || 1;
export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const r1 = (v) => Math.round(v * 10) / 10;

/**
 * Where the page is on screen. Browsers disagree on what getBoundingClientRect returns for an
 * element with CSS zoom (Chrome: what you see; Safari: unzoomed), so this normalises both.
 */
export function hostBox(host) {
  const r = host.getBoundingClientRect();
  const z = zoomNow();
  const f = r.width ? (PAGE_W * z) / r.width : 1;
  return { left: r.left * f, top: r.top * f, z };
}

const toPage = (box, e) => ({ x: (e.clientX - box.left) / box.z, y: (e.clientY - box.top) / box.z });

/** An element's box in page pixels. */
export function pageRectOf(host, el) {
  const er = el.getBoundingClientRect();
  const hr = host.getBoundingClientRect();
  const k = hr.width / PAGE_W || 1;
  return { x: (er.left - hr.left) / k, y: (er.top - hr.top) / k, w: er.width / k, h: er.height / k };
}

/** A page-pixel box on screen. */
export function screenRect(host, r) {
  const b = hostBox(host);
  return { left: b.left + r.x * b.z, top: b.top + r.y * b.z, width: r.w * b.z, height: r.h * b.z, bottom: b.top + (r.y + r.h) * b.z, right: b.left + (r.x + r.w) * b.z };
}

// ---------------------------------------------------------------- design element paths
export function elementPath(shadow, el) {
  const parts = [];
  let n = el;
  while (n && n.parentNode !== shadow) {
    const p = n.parentElement;
    if (!p) return null;
    parts.unshift([...p.children].indexOf(n));
    n = p;
  }
  if (!n) return null;
  parts.unshift([...shadow.children].indexOf(n));
  return parts.join('.');
}

export function elementAt(shadow, path) {
  let n = null;
  for (const [i, part] of String(path).split('.').entries()) {
    const list = i === 0 ? shadow.children : n.children;
    n = list[Number(part)];
    if (!n) return null;
  }
  return n;
}

// ---------------------------------------------------------------- ink helpers
const inkCache = new WeakMap();
function inkPoints(rec) {
  let pts = inkCache.get(rec);
  if (!pts) {
    pts = String(rec.p || '').split(' ').map((s) => s.split(',').map(Number)).filter((a) => a.length === 2 && a.every(Number.isFinite));
    inkCache.set(rec, pts);
  }
  return pts;
}

function pathD(pts) {
  if (!pts.length) return '';
  const f = (p) => `${r1(p[0])} ${r1(p[1])}`;
  if (pts.length === 1) return `M${f(pts[0])}l0.01 0`;
  let d = `M${f(pts[0])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mid = [(pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2];
    d += `Q${f(pts[i])} ${f(mid)}`;
  }
  return d + `L${f(pts[pts.length - 1])}`;
}

function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l = dx * dx + dy * dy;
  let t = l ? ((p.x - a[0]) * dx + (p.y - a[1]) * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a[0] + t * dx), p.y - (a[1] + t * dy));
}

function hitsStroke(rec, p, r) {
  const pts = inkPoints(rec);
  const lim = r + (rec.w || 3) / 2;
  if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) < lim;
  for (let i = 1; i < pts.length; i++) if (segDist(p, pts[i - 1], pts[i]) < lim) return true;
  return false;
}

function strokePath(id, rec) {
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('d', pathD(inkPoints(rec)));
  path.setAttribute('stroke', rec.c || '#1F1D1A');
  path.setAttribute('stroke-width', rec.w || 3);
  if (rec.o) path.setAttribute('stroke-opacity', rec.o);
  path.dataset.id = id;
  return path;
}

// ---------------------------------------------------------------- mount
/**
 * (Re)draw everything above the design on one page. data = { el, ink, note, hide } Maps.
 * ctx: mode(), selected(), select(sel), commit(changes, opts), setInteracting(num, on),
 *      addNote(num, point), onMove(), me, photoUrl(id)
 */
export function mountLayers(host, num, data, ctx) {
  const shadow = host.shadowRoot;
  if (!shadow) return;
  shadow._yb = { host, num, data, ctx };
  for (const c of [...shadow.children]) if (c.classList?.contains('yb-l')) c.remove();

  shadow.querySelectorAll('[data-yb-hidden]').forEach((e) => e.removeAttribute('data-yb-hidden'));
  for (const path of data.hide.keys()) elementAt(shadow, path)?.setAttribute('data-yb-hidden', '');

  const style = document.createElement('style');
  style.className = 'yb-l';
  style.textContent = LAYER_CSS;

  const layer = document.createElement('div');
  layer.className = 'yb-layer yb-l';
  for (const [id, rec] of [...data.el].sort((a, b) => (a[1].z || 0) - (b[1].z || 0))) layer.appendChild(renderEl(shadow, id, rec));

  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', 'yb-ink yb-l');
  svg.setAttribute('viewBox', `0 0 ${PAGE_W} ${PAGE_H}`);
  for (const [id, rec] of data.ink) svg.appendChild(strokePath(id, rec));
  wireInk(shadow, svg);

  const notes = document.createElement('div');
  notes.className = 'yb-notes yb-l';
  for (const [id, rec] of data.note) notes.appendChild(renderNote(shadow, id, rec));

  const guides = document.createElement('div');
  guides.className = 'yb-guides yb-l';

  shadow.append(style, layer, svg, notes, guides);
  wireDesignClicks(shadow);
  paintSelection(host, ctx.selected());
}

/** Show which element is selected, with handles. */
export function paintSelection(host, sel) {
  const shadow = host.shadowRoot;
  if (!shadow?._yb) return;
  shadow.querySelectorAll('.yb-el.sel').forEach((d) => d.classList.remove('sel'));
  shadow.querySelectorAll('.yb-h').forEach((h) => h.remove());
  shadow.querySelectorAll('[data-yb-sel]').forEach((e) => e.removeAttribute('data-yb-sel'));
  if (!sel || sel.page !== shadow._yb.num) return;
  if (sel.kind === 'el') {
    const d = elNode(shadow, sel.id);
    if (!d) return;
    d.classList.add('sel');
    const rec = shadow._yb.data.el.get(sel.id);
    const hs = rec?.type === 'line' ? ['w', 'e', 'rot'] : ['nw', 'ne', 'sw', 'se', 'rot'];
    for (const h of hs) {
      const n = document.createElement('div');
      n.className = 'yb-h';
      n.dataset.h = h;
      d.appendChild(n);
    }
  } else if (sel.kind === 'design') {
    elementAt(shadow, sel.path)?.setAttribute('data-yb-sel', '');
  }
}

const elNode = (shadow, id) => [...shadow.querySelectorAll('.yb-el')].find((d) => d.dataset.id === id) || null;

// ---------------------------------------------------------------- added elements
function geom(d, r) {
  d.style.left = r.x + 'px';
  d.style.top = r.y + 'px';
  d.style.width = r.w + 'px';
  d.style.height = r.h + 'px';
  d.style.transform = r.rot ? `rotate(${r.rot}deg)` : '';
  d.style.zIndex = String(r.z || 1);
}

function renderEl(shadow, id, rec) {
  const d = document.createElement('div');
  d.className = 'yb-el t-' + rec.type;
  d.dataset.id = id;
  geom(d, rec);
  if (rec.type === 'text') {
    const t = document.createElement('div');
    t.className = 'yb-t';
    t.textContent = rec.text || '';
    Object.assign(t.style, {
      fontFamily: FONTS[rec.font] || FONTS.sans,
      fontSize: (rec.size || 16) + 'px',
      color: rec.color || '#1F1D1A',
      fontWeight: rec.bold ? '700' : '400',
      fontStyle: rec.italic ? 'italic' : 'normal',
      textAlign: rec.align || 'left',
    });
    d.appendChild(t);
  } else if (rec.type === 'image') {
    const img = document.createElement('img');
    img.src = shadow._yb.ctx.photoUrl(rec.photo);
    img.draggable = false;
    img.alt = '';
    if (rec.radius) img.style.borderRadius = rec.radius + 'px';
    d.appendChild(img);
  } else {
    d.style.background = rec.fill || '#E8D9B5';
    d.style.borderRadius = rec.type === 'ellipse' ? '50%' : (rec.radius || 0) + 'px';
  }
  if (rec.opacity != null && rec.opacity < 1) d.style.opacity = rec.opacity;
  d.addEventListener('pointerdown', (e) => onElDown(e, shadow, id));
  d.addEventListener('dblclick', (e) => { if (rec.type === 'text') { e.stopPropagation(); editText(shadow.host, id); } });
  return d;
}

function onElDown(e, shadow, id) {
  const { ctx, num, data, host } = shadow._yb;
  if (ctx.mode().mode !== 'edit' || !host.classList.contains('editing') || e.button > 0) return;
  const d = e.currentTarget;
  if (d.querySelector('.yb-t[contenteditable="true"]') && !e.target.closest('.yb-h')) return; // typing: let the caret move
  const rec = data.el.get(id);
  if (!rec) return;
  e.preventDefault();
  e.stopPropagation();
  const sel = ctx.selected();
  const wasSel = sel?.kind === 'el' && sel.id === id && sel.page === num;
  if (!wasSel) ctx.select({ page: num, kind: 'el', id });
  const handle = e.target.closest?.('.yb-h')?.dataset.h || 'move';
  const box = hostBox(host);
  const p0 = toPage(box, e);
  const r0 = { ...rec };
  const guides = shadow.querySelector('.yb-guides');
  let cur = r0;
  let moved = false;
  try { d.setPointerCapture(e.pointerId); } catch { /* not supported */ }
  ctx.setInteracting(num, true);
  const move = (ev) => {
    const p = toPage(box, ev);
    const dx = p.x - p0.x, dy = p.y - p0.y;
    if (!moved && Math.hypot(dx, dy) * box.z < 4) return;
    moved = true;
    cur = reshape(r0, handle, dx, dy, p, ev.shiftKey, guides);
    geom(d, cur);
    ctx.onMove?.(cur);
  };
  const up = () => {
    d.removeEventListener('pointermove', move);
    d.removeEventListener('pointerup', up);
    d.removeEventListener('pointercancel', up);
    guides.innerHTML = '';
    ctx.setInteracting(num, false);
    if (moved) ctx.commit([[`el:${pageKey(num)}:${id}`, cur]]);
    else if (wasSel && rec.type === 'text') editText(host, id);
  };
  d.addEventListener('pointermove', move);
  d.addEventListener('pointerup', up);
  d.addEventListener('pointercancel', up);
}

function reshape(r0, h, dx, dy, p, shift, guides) {
  const r = { ...r0 };
  if (h === 'move') {
    r.x = r0.x + dx;
    r.y = r0.y + dy;
    let g = '';
    if (Math.abs(r.x + r.w / 2 - PAGE_W / 2) < 6) { r.x = PAGE_W / 2 - r.w / 2; g += '<i class="v"></i>'; }
    if (Math.abs(r.y + r.h / 2 - PAGE_H / 2) < 6) { r.y = PAGE_H / 2 - r.h / 2; g += '<i class="h"></i>'; }
    guides.innerHTML = g;
  } else if (h === 'rot') {
    const cx = r0.x + r0.w / 2, cy = r0.y + r0.h / 2;
    let a = (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI + 90;
    a = ((a % 360) + 360) % 360;
    if (a > 180) a -= 360;
    const near = Math.round(a / 45) * 45;
    if (Math.abs(a - near) < 5) a = near;
    r.rot = r1(a);
  } else {
    const sx = h.includes('e') ? 1 : h.includes('w') ? -1 : 0;
    const sy = h.includes('s') ? 1 : h.includes('n') ? -1 : 0;
    const t = ((r0.rot || 0) * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
    const lx = dx * c + dy * s, ly = -dx * s + dy * c;
    let w = sx ? Math.max(10, r0.w + sx * lx) : r0.w;
    let hh = sy ? Math.max(10, r0.h + sy * ly) : r0.h;
    const keep = r0.type === 'image' ? !shift : shift;
    if (sx && sy && keep) {
      const k = Math.max(w / r0.w, hh / r0.h);
      w = r0.w * k;
      hh = r0.h * k;
    }
    const dcx = (sx * (w - r0.w)) / 2, dcy = (sy * (hh - r0.h)) / 2;
    const cx = r0.x + r0.w / 2 + dcx * c - dcy * s;
    const cy = r0.y + r0.h / 2 + dcx * s + dcy * c;
    r.w = w;
    r.h = hh;
    r.x = cx - w / 2;
    r.y = cy - hh / 2;
  }
  for (const k of ['x', 'y', 'w', 'h']) r[k] = r1(r[k]);
  return r;
}

/** Start typing in an added text element. */
export function editText(host, id) {
  const shadow = host.shadowRoot;
  if (!shadow?._yb) return;
  const { ctx, num, data } = shadow._yb;
  const d = elNode(shadow, id);
  const t = d?.querySelector('.yb-t');
  if (!t || t.isContentEditable) return;
  t.contentEditable = 'true';
  t.spellcheck = true;
  t.focus();
  const range = document.createRange();
  range.selectNodeContents(t);
  const sel = document.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  ctx.setInteracting(num, true);
  const key = `el:${pageKey(num)}:${id}`;
  const startRec = data.el.get(id) || null;
  const typed = () => t.innerText.replace(/\n$/, '');
  // save while typing, so nothing is lost if the tab is closed mid-sentence
  let saveT;
  const onInput = () => {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      const rec = data.el.get(id);
      const text = typed();
      if (rec && text.trim() && text !== rec.text) ctx.commit([[key, { ...rec, text }]], { record: false });
    }, 300);
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); t.blur(); } };
  const onPaste = (e) => {
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  };
  const done = () => {
    clearTimeout(saveT);
    t.removeEventListener('blur', done);
    t.removeEventListener('keydown', onKey);
    t.removeEventListener('paste', onPaste);
    t.removeEventListener('input', onInput);
    t.contentEditable = 'false';
    const rec = data.el.get(id);
    const text = typed();
    const h = Math.max(rec?.h || 0, Math.ceil(t.scrollHeight));
    ctx.setInteracting(num, false);
    if (!rec) return;
    const before = { [key]: startRec };
    if (!text.trim()) ctx.commit([[key, null]], { before });
    else ctx.commit([[key, { ...rec, text, h }]], { before });
  };
  t.addEventListener('blur', done);
  t.addEventListener('input', onInput);
  t.addEventListener('keydown', onKey);
  t.addEventListener('paste', onPaste);
}

// ---------------------------------------------------------------- clicking parts of the design
function wireDesignClicks(shadow) {
  if (shadow._ybClicks) return;
  shadow._ybClicks = true;
  shadow.addEventListener('click', (e) => {
    const y = shadow._yb;
    if (!y || y.ctx.mode().mode !== 'edit' || !y.host.classList.contains('editing')) return;
    const t = e.composedPath()[0];
    if (!(t instanceof Element)) return;
    if (t.closest('.yb-l')) return;
    if (t.closest('[data-yb-text]')) return;
    if (t.closest('[data-yb-slot]')) { if (y.ctx.selected()?.kind !== 'text') y.ctx.select(null); return; }
    let el = t;
    const svg = t.closest('svg');
    if (svg) el = svg;
    const big = el.offsetWidth * el.offsetHeight > 0.6 * PAGE_W * PAGE_H;
    if (el.parentNode === shadow || big || el.tagName === 'STYLE') { y.ctx.select(null); return; }
    const path = elementPath(shadow, el);
    if (path) y.ctx.select({ page: y.num, kind: 'design', path });
  });
}

// ---------------------------------------------------------------- pencil
function wireInk(shadow, svg) {
  const { ctx, num, data, host } = shadow._yb;
  // Apple Pencil writes, a finger still scrolls the pages (unless "draw with finger" is on).
  svg.addEventListener('touchstart', (e) => {
    const m = ctx.mode();
    if (m.mode !== 'notes') return;
    if (m.finger || [...e.touches].some((t) => t.touchType === 'stylus')) e.preventDefault();
  }, { passive: false });
  svg.addEventListener('pointerdown', (e) => {
    const m = ctx.mode();
    if (m.mode !== 'notes' || e.button > 0) return;
    if (e.pointerType === 'touch' && !m.finger) return;
    e.preventDefault();
    const box = hostBox(host);
    const p0 = toPage(box, e);
    if (m.tool === 'note') { ctx.addNote(num, p0); return; }
    try { svg.setPointerCapture(e.pointerId); } catch { /* not supported */ }
    ctx.setInteracting(num, true);
    const samples = (ev) => (ev.getCoalescedEvents?.().length ? ev.getCoalescedEvents() : [ev]).map((x) => toPage(box, x));
    let move, finish;
    if (m.tool === 'eraser') {
      const gone = new Set();
      const erase = (p) => {
        for (const [id, rec] of data.ink) {
          if (gone.has(id) || !hitsStroke(rec, p, 6)) continue;
          gone.add(id);
          [...svg.querySelectorAll('path')].find((x) => x.dataset.id === id)?.remove();
        }
      };
      erase(p0);
      move = (ev) => samples(ev).forEach(erase);
      finish = () => { if (gone.size) ctx.commit([...gone].map((id) => [`ink:${pageKey(num)}:${id}`, null])); };
    } else {
      const hl = m.tool === 'hl';
      const pts = [[p0.x, p0.y]];
      const live = strokePath('live', { p: '', c: hl ? '#FFD93D' : m.color, w: hl ? 18 : 2.6, o: hl ? 0.45 : 0 });
      live.setAttribute('d', pathD(pts));
      svg.appendChild(live);
      move = (ev) => {
        for (const p of samples(ev)) {
          const last = pts[pts.length - 1];
          if (Math.hypot(p.x - last[0], p.y - last[1]) >= 1.2) pts.push([p.x, p.y]);
        }
        live.setAttribute('d', pathD(pts));
      };
      finish = () => {
        const rec = { p: pts.map((p) => `${r1(p[0])},${r1(p[1])}`).join(' '), c: hl ? '#FFD93D' : m.color, w: hl ? 18 : 2.6, by: ctx.me, at: Date.now() };
        if (hl) rec.o = 0.45;
        live.dataset.id = 'pending';
        ctx.commit([[`ink:${pageKey(num)}:${newId()}`, rec]]);
      };
    }
    const up = () => {
      svg.removeEventListener('pointermove', move);
      svg.removeEventListener('pointerup', up);
      svg.removeEventListener('pointercancel', up);
      ctx.setInteracting(num, false);
      finish();
    };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerup', up);
    svg.addEventListener('pointercancel', up);
  });
}

// ---------------------------------------------------------------- sticky notes
function renderNote(shadow, id, rec) {
  const { ctx, num, host } = shadow._yb;
  const key = `note:${pageKey(num)}:${id}`;
  const n = document.createElement('div');
  n.className = 'yb-sticky' + (rec.done ? ' done' : '');
  n.dataset.id = id;
  n.style.left = rec.x + 'px';
  n.style.top = rec.y + 'px';
  const head = document.createElement('header');
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = rec.by || '';
  const doneBtn = document.createElement('button');
  doneBtn.innerHTML = ICON.check;
  doneBtn.title = rec.done ? 'Mark as not done' : 'Mark as done';
  const delBtn = document.createElement('button');
  delBtn.innerHTML = ICON.close;
  delBtn.title = 'Delete note';
  head.append(who, doneBtn, delBtn);
  const txt = document.createElement('div');
  txt.className = 'txt';
  txt.contentEditable = 'true';
  txt.spellcheck = true;
  txt.textContent = rec.text || '';
  n.append(head, txt);

  const current = () => shadow._yb.data.note.get(id) || rec;
  doneBtn.onclick = (e) => { e.stopPropagation(); ctx.commit([[key, { ...current(), done: !current().done }]]); };
  delBtn.onclick = (e) => { e.stopPropagation(); ctx.commit([[key, null]]); };
  n.addEventListener('pointerdown', (e) => e.stopPropagation());

  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || e.button > 0) return;
    e.preventDefault();
    const box = hostBox(host);
    const p0 = toPage(box, e);
    const start = { x: current().x, y: current().y };
    let pos = start;
    try { head.setPointerCapture(e.pointerId); } catch { /* not supported */ }
    ctx.setInteracting(num, true);
    const move = (ev) => {
      const p = toPage(box, ev);
      pos = { x: r1(Math.max(-20, Math.min(PAGE_W - 40, start.x + p.x - p0.x))), y: r1(Math.max(0, Math.min(PAGE_H - 30, start.y + p.y - p0.y))) };
      n.style.left = pos.x + 'px';
      n.style.top = pos.y + 'px';
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      ctx.setInteracting(num, false);
      if (pos !== start) ctx.commit([[key, { ...current(), ...pos }]]);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  });

  let t;
  let startRec = null;
  const typed = () => txt.innerText.replace(/\n$/, '');
  txt.addEventListener('focus', () => { startRec = current(); ctx.setInteracting(num, true); });
  txt.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => { if (typed() !== (current().text || '')) ctx.commit([[key, { ...current(), text: typed() }]], { record: false }); }, 300);
  });
  txt.addEventListener('blur', () => {
    clearTimeout(t);
    ctx.setInteracting(num, false);
    if (startRec) ctx.commit([[key, { ...current(), text: typed() }]], { before: { [key]: startRec } });
  });
  txt.addEventListener('paste', (e) => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); });
  txt.addEventListener('keydown', (e) => { if (e.key === 'Escape') txt.blur(); });
  return n;
}

export function focusNote(host, id, flash) {
  const n = [...(host.shadowRoot?.querySelectorAll('.yb-sticky') || [])].find((x) => x.dataset.id === id);
  if (!n) return;
  if (flash) {
    n.classList.add('flash');
    setTimeout(() => n.classList.remove('flash'), 1600);
  } else n.querySelector('.txt').focus();
}
