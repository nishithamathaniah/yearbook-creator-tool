import { readZip, writeZip } from './zip.js';
import * as store from './store.js';
import { normalizeDesignFiles, buildDesignModel } from './design.js';
import { renderPage, findOverflow, markOverflow, pageKey, parsePos } from './page.js';

const $ = (s) => document.querySelector(s);
const MAX_PHOTO_PX = 2400; // long edge; full-width A4 at 300 dpi is ~2480 px

const state = {
  designFiles: null,   // Map(path -> Blob)
  model: null,         // { pages, fontHrefs }
  content: emptyContent(),
  designUrls: new Map(),
  photoUrls: new Map(),
  results: new Map(),  // page num -> render result
  hosts: new Map(),    // page num -> host element
  overflow: new Map(), // page num -> count
  editing: true,
};

function emptyContent() { return { version: 1, photos: {}, texts: {} }; }

// ---------------------------------------------------------------- startup
async function init() {
  wireUi();
  const zoom = localStorage.getItem('yb-zoom') || '0.75';
  $('#zoom').value = zoom;
  setZoom(zoom);
  const saved = await store.get('kv', 'design');
  state.content = (await store.get('kv', 'content')) || emptyContent();
  for (const id of await store.keys('photos')) {
    const blob = await store.get('photos', id);
    if (blob) state.photoUrls.set(id, URL.createObjectURL(blob));
  }
  if (saved && saved.length) await useDesign(new Map(saved), { save: false });
  else showEmpty(true);
}

function showEmpty(on) {
  $('#empty').hidden = !on;
  $('#printBtn').disabled = on;
}

// ---------------------------------------------------------------- design
async function useDesign(files, { save }) {
  const model = await buildDesignModel(files);
  if (save) await store.put('kv', 'design', [...files.entries()]);
  for (const url of state.designUrls.values()) URL.revokeObjectURL(url);
  state.designUrls.clear();
  state.designFiles = files;
  state.model = model;
  for (const href of model.fontHrefs) {
    if (![...document.querySelectorAll('link[data-yb-font]')].some((l) => l.href === new URL(href, location.href).href)) {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = href; l.dataset.ybFont = '';
      document.head.appendChild(l);
    }
  }
  showEmpty(false);
  renderAll();
  if (model.missing.length) toast(`Some pages listed in layout.json are missing from the design: ${model.missing.join(', ')}`, true);
  await document.fonts.ready;
  checkAllOverflow();
  checkOrphans();
}

function designUrl(path) {
  if (state.designUrls.has(path)) return state.designUrls.get(path);
  const blob = state.designFiles.get(path);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  state.designUrls.set(path, url);
  return url;
}

// ---------------------------------------------------------------- rendering
function renderAll() {
  const main = $('#pages');
  main.innerHTML = '';
  state.hosts.clear();
  state.results.clear();
  for (const page of state.model.pages) {
    const wrap = document.createElement('div');
    wrap.className = 'page-wrap';
    wrap.id = 'page-' + page.num;
    const label = document.createElement('div');
    label.className = 'page-label';
    label.innerHTML = '<span class="t"></span><span class="s"></span>';
    label.querySelector('.t').textContent = `Page ${page.num} · ${page.title}`;
    const host = document.createElement('div');
    host.className = 'page-host';
    wrap.append(label, host);
    main.appendChild(wrap);
    state.hosts.set(page.num, host);
  }
  for (const page of state.model.pages) renderOne(page.num);
  buildSidebar();
  updateStats();
}

function renderOne(num) {
  const page = state.model.pages.find((p) => p.num === num);
  const host = state.hosts.get(num);
  host.classList.toggle('editing', state.editing);
  const result = renderPage(host, page, {
    content: state.content,
    designUrl,
    photoUrl: (id) => state.photoUrls.get(id),
    onText,
    bindSlot,
    onMigrate: saveContentSoon,
  });
  if (!state.editing) result.texts.forEach((t) => (t.el.contentEditable = 'false'));
  state.results.set(num, result);
  checkOverflow(num);
  return result;
}

function onText(num, key, html) {
  const pk = pageKey(num);
  const texts = (state.content.texts[pk] ||= {});
  if (html == null) delete texts[key]; else texts[key] = html;
  if (!Object.keys(texts).length) delete state.content.texts[pk];
  saveContentSoon();
  clearTimeout(onText.t);
  onText.t = setTimeout(() => checkOverflow(num), 250);
}

function checkOverflow(num) {
  const result = state.results.get(num);
  if (!result) return;
  const bad = findOverflow(result);
  markOverflow(bad);
  state.overflow.set(num, bad.length);
  updatePageStatus(num);
}

function checkAllOverflow() { for (const num of state.results.keys()) checkOverflow(num); }

// ---------------------------------------------------------------- sidebar & stats
function buildSidebar() {
  const ol = $('#pageList');
  ol.innerHTML = '';
  for (const page of state.model.pages) {
    const li = document.createElement('li');
    li.dataset.num = page.num;
    li.innerHTML = '<span class="num"></span><span class="title"></span><span class="badges"></span>';
    li.querySelector('.num').textContent = page.num;
    li.querySelector('.title').textContent = page.title;
    li.title = page.title;
    li.onclick = () => document.getElementById('page-' + page.num).scrollIntoView({ behavior: 'smooth', block: 'start' });
    ol.appendChild(li);
  }
  for (const page of state.model.pages) updatePageStatus(page.num);
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const num = e.target.id.slice(5);
      document.querySelectorAll('#pageList li').forEach((li) => li.classList.toggle('current', li.dataset.num === num));
    }
  }, { root: $('#pages'), threshold: 0.5 });
  document.querySelectorAll('.page-wrap').forEach((w) => io.observe(w));
}

function pageStatus(num) {
  const r = state.results.get(num);
  const empty = r ? r.slots.filter((s) => s.kind === 'placeholder' && !s.replaced).length : 0;
  const mine = r ? r.slots.filter((s) => s.replaced).length : 0;
  const edits = Object.keys(state.content.texts[pageKey(num)] || {}).length;
  return { empty, mine, edits, overflow: state.overflow.get(num) || 0 };
}

function updatePageStatus(num) {
  const st = pageStatus(num);
  const li = document.querySelector(`#pageList li[data-num="${num}"]`);
  if (li) {
    const b = li.querySelector('.badges');
    b.innerHTML = '';
    const add = (cls, text, title) => { const s = document.createElement('span'); s.className = 'badge ' + cls; s.textContent = text; s.title = title; b.appendChild(s); };
    if (st.overflow) add('warn', '⚠ text', 'Some text does not fit on this page');
    if (st.empty) add('empty', `${st.empty} empty`, 'Photo boxes waiting for a photo');
    else if (st.mine || st.edits) add('done', '✓', `${st.mine} of your photos, ${st.edits} text edits`);
  }
  const lbl = document.querySelector(`#page-${num} .page-label .s`);
  if (lbl) {
    const parts = [];
    if (st.empty) parts.push(`${st.empty} empty photo box${st.empty > 1 ? 'es' : ''}`);
    if (st.mine) parts.push(`${st.mine} of your photos`);
    if (st.edits) parts.push(`${st.edits} text edit${st.edits > 1 ? 's' : ''}`);
    lbl.textContent = parts.join(' · ');
    if (st.overflow) {
      const w = document.createElement('span');
      w.className = 'warn';
      w.textContent = (parts.length ? ' · ' : '') + '⚠ text doesn’t fit (highlighted)';
      lbl.appendChild(w);
    }
  }
  updateStats();
}

function updateStats() {
  if (!state.model) return;
  let empty = 0, boxes = 0, mine = 0, edits = 0, overflow = 0;
  for (const [num, r] of state.results) {
    const ph = r.slots.filter((s) => s.kind === 'placeholder');
    boxes += ph.length;
    empty += ph.filter((s) => !s.replaced).length;
    mine += r.slots.filter((s) => s.replaced).length;
    edits += Object.keys(state.content.texts[pageKey(num)] || {}).length;
    if (state.overflow.get(num)) overflow++;
  }
  $('#stats').innerHTML = `<b>${state.model.pages.length}</b> pages · empty photo boxes <b>${empty}</b> of ${boxes} · your photos <b>${mine}</b> · text edits <b>${edits}</b>` +
    (overflow ? ` · <b style="color:#a14b00">⚠ ${overflow} page${overflow > 1 ? 's' : ''} with text that doesn’t fit</b>` : '');
}

// ---------------------------------------------------------------- saving
function saveContentSoon() {
  $('#saveState').textContent = 'Saving…';
  clearTimeout(saveContentSoon.t);
  saveContentSoon.t = setTimeout(saveContent, 400);
}

async function saveContent() {
  try {
    await store.put('kv', 'content', state.content);
    $('#saveState').textContent = 'Saved';
  } catch (e) {
    $('#saveState').textContent = 'Not saved!';
    toast('Could not save: ' + e.message, true);
  }
}

// ---------------------------------------------------------------- photos
async function processImage(file) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { throw new Error(`"${file.name}" could not be opened as an image. Use JPG or PNG (iPhone HEIC photos: save as JPG first).`); }
  const s = Math.min(1, MAX_PHOTO_PX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
  if (!blob) throw new Error('The photo could not be processed.');
  return { blob, aspect: w / h, w, h };
}

async function setPhoto(slot, file) {
  if (!file || !file.type.startsWith('image/') && !/\.(jpe?g|png|webp|gif|heic)$/i.test(file.name)) {
    toast('Please choose an image file (JPG or PNG).', true);
    return;
  }
  toast('Adding photo…');
  try {
    const { blob, aspect, w } = await processImage(file);
    const id = crypto.randomUUID();
    await store.put('photos', id, blob);
    state.photoUrls.set(id, URL.createObjectURL(blob));
    const old = state.content.photos[slot.key];
    state.content.photos[slot.key] = { id, aspect, name: file.name };
    await saveContent();
    if (old?.id) await dropPhotoIfUnused(old.id);
    hidePhotobar(true);
    renderOne(slot.page.num);
    toast(w < 1200 ? `Photo added. Note: it is small (${w}px wide) and may look soft in print.` : 'Photo added.');
  } catch (e) {
    toast(e.message, true);
  }
}

async function dropPhotoIfUnused(id) {
  if (Object.values(state.content.photos).some((p) => p.id === id)) return;
  await store.del('photos', id);
  const url = state.photoUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  state.photoUrls.delete(id);
}

async function resetSlot(slot) {
  const old = state.content.photos[slot.key];
  delete state.content.photos[slot.key];
  await saveContent();
  if (old?.id) await dropPhotoIfUnused(old.id);
  hidePhotobar(true);
  renderOne(slot.page.num);
}

// ---- photo toolbar
let bar = { slot: null, hideT: 0, adjusting: null };

function bindSlot(slot) {
  const el = slot.el;
  el.addEventListener('mouseenter', () => { if (state.editing) showPhotobar(slot); });
  el.addEventListener('mouseleave', () => scheduleHide());
  el.addEventListener('click', (e) => {
    if (!state.editing || bar.adjusting) return;
    if (slot.kind === 'placeholder' && !slot.replaced) { e.preventDefault(); pickPhoto(slot); }
    else showPhotobar(slot);
  });
  el.addEventListener('dragover', (e) => {
    if (!state.editing || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault(); e.stopPropagation();
    el.classList.add('yb-drop');
  });
  el.addEventListener('dragleave', () => el.classList.remove('yb-drop'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('yb-drop');
    if (!state.editing) return;
    e.preventDefault(); e.stopPropagation();
    const f = e.dataTransfer.files[0];
    if (f) setPhoto(slot, f);
  });
  el.addEventListener('pointerdown', (e) => startDrag(slot, e));
}

function pickPhoto(slot) {
  const input = $('#photoInput');
  input.value = '';
  input.onchange = () => { if (input.files[0]) setPhoto(slot, input.files[0]); };
  input.click();
}

function showPhotobar(slot) {
  if (bar.adjusting && bar.adjusting !== slot) return;
  clearTimeout(bar.hideT);
  bar.slot = slot;
  const pb = $('#photobar');
  pb.innerHTML = '';
  const btn = (text, fn, title) => { const b = document.createElement('button'); b.textContent = text; b.title = title || ''; b.onclick = (e) => { e.stopPropagation(); fn(); }; pb.appendChild(b); };
  const lbl = document.createElement('span');
  lbl.className = 'lbl';
  lbl.textContent = slot.label;
  if (bar.adjusting === slot) {
    const hint = document.createElement('span'); hint.className = 'lbl'; hint.textContent = 'Drag the photo to move it';
    pb.appendChild(hint);
    btn('Done', () => stopAdjust());
  } else if (slot.kind === 'placeholder' && !slot.replaced) {
    pb.appendChild(lbl);
    btn('Add photo', () => pickPhoto(slot));
  } else {
    btn(slot.kind === 'placeholder' ? 'Change photo' : 'Replace photo', () => pickPhoto(slot), 'Or drag a photo file onto it');
    if (canAdjust(slot)) btn('Move / crop', () => startAdjust(slot), 'Choose which part of the photo shows');
    if (slot.changed) btn(slot.kind === 'placeholder' ? 'Remove' : 'Undo changes', () => resetSlot(slot), 'Go back to the photo from the design');
  }
  pb.hidden = false;
  placePhotobar();
}

function canAdjust(slot) {
  const img = slot.img;
  if (!img || !img.naturalWidth) return !!img;
  const r = img.getBoundingClientRect();
  const boxA = r.width / r.height, imgA = img.naturalWidth / img.naturalHeight;
  return Math.abs(boxA - imgA) > 0.02; // only when part of the photo is cropped away
}

function placePhotobar() {
  const pb = $('#photobar');
  if (pb.hidden || !bar.slot) return;
  const r = bar.slot.el.getBoundingClientRect();
  const top = Math.max(60, r.top + 8);
  pb.style.top = top + 'px';
  pb.style.left = Math.max(8, r.right - pb.offsetWidth - 8) + 'px';
  if (r.bottom < 60 || r.top > innerHeight) hidePhotobar(true);
}

function scheduleHide() {
  if (bar.adjusting) return;
  clearTimeout(bar.hideT);
  bar.hideT = setTimeout(() => hidePhotobar(), 350);
}

function hidePhotobar(force) {
  if (bar.adjusting && !force) return;
  if (force) stopAdjust(true);
  $('#photobar').hidden = true;
  bar.slot = null;
}

function startAdjust(slot) {
  bar.adjusting = slot;
  slot.el.classList.add('yb-adjust');
  showPhotobar(slot);
}

function stopAdjust(silent) {
  const s = bar.adjusting;
  if (!s) return;
  bar.adjusting = null;
  s.el.classList.remove('yb-adjust');
  if (!silent) showPhotobar(s);
}

function startDrag(slot, e) {
  if (bar.adjusting !== slot || !slot.img) return;
  e.preventDefault();
  const img = slot.img;
  const r = img.getBoundingClientRect();
  const nw = img.naturalWidth, nh = img.naturalHeight;
  const scale = Math.max(r.width / nw, r.height / nh);
  const overX = nw * scale - r.width, overY = nh * scale - r.height;
  const start = parsePos(img);
  const sx = e.clientX, sy = e.clientY;
  const clamp = (v) => Math.max(0, Math.min(100, v));
  let pos = start;
  const move = (ev) => {
    pos = {
      x: overX > 1 ? clamp(start.x - ((ev.clientX - sx) / overX) * 100) : start.x,
      y: overY > 1 ? clamp(start.y - ((ev.clientY - sy) / overY) * 100) : start.y,
    };
    img.style.objectPosition = `${pos.x.toFixed(1)}% ${pos.y.toFixed(1)}%`;
  };
  const up = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    const rec = (state.content.photos[slot.key] ||= {});
    rec.pos = { x: +pos.x.toFixed(1), y: +pos.y.toFixed(1) };
    slot.changed = true;
    saveContent();
    updatePageStatus(slot.page.num);
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
}

// ---------------------------------------------------------------- open / save files
async function openZip(file) {
  if (!file) return;
  try {
    toast('Opening ' + file.name + '…');
    const files = await readZip(file);
    if (files.has('content.json') && [...files.keys()].some((k) => k.startsWith('design/'))) await importProject(files);
    else await importDesign(files);
  } catch (e) {
    toast(e.message, true);
  }
}

async function openFolder(fileList) {
  if (!fileList || !fileList.length) return;
  const files = new Map();
  for (const f of fileList) files.set(f.webkitRelativePath || f.name, f);
  try { await importDesign(files); } catch (e) { toast(e.message, true); }
}

async function importDesign(raw) {
  const files = normalizeDesignFiles(raw);
  const hadContent = Object.keys(state.content.photos).length || Object.keys(state.content.texts).length;
  await useDesign(files, { save: true });
  toast(hadContent ? 'New layout loaded. Your photos and text edits were placed onto it.' : 'Design loaded. Hover a photo to replace it, or click any text to edit it.');
}

async function importProject(files) {
  const hasWork = Object.keys(state.content.photos).length || Object.keys(state.content.texts).length;
  if (hasWork && !confirm('Opening this project file replaces the photos and text edits currently in this browser. Continue?')) return;
  const content = JSON.parse(await files.get('content.json').text());
  if (!content || typeof content !== 'object' || !content.photos || !content.texts) throw new Error('content.json in this project file is not valid.');
  const design = new Map();
  for (const [k, v] of files) if (k.startsWith('design/')) design.set(k.slice(7), v);
  for (const url of state.photoUrls.values()) URL.revokeObjectURL(url);
  state.photoUrls.clear();
  await store.clear('photos');
  for (const [k, v] of files) {
    const m = k.match(/^photos\/([^/]+)\.jpg$/);
    if (!m) continue;
    await store.put('photos', m[1], v);
    state.photoUrls.set(m[1], URL.createObjectURL(v));
  }
  state.content = content;
  await saveContent();
  await useDesign(normalizeDesignFiles(design), { save: true });
  toast('Project opened.');
}

async function exportProject() {
  if (!state.model) return toast('Open a design first.', true);
  toast('Preparing project file…');
  const entries = [];
  entries.push({ name: 'README.txt', blob: new Blob(['Yearbook Creator project file. Open it in Yearbook Creator with File > Open design or project.\n']) });
  entries.push({ name: 'content.json', blob: new Blob([JSON.stringify(state.content, null, 1)], { type: 'application/json' }) });
  const ids = new Set(Object.values(state.content.photos).map((p) => p.id).filter(Boolean));
  for (const id of ids) {
    const blob = await store.get('photos', id);
    if (blob) entries.push({ name: `photos/${id}.jpg`, blob });
  }
  for (const [path, blob] of state.designFiles) entries.push({ name: 'design/' + path, blob });
  const zip = await writeZip(entries);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(zip);
  a.download = `yearbook-project-${new Date().toISOString().slice(0, 10)}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  toast(`Project saved (${(zip.size / 1048576).toFixed(1)} MB). Keep this file as your backup or to continue on another computer.`);
}

async function clearAll() {
  if (!confirm('Remove all the photos you added and all your text edits? The design itself stays. This cannot be undone (unless you saved a project file).')) return;
  state.content = emptyContent();
  await saveContent();
  await store.clear('photos');
  for (const url of state.photoUrls.values()) URL.revokeObjectURL(url);
  state.photoUrls.clear();
  renderAll();
  checkAllOverflow();
  $('#notice').hidden = true;
}

// ---------------------------------------------------------------- orphans (changes with no place in a new layout)
function findOrphans() {
  const usedPhotos = new Set();
  const usedTexts = {};
  for (const [num, r] of state.results) {
    r.usedPhotoKeys.forEach((k) => usedPhotos.add(k));
    usedTexts[pageKey(num)] = new Set(r.usedTextKeys);
  }
  const photos = Object.keys(state.content.photos).filter((k) => !usedPhotos.has(k));
  const texts = [];
  for (const [pk, map] of Object.entries(state.content.texts)) {
    for (const key of Object.keys(map)) if (!usedTexts[pk]?.has(key)) texts.push({ pk, key });
  }
  return { photos, texts };
}

function checkOrphans() {
  const { photos, texts } = findOrphans();
  const n = photos.length + texts.length;
  const box = $('#notice');
  if (!n) { box.hidden = true; return; }
  box.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = `${n} of your changes have no place in this layout.`;
  const b = document.createElement('button');
  b.className = 'ghost';
  b.textContent = 'Review';
  b.onclick = () => showOrphans();
  box.append(span, b);
  box.hidden = false;
}

function showOrphans() {
  const { photos, texts } = findOrphans();
  const list = $('#orphanList');
  list.innerHTML = '';
  for (const k of photos) {
    const rec = state.content.photos[k];
    const item = document.createElement('div');
    item.className = 'item';
    if (rec.id && state.photoUrls.get(rec.id)) {
      const img = document.createElement('img'); img.src = state.photoUrls.get(rec.id); item.appendChild(img);
    }
    const t = document.createElement('div');
    t.textContent = `Photo for slot ${k}${rec.name ? ` (${rec.name})` : ''}${rec.id ? '' : ' (crop only)'}`;
    item.appendChild(t);
    list.appendChild(item);
  }
  for (const { pk, key } of texts) {
    const item = document.createElement('div');
    item.className = 'item';
    const t = document.createElement('div');
    t.className = 'text';
    const tmp = document.createElement('div');
    tmp.innerHTML = state.content.texts[pk][key];
    t.textContent = `Page ${parseInt(pk.slice(1), 10)}, was “${key.split('|').slice(1).join('|').slice(0, 80)}…”\n→ ${tmp.innerText || tmp.textContent}`;
    item.appendChild(t);
    list.appendChild(item);
  }
  $('#orphanDialog').showModal();
}

async function discardOrphans() {
  const { photos, texts } = findOrphans();
  for (const k of photos) {
    const id = state.content.photos[k].id;
    delete state.content.photos[k];
    if (id) await dropPhotoIfUnused(id);
  }
  for (const { pk, key } of texts) {
    delete state.content.texts[pk][key];
    if (!Object.keys(state.content.texts[pk]).length) delete state.content.texts[pk];
  }
  await saveContent();
  $('#orphanDialog').close();
  checkOrphans();
}

// ---------------------------------------------------------------- misc UI
function setZoom(z) {
  document.documentElement.style.setProperty('--zoom', z);
  localStorage.setItem('yb-zoom', z);
  hidePhotobar(true);
}

function setEditing(on) {
  state.editing = on;
  $('#modeBtn').textContent = on ? 'Preview' : 'Back to editing';
  for (const [num, host] of state.hosts) {
    host.classList.toggle('editing', on);
    state.results.get(num)?.texts.forEach((t) => (t.el.contentEditable = on ? 'true' : 'false'));
  }
  hidePhotobar(true);
}

function toast(msg, error) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = error ? 'error' : '';
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), error ? 7000 : 3500);
}

function doAction(act) {
  $('#fileMenu').hidden = true;
  if (act === 'open-zip') { $('#zipInput').value = ''; $('#zipInput').click(); }
  if (act === 'open-folder') { $('#folderInput').value = ''; $('#folderInput').click(); }
  if (act === 'export') exportProject();
  if (act === 'clear') clearAll();
}

function wireUi() {
  document.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () => doAction(b.dataset.act)));
  $('#fileBtn').onclick = (e) => { e.stopPropagation(); $('#fileMenu').hidden = !$('#fileMenu').hidden; };
  document.addEventListener('click', () => ($('#fileMenu').hidden = true));
  $('#zipInput').onchange = () => openZip($('#zipInput').files[0]);
  $('#folderInput').onchange = () => openFolder($('#folderInput').files);
  $('#zoom').onchange = () => setZoom($('#zoom').value);
  $('#modeBtn').onclick = () => setEditing(!state.editing);
  $('#printBtn').onclick = () => {
    const over = [...state.overflow.entries()].filter(([, n]) => n).map(([num]) => num);
    const empty = [...state.results.values()].reduce((s, r) => s + r.slots.filter((x) => x.kind === 'placeholder' && !x.replaced).length, 0);
    const warn = [];
    if (empty) warn.push(`${empty} photo boxes are still empty (they will print as dashed boxes).`);
    if (over.length) warn.push(`Text doesn’t fit on page${over.length > 1 ? 's' : ''} ${over.join(', ')}.`);
    $('#printWarn').textContent = warn.join(' ');
    $('#printDialog').showModal();
  };
  $('#printCancel').onclick = () => $('#printDialog').close();
  $('#printGo').onclick = () => {
    $('#printDialog').close();
    const wasEditing = state.editing;
    if (wasEditing) setEditing(false);
    setTimeout(() => { window.print(); if (wasEditing) setEditing(true); }, 50);
  };
  $('#orphanKeep').onclick = () => $('#orphanDialog').close();
  $('#orphanDiscard').onclick = () => discardOrphans();
  $('#photobar').addEventListener('mouseenter', () => clearTimeout(bar.hideT));
  $('#photobar').addEventListener('mouseleave', () => scheduleHide());
  $('#pages').addEventListener('scroll', () => placePhotobar(), { passive: true });
  addEventListener('resize', () => placePhotobar());
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && bar.adjusting) stopAdjust(); });

  // Dropping a .zip anywhere opens it; stop the browser from navigating away on stray drops.
  addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const f = e.dataTransfer.files[0];
    if (f && /\.zip$/i.test(f.name)) openZip(f);
    else if (f) toast('To add a photo, drop it onto a photo box on a page.');
  });
}

init().catch((e) => toast(e.message, true));
