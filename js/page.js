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
:host(.editing) [data-yb-text] { cursor:text; }
:host(.editing) [data-yb-text]:hover { outline:1px dashed rgba(158,27,50,.55); outline-offset:1px; }
:host(.editing) [data-yb-text]:focus { outline:2px solid #9E1B32; outline-offset:1px; }
:host(.editing) [data-yb-slot] { cursor:pointer; }
:host(.editing) [data-yb-slot]:hover { outline:3px solid #C9A227; outline-offset:-3px; }
:host(.editing) [data-yb-slot][data-yb-empty] { outline:2px solid #C9A227; outline-offset:-2px; }
:host(.editing) [data-yb-slot].yb-drop { outline:4px solid #23784A !important; outline-offset:-4px; }
:host(.editing) [data-yb-slot].yb-adjust { cursor:move; outline:3px solid #1F5FA8 !important; outline-offset:-3px; }
:host(.editing) .yb-overflow { background:rgba(255,200,0,.35) !important; }
@media print { [data-yb-text], [data-yb-slot] { outline:none !important; } .yb-overflow { background:none !important; } }
`;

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
    const original = originalFit(img);
    const rec = content.photos[key];
    if (rec) {
      usedPhotoKeys.push(key);
      if (rec.id) {
        const url = ctx.photoUrl(rec.id);
        if (url) { img.src = url; fitPhoto(img, rec.aspect, original); }
      }
      if (rec.pos) img.style.objectPosition = `${rec.pos.x}% ${rec.pos.y}%`;
    }
    const info = { key, page, el: img, img, kind: 'photo', label: img.alt || key, replaced: !!rec?.id, changed: !!rec };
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
    ctx.onMigrate?.();
  }
  boxes.forEach(({ el, label, key }) => {
    el.dataset.ybSlot = key;
    const rec = content.photos[key];
    const info = { key, page, el, img: null, kind: 'placeholder', label, replaced: false, changed: !!rec };
    if (rec?.id && ctx.photoUrl(rec.id)) {
      usedPhotoKeys.push(key);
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
      info.replaced = true;
    } else {
      if (rec) usedPhotoKeys.push(key);
      el.dataset.ybEmpty = '';
    }
    slots.push(info);
  });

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
    el.addEventListener('paste', (e) => {
      e.preventDefault();
      const t = e.clipboardData.getData('text/plain');
      document.execCommand('insertText', false, t);
    });
    el.addEventListener('drop', (e) => e.preventDefault());
    return { key, el, original };
  });

  shadow.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('a')) e.preventDefault(); });

  for (const s of slots) ctx.bindSlot(s);
  return { slots, texts, usedPhotoKeys, usedTextKeys, root };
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

export { parsePos };
