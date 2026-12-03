// Renders one design page into a shadow root and makes it editable:
//   - <img data-slot="..."> elements become photo slots (replace, re-crop)
//   - dashed "waiting for a photo" boxes become empty photo slots
//   - every piece of text becomes editable in place
// The page's own layout and styling are never changed, apart from the
// auto-fit rules for new photos described in the design's README.

import { resolvePath } from './design.js';

export const pageKey = (num) => 'p' + String(num).padStart(2, '0');

const EDITOR_CSS = `
:host { display:block; width:794px; height:1123px; overflow:hidden; background:#fff; position:relative; }
:host(.editing) [data-yb-text] { cursor:text; border-radius:2px; transition: outline-color .15s, box-shadow .15s; outline:1.5px solid transparent; outline-offset:2px; }
:host(.editing) [data-yb-text]:hover { outline-color: rgba(120,110,95,.35); }
:host(.editing) [data-yb-text]:focus { outline-color: rgba(158,27,50,.75); }
:host(.editing) [data-yb-slot] { cursor:pointer; transition: outline-color .15s, filter .15s; outline:3px solid transparent; outline-offset:-3px; }
:host(.editing) [data-yb-slot]:hover { outline-color: rgba(255,255,255,.9); filter: brightness(.96); }
:host(.editing) [data-yb-slot][data-yb-empty] { background-color:#F4EFE6 !important; }
:host(.editing) [data-yb-slot][data-yb-empty]:hover { outline-color: rgba(201,162,39,.8); }
:host(.editing) [data-yb-slot].yb-drop { outline-color:#3B8F5E !important; }
:host(.editing) [data-yb-slot].yb-adjust { cursor:grab; outline-color:#3C6FC2 !important; touch-action:none; -webkit-user-select:none; user-select:none; }
:host(.editing) .yb-adjust img, :host(.editing) img.yb-adjust { touch-action:none; }
:host(.editing) img[data-yb-empty] { outline:1.5px dashed rgba(150,130,100,.55); outline-offset:-1.5px; }
[data-yb-hidden] { visibility:hidden !important; }
:host(.editing) [data-yb-sel] { outline:calc(2px / var(--zoom, 1)) dashed #3C6FC2 !important; outline-offset:2px; }
:host(.editing) [data-yb-slot].yb-busy { filter: grayscale(.4) opacity(.6); }
:host(.editing) [data-yb-remote] { outline:2px solid var(--yb-remote) !important; outline-offset:2px; }
:host(.editing) .yb-overflow { background:rgba(255,190,90,.30) !important; box-shadow: 0 0 0 2px rgba(230,140,40,.55); }
@media print { [data-yb-sel], [data-yb-text], [data-yb-slot], [data-yb-remote] { outline:none !important; filter:none !important; box-shadow:none !important; } .yb-overflow { background:none !important; box-shadow:none !important; } [data-yb-empty] { background-color:#EFE8D6 !important; } }
`;

const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const slug = (s) => norm(s).toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'photo';

function isPlaceholder(el) {
  const st = el.getAttribute('style') || '';
  if (!/dashed/.test(st)) return false;
  // Only boxes that hold nothing but a label ("Correspondent's portrait", "Photo"...)
  if (![...el.childNodes].every((n) => n.nodeType === 3 || n.nodeName === 'BR')) return false;
  return norm(el.textContent).length > 0;
}

function parsePos(img) {
  const v = (img.style.objectPosition || 'center 25%').split(/\s+/);
  const conv = (t, d) => (t === 'center' ? 50 : t === 'left' || t === 'top' ? 0 : t === 'right' || t === 'bottom' ? 100 : parseFloat(t)) || d;
  return { x: conv(v[0], 50), y: conv(v[1] ?? 'center', 50) };
}

/**
 * Fit a new photo to its slot, following the design rules:
 *  - photo rows (frames with flex-grow in a flex row): frame flex-grow = aspect, so the row re-balances
 *  - fixed-width frames with a pixel height (class photos): height = width / aspect, never cropped
 *  - anything else: keep the box, crop with object-fit: cover
 */
function fitPhoto(img, aspect, original) {
  const frame = img.parentElement;
  if (original.frameGrow != null) {
    frame.style.flexGrow = String(aspect);
    return;
  }
  if (original.height != null) {
    const w = img.clientWidth;
    if (w > 0) {
      const h = Math.round(w / aspect);
      // keep the page from breaking with a very tall photo: allow up to 40% more height, then crop
      img.style.height = Math.min(h, Math.round(original.height * 1.4)) + 'px';
    }
  }
}

function originalFit(img) {
  const frame = img.parentElement;
  const frameGrow = parseFloat(frame?.style.flexGrow);
  const parentRow = frame?.parentElement && getComputedStyle(frame.parentElement);
  const inRow = parentRow && parentRow.display.includes('flex') && parentRow.flexDirection.startsWith('row');
  return {
    frameGrow: inRow && frameGrow > 0 ? frameGrow : null,
    height: /px$/.test(img.style.height) && img.style.width === '100%' ? parseFloat(img.style.height) : null,
  };
}

function collectTextBlocks(root, skip) {
  const out = [];
  const walk = (el) => {
    if (skip.has(el)) return;
    const tag = el.tagName.toLowerCase();
    if (['style', 'script', 'img', 'svg', 'br'].includes(tag)) return;
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const holdsSlot = el.querySelector('[data-yb-slot], img, svg');
    if (hasText && !holdsSlot) { out.push(el); return; }
    for (const c of el.children) walk(c);
  };
  walk(root);
  return out;
}

/**
 * Render page into host. ctx:
 *   content          the project content object
 *   designUrl(path)  object URL for a design file
 *   photoUrl(id)     object URL for an uploaded photo
 *   onText(page, key, html|null)   text edited (null = back to original)
 *   bindSlot(info)   wire photo UI for a slot
 * Returns { slots, texts, usedPhotoKeys, usedTextKeys, root }.
 */
export function renderPage(host, page, ctx) {
  const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '';
  const doc = new DOMParser().parseFromString(page.html, 'text/html');
  const style = document.createElement('style');
  style.textContent = EDITOR_CSS;
  shadow.appendChild(style);
  doc.querySelectorAll('style').forEach((s) => {
    if (s.textContent.includes('@page')) return;
    shadow.appendChild(document.importNode(s, true));
  });
  for (const n of [...doc.body.childNodes]) shadow.appendChild(document.importNode(n, true));
  shadow.querySelectorAll('script').forEach((s) => s.remove());

  const root = [...shadow.children].find((e) => e.tagName !== 'STYLE') || shadow;
  const pk = pageKey(page.num);
  const content = ctx.content;
  const slots = [];
  const usedPhotoKeys = [];

  // --- photos already in the design ---
  shadow.querySelectorAll('img').forEach((img, i) => {
    const path = resolvePath(page.file, img.getAttribute('src'));
    if (path) img.src = ctx.designUrl(path) || '';
    const key = img.dataset.slot || `${pk}-img${i + 1}`;
    img.dataset.ybSlot = key;
    img.draggable = false;
    const info = { key, page, el: img, img, kind: 'photo', label: img.alt || key, replaced: false, changed: false };
    info.orig = { src: img.src, height: img.style.height, grow: img.parentElement?.style.flexGrow || '', pos: img.style.objectPosition, fit: originalFit(img) };
    slots.push(info);
  });

  // --- empty dashed boxes waiting for a photo ---
  const seen = {};
  const boxes = [...shadow.querySelectorAll('[style*="dashed"]')].filter(isPlaceholder).map((el) => {
    const label = norm(el.textContent);
    const s = slug(label);
    seen[s] = (seen[s] || 0) + 1;
    return { el, label, key: `${pk}-ph-${s}-${seen[s]}` };
  });
  // If the layout changed and a box was renamed, give its photo to an unclaimed box on the
  // same page, in page order, instead of losing it.
  const boxKeys = new Set(boxes.map((b) => b.key));
  const strays = Object.keys(content.photos).filter((k) => k.startsWith(`${pk}-ph-`) && !boxKeys.has(k));
  for (const b of boxes) {
    if (!strays.length || content.photos[b.key]) continue;
    const from = strays.shift();
    content.photos[b.key] = content.photos[from];
    delete content.photos[from];
    ctx.onMigrate?.(from, b.key, content.photos[b.key]);
  }
  boxes.forEach(({ el, label, key }) => {
    el.dataset.ybSlot = key;
    const info = { key, page, el, img: null, kind: 'placeholder', label, replaced: false, changed: false };
    info.orig = { html: el.innerHTML, style: el.getAttribute('style') || '' };
    slots.push(info);
  });

  for (const info of slots) {
    const rec = content.photos[info.key];
    if (rec) { applySlot(info, rec, ctx); usedPhotoKeys.push(info.key); }
    else if (info.kind === 'placeholder') info.el.dataset.ybEmpty = '';
  }

  // --- editable text ---
  const skip = new Set(slots.filter((s) => s.kind === 'placeholder').map((s) => s.el));
  const blocks = collectTextBlocks(root, skip);
  const pageTexts = content.texts[pk] || {};
  const usedTextKeys = [];
  const occ = {};
  const texts = blocks.map((el) => {
    const text = norm(el.textContent);
    occ[text] = (occ[text] || 0) + 1;
    const key = `${occ[text]}|${text}`;
    const original = el.innerHTML;
    if (pageTexts[key] != null) { el.innerHTML = pageTexts[key]; usedTextKeys.push(key); }
    el.dataset.ybText = key;
    el.contentEditable = 'true';
    el.spellcheck = true;
    el.addEventListener('input', () => {
      ctx.onText(page.num, key, el.innerHTML === original ? null : el.innerHTML);
    });
    el.addEventListener('focus', () => ctx.onFocus?.(page.num, 'text:' + key));
    el.addEventListener('blur', () => ctx.onFocus?.(page.num, null));
    el.addEventListener('paste', (e) => {
      e.preventDefault();
      const t = e.clipboardData.getData('text/plain');
      if (!document.execCommand('insertText', false, t)) {
        // Fallback for browsers without execCommand inside shadow DOM
        const sel = (shadow.getSelection ? shadow.getSelection() : document.getSelection());
        if (!sel || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        range.deleteContents();
        range.insertNode(document.createTextNode(t));
        range.collapse(false);
        el.dispatchEvent(new Event('input'));
      }
    });
    el.addEventListener('drop', (e) => e.preventDefault());
    return { key, el, original };
  });

  if (!shadow._ybLinks) {
    shadow._ybLinks = true;
    shadow.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('a')) e.preventDefault(); });
  }

  for (const s of slots) ctx.bindSlot(s);
  return { slots, texts, usedPhotoKeys, usedTextKeys, root };
}

/** Put a slot into the state described by rec (null = as in the design). */
function applySlot(info, rec, ctx) {
  const o = info.orig;
  if (info.kind === 'photo') {
    const img = info.img;
    const shownH = img.offsetHeight;
    delete img.dataset.ybEmpty;
    img.src = o.src;
    img.style.height = o.height;
    if (img.parentElement) img.parentElement.style.flexGrow = o.grow;
    img.style.objectPosition = o.pos;
    if (rec?.id) { img.src = ctx.photoUrl(rec.id); fitPhoto(img, rec.aspect, o.fit); }
    if (rec?.pos) img.style.objectPosition = `${rec.pos.x}% ${rec.pos.y}%`;
    if (rec?.removed) {
      // photo taken out: keep the frame as an empty box, ready for a new photo
      if (!o.height && shownH) img.style.height = shownH + 'px';
      img.src = BLANK;
      img.dataset.ybEmpty = '';
    }
  } else {
    const el = info.el;
    if (rec?.id && info.replaced) {
      // already showing a photo: just swap it
      info.img.src = ctx.photoUrl(rec.id);
      const pos = rec.pos || { x: 50, y: 25 };
      info.img.style.objectPosition = `${pos.x}% ${pos.y}%`;
    } else if (rec?.id) {
      const h = el.offsetHeight;
      el.textContent = '';
      el.style.border = 'none';
      el.style.padding = '0';
      el.style.overflow = 'hidden';
      el.style.position = 'relative';
      if (!el.style.height && h) el.style.minHeight = h + 'px';
      const img = document.createElement('img');
      img.src = ctx.photoUrl(rec.id);
      img.draggable = false;
      const pos = rec.pos || { x: 50, y: 25 };
      img.style.cssText = `position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:${pos.x}% ${pos.y}%;display:block`;
      el.appendChild(img);
      info.img = img;
      delete el.dataset.ybEmpty;
    } else {
      el.setAttribute('style', o.style);
      el.innerHTML = o.html;
      info.img = null;
      el.dataset.ybEmpty = '';
    }
  }
  info.replaced = !!rec?.id;
  info.removed = !!rec?.removed;
  info.changed = !!rec;
}

/** Update one photo slot in place (no re-render, so nobody loses their typing). */
export function updateSlot(result, slotKey, rec, ctx) {
  const info = result.slots.find((s) => s.key === slotKey);
  if (!info) return false;
  applySlot(info, rec || null, ctx);
  if (rec && !result.usedPhotoKeys.includes(slotKey)) result.usedPhotoKeys.push(slotKey);
  if (!rec) result.usedPhotoKeys = result.usedPhotoKeys.filter((k) => k !== slotKey);
  return true;
}

/** Text that no longer fits: overflowing its own box, or pushed outside the page. */
export function findOverflow(result) {
  const { root, texts } = result;
  if (!root || !root.getBoundingClientRect) return [];
  const r = root.getBoundingClientRect();
  const scale = r.width / (root.offsetWidth || 794) || 1;
  const bad = [];
  for (const t of texts) {
    const el = t.el;
    el.classList.remove('yb-overflow');
    if (el.closest('[data-yb-hidden]')) continue;
    const er = el.getBoundingClientRect();
    if (er.width === 0 && er.height === 0) continue;
    const self = getComputedStyle(el);
    const clipsSelf = self.overflow !== 'visible' || self.overflowX !== 'visible';
    // a few px of vertical slack: some caption strips are drawn with padding larger than their height
    const overSelf = clipsSelf && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 4);
    const outside = er.bottom > r.bottom + 1 * scale || er.right > r.right + 1 * scale;
    if (overSelf || outside) bad.push(t);
  }
  return bad;
}

export function markOverflow(bad) {
  for (const t of bad) t.el.classList.add('yb-overflow');
}

/** Show where other people are working: key is "text:<key>" or "photo:<slotKey>". */
export function markRemote(result, marks) {
  result.root?.getRootNode?.().querySelectorAll?.('[data-yb-remote]').forEach((el) => {
    el.removeAttribute('data-yb-remote');
    el.removeAttribute('title');
  });
  for (const { key, color, name } of marks) {
    let el = null;
    if (key.startsWith('text:')) el = result.texts.find((t) => 'text:' + t.key === key)?.el;
    else if (key.startsWith('photo:')) el = result.slots.find((s) => 'photo:' + s.key === key)?.el;
    if (!el) continue;
    el.setAttribute('data-yb-remote', '');
    el.style.setProperty('--yb-remote', color);
    el.title = name + ' is editing this';
  }
}

export { parsePos };
