import { readZip, writeZip } from './zip.js';
import { normalizeDesignFiles, buildDesignModel } from './design.js';
import { renderPage, updateSlot, findOverflow, markOverflow, markRemote, pageKey, parsePos } from './page.js';
import { Sync, uploadFile, fileUrl } from './sync.js';

const $ = (s) => document.querySelector(s);
const MAX_PHOTO_PX = 2400;             // long edge; full-width A4 at 300 dpi is ~2480 px
const ZOOMS = [0.5, 0.6, 0.75, 0.9, 1, 1.25, 1.5];
const COLORS = ['#C0526A', '#3C7DC4', '#2F8F6B', '#B7791F', '#7B5CC2', '#C2410C', '#0E7490', '#A21CAF'];

const state = {
  me: null,
  sync: null,
  items: new Map(),     // shared items: key -> value
  design: null,         // { id, files:[...], title }
  model: null,          // { pages, fontHrefs }
  content: { photos: {}, texts: {} },
  results: new Map(),   // page num -> render result
  hosts: new Map(),
  overflow: new Map(),
  people: [],
  current: 1,
  dirtyPages: new Set(),  // pages to re-render once nobody here is typing on them
  busySlots: new Set(),
};

// ================================================================ start
async function boot() {
  wireUi();
  setZoom(Number(localStorage.getItem('yb-zoom')) || 0.75, false);
  const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({}));
  document.body.classList.remove('booting');
  if (me.problem) return showProblem(me.problem);
  if (!me.name) return showSignin();
  state.me = me.name;
  await startApp();
}

function showProblem(text) {
  $('#problemText').textContent = text;
  $('#problem').hidden = false;
  $('#app').hidden = true;
  $('#signin').hidden = true;
}

function showSignin() {
  $('#signin').hidden = false;
  $('#app').hidden = true;
  $('#nameInput').value = localStorage.getItem('yb-name') || '';
  ($('#nameInput').value ? $('#passInput') : $('#nameInput')).focus();
}

async function signIn(e) {
  e.preventDefault();
  const name = $('#nameInput').value.trim();
  const password = $('#passInput').value;
  $('#signinError').hidden = true;
  const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) }).catch(() => null);
  const data = res ? await res.json().catch(() => ({})) : { error: 'You seem to be offline.' };
  if (!res || !res.ok) {
    if (res && res.status === 503) return showProblem(data.error);
    $('#signinError').textContent = data.error || 'Could not sign in.';
    $('#signinError').hidden = false;
    return;
  }
  localStorage.setItem('yb-name', name);
  state.me = data.name;
  $('#signin').hidden = true;
  $('#passInput').value = '';
  await startApp();
}

async function startApp() {
  $('#app').hidden = false;
  $('#menuWho').innerHTML = '';
  $('#menuWho').append('Signed in as ', Object.assign(document.createElement('b'), { textContent: state.me }));
  state.sync = new Sync({
    onChanges: applyRemote,
    onPeople: setPeople,
    onStatus: setSaveState,
    onSignedOut: () => { toast('Please sign in again.'); showSignin(); },
    onProblem: showProblem,
  });
  try {
    const all = await state.sync.start();
    for (const c of all) setItem(c.key, c.v);
  } catch (e) {
    if (e.status !== 401 && e.status !== 503) toast(e.message, true);
    return;
  }
  rebuildContent();
  if (state.items.get('design')) await loadDesign(state.items.get('design'));
  else showEmpty(true);
}

// ================================================================ shared items
function setItem(key, v) {
  if (v == null) state.items.delete(key); else state.items.set(key, v);
}

function rebuildContent() {
  const content = { photos: {}, texts: {} };
  for (const [key, v] of state.items) applyToContent(content, key, v);
  state.content = content;
}

function parseKey(key) {
  if (key.startsWith('photo:')) {
    const slot = key.slice(6);
    return { kind: 'photo', slot, page: parseInt(slot.slice(1), 10) };
  }
  if (key.startsWith('text:')) {
    const rest = key.slice(5);
    const i = rest.indexOf(':');
    return { kind: 'text', pk: rest.slice(0, i), tkey: rest.slice(i + 1), page: parseInt(rest.slice(1, i), 10) };
  }
  return { kind: key };
}

function applyToContent(content, key, v) {
  const k = parseKey(key);
  if (k.kind === 'photo') { if (v == null) delete content.photos[k.slot]; else content.photos[k.slot] = v; }
  if (k.kind === 'text') {
    const t = (content.texts[k.pk] ||= {});
    if (v == null) delete t[k.tkey]; else t[k.tkey] = v;
    if (!Object.keys(t).length) delete content.texts[k.pk];
  }
}

/** Change made here: update locally right away, then save. */
function setShared(key, value) {
  setItem(key, value);
  applyToContent(state.content, key, value);
  state.sync.set(key, value);
}

/** Changes made by someone else. */
async function applyRemote(changes) {
  let designChange = null;
  const pages = new Set();
  for (const c of changes) {
    setItem(c.key, c.v);
    if (c.key === 'design') { designChange = c; continue; }
    applyToContent(state.content, c.key, c.v);
    const k = parseKey(c.key);
    if (k.kind === 'text') updateTextInPlace(k, c.v) || pages.add(k.page);
    else if (k.kind === 'photo') updatePhotoInPlace(k.slot, k.page) || pages.add(k.page);
  }
  if (designChange) {
    if (designChange.v && designChange.v.id !== state.design?.id) {
      toast(`${designChange.by || 'Someone'} uploaded a new layout.`);
      await loadDesign(designChange.v);
    }
    return;
  }
  for (const n of pages) refreshPage(n);
  updateAllStatus();
}

function updateTextInPlace(k, html) {
  const r = state.results.get(k.page);
  const t = r?.texts.find((x) => x.key === k.tkey);
  if (!t) return false;
  const host = state.hosts.get(k.page);
  if (host?.shadowRoot.activeElement === t.el) return true; // don't disturb someone typing here
  t.el.innerHTML = html ?? t.original;
  checkOverflow(k.page);
  return true;
}

function updatePhotoInPlace(slot, num) {
  const r = state.results.get(num);
  if (!r) return false;
  if (bar.slot?.key === slot) hidePhotobar(true);
  const ok = updateSlot(r, slot, state.content.photos[slot], { photoUrl });
  if (ok) checkOverflow(num);
  return ok;
}

/** Re-render a page, unless this person is typing on it right now (then do it when they leave the box). */
function refreshPage(num) {
  if (!state.hosts.has(num)) return;
  const host = state.hosts.get(num);
  if (host.shadowRoot?.activeElement) { state.dirtyPages.add(num); return; }
  state.dirtyPages.delete(num);
  if (bar.slot?.page.num === num) hidePhotobar(true);
  renderOne(num);
}

// ================================================================ layout (design)
async function loadDesign(meta) {
  try {
    const files = new Set(meta.files);
    const model = await buildDesignModel({
      paths: meta.files,
      text: async (p) => {
        const r = await fetch(fileUrl(`design/${meta.id}/${p}`));
        if (!r.ok) throw new Error(`Could not load ${p} from the layout (${r.status}).`);
        return r.text();
      },
    });
    state.design = { ...meta, has: files };
    state.model = model;
  } catch (e) {
    toast(e.message, true);
    showEmpty(true);
    return;
  }
  for (const href of state.model.fontHrefs) {
    const abs = new URL(href, location.href).href;
    if (![...document.querySelectorAll('link[data-yb-font]')].some((l) => l.href === abs)) {
      document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'stylesheet', href, crossOrigin: 'anonymous' })).dataset.ybFont = '';
    }
  }
  $('#docTitle').textContent = meta.title || '';
  document.title = meta.title ? `${meta.title} · Yearbook` : 'Yearbook';
  showEmpty(false);
  if (innerWidth < 980 && $('#canvas').clientWidth < 794 * state.zoom + 48) fitWidth();
  renderAll();
  if (state.model.missing.length) toast(`Some pages listed in layout.json are missing: ${state.model.missing.join(', ')}`, true);
  await document.fonts.ready;
  for (const n of state.results.keys()) checkOverflow(n);
  updateChecklist();
}

function showEmpty(on) {
  $('#emptyState').hidden = !on;
  $('#dock').hidden = on;
  $('#exportBtn').disabled = on;
  if (on) { $('#pages').innerHTML = ''; $('#pageNav').innerHTML = ''; $('#checklist').innerHTML = ''; state.model = null; state.results.clear(); state.hosts.clear(); }
}

const designUrl = (path) => (state.design?.has.has(path) ? fileUrl(`design/${state.design.id}/${path}`) : null);
const photoUrl = (id) => fileUrl(`photos/${id}.jpg`);

// ================================================================ rendering
function renderAll() {
  const main = $('#pages');
  main.innerHTML = '';
  state.hosts.clear();
  state.results.clear();
  state.overflow.clear();
  for (const page of state.model.pages) {
    const wrap = document.createElement('section');
    wrap.className = 'page-wrap';
    wrap.id = 'page-' + page.num;
    const meta = document.createElement('div');
    meta.className = 'page-meta';
    const name = document.createElement('span');
    name.className = 'name';
    name.append(Object.assign(document.createElement('b'), { textContent: page.num }), page.title);
    const info = document.createElement('span');
    info.className = 'info';
    meta.append(name, info);
    const host = document.createElement('div');
    host.className = 'page-host';
    wrap.append(meta, host);
    main.appendChild(wrap);
    state.hosts.set(page.num, host);
  }
  for (const page of state.model.pages) renderOne(page.num);
  buildNav();
  watchCurrentPage();
  updateAllStatus();
}

function renderOne(num) {
  const page = state.model.pages.find((p) => p.num === num);
  const host = state.hosts.get(num);
  if (!page || !host) return;
  host.classList.add('editing');
  const result = renderPage(host, page, {
    content: state.content,
    designUrl,
    photoUrl,
    bindSlot,
    onText: (n, key, html) => {
      setShared(`text:${pageKey(n)}:${key}`, html);
      clearTimeout(renderOne.ot);
      renderOne.ot = setTimeout(() => checkOverflow(n), 250);
    },
    onFocus: (n, key) => {
      state.sync.setPresence({ page: n, focus: key });
      if (!key) setTimeout(() => { if (state.dirtyPages.has(n)) refreshPage(n); }, 50);
    },
    onMigrate: (from, to, rec) => { setShared('photo:' + from, null); setShared('photo:' + to, rec); },
  });
  state.results.set(num, result);
  for (const s of result.slots) if (state.busySlots.has(s.key)) s.el.classList.add('yb-busy');
  checkOverflow(num);
  showRemoteMarks(num);
}

function checkOverflow(num) {
  const r = state.results.get(num);
  if (!r) return;
  const bad = findOverflow(r);
  markOverflow(bad);
  const before = state.overflow.get(num) || 0;
  state.overflow.set(num, bad.length);
  if (before !== bad.length) updateStatus(num);
}

// ================================================================ navigation & status
function buildNav() {
  const nav = $('#pageNav');
  nav.innerHTML = '';
  let section = null;
  let group;
  for (const page of state.model.pages) {
    if (page.section !== section) {
      section = page.section;
      group = document.createElement('div');
      group.className = 'nav-section';
      group.appendChild(Object.assign(document.createElement('h3'), { textContent: section }));
      nav.appendChild(group);
    }
    const b = document.createElement('button');
    b.className = 'nav-item';
    b.dataset.num = page.num;
    b.innerHTML = '<span class="n"></span><span class="t"></span><span class="marks"></span>';
    b.querySelector('.n').textContent = page.num;
    const short = page.title.startsWith(page.section + ', ') ? page.title.slice(page.section.length + 2) : page.title;
    b.querySelector('.t').textContent = short.charAt(0).toUpperCase() + short.slice(1);
    b.title = page.title;
    b.onclick = () => { goTo(page.num); document.body.classList.remove('nav-open'); };
    group.appendChild(b);
  }
}

function goTo(num, smooth = true) {
  const el = document.getElementById('page-' + num);
  if (!el) return;
  const canvas = $('#canvas');
  canvas.scrollTo({ top: el.offsetTop - 20, behavior: smooth ? 'smooth' : 'auto' });
}

function watchCurrentPage() {
  const canvas = $('#canvas');
  const update = () => {
    const mid = canvas.scrollTop + canvas.clientHeight * 0.35;
    let cur = state.model?.pages[0]?.num || 1;
    for (const p of state.model?.pages || []) {
      const el = document.getElementById('page-' + p.num);
      if (el && el.offsetTop <= mid) cur = p.num;
    }
    if (cur === state.current && canvas.dataset.init) return;
    canvas.dataset.init = '1';
    state.current = cur;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('current', Number(b.dataset.num) === cur));
    const idx = state.model.pages.findIndex((p) => p.num === cur);
    $('#dockPage').textContent = `${cur} / ${state.model.pages.length}`;
    $('#prevBtn').disabled = idx <= 0;
    $('#nextBtn').disabled = idx >= state.model.pages.length - 1;
    document.querySelector('.nav-item.current')?.scrollIntoView({ block: 'nearest' });
    state.sync.setPresence({ page: cur, focus: state.sync.presence.focus });
  };
  canvas.onscroll = () => { cancelAnimationFrame(update.f); update.f = requestAnimationFrame(update); placePhotobar(); };
  update();
}

function step(dir) {
  const pages = state.model?.pages || [];
  const idx = pages.findIndex((p) => p.num === state.current);
  const next = pages[Math.max(0, Math.min(pages.length - 1, idx + dir))];
  if (next) goTo(next.num);
}

function pageStatus(num) {
  const r = state.results.get(num);
  return {
    empty: r ? r.slots.filter((s) => s.kind === 'placeholder' && !s.replaced).length : 0,
    overflow: state.overflow.get(num) || 0,
    viewers: state.people.filter((p) => p.page === num),
  };
}

function updateStatus(num) {
  const st = pageStatus(num);
  const navItem = document.querySelector(`.nav-item[data-num="${num}"] .marks`);
  if (navItem) {
    navItem.innerHTML = '';
    for (const p of st.viewers.slice(0, 2)) navItem.appendChild(avatar(p.name, 'mini-avatar'));
    if (st.overflow) navItem.appendChild(Object.assign(document.createElement('span'), { className: 'dot orange', title: 'Text doesn’t fit' }));
    if (st.empty) navItem.appendChild(Object.assign(document.createElement('span'), { className: 'dot amber', title: `${st.empty} empty photo box${st.empty > 1 ? 'es' : ''}` }));
  }
  const info = document.querySelector(`#page-${num} .page-meta .info`);
  if (info) {
    info.innerHTML = '';
    for (const p of st.viewers) {
      const v = document.createElement('span');
      v.className = 'viewer';
      v.append(avatar(p.name, 'mini-avatar'), p.name);
      info.appendChild(v);
    }
    if (st.overflow) info.appendChild(Object.assign(document.createElement('span'), { className: 'tag orange', textContent: 'Text doesn’t fit' }));
    if (st.empty) info.appendChild(Object.assign(document.createElement('span'), { className: 'tag amber', textContent: `${st.empty} photo${st.empty > 1 ? 's' : ''} to add` }));
  }
  updateChecklist();
}

function updateAllStatus() {
  for (const n of state.results.keys()) updateStatus(n);
}

function updateChecklist() {
  cancelAnimationFrame(updateChecklist.f);
  updateChecklist.f = requestAnimationFrame(drawChecklist);
}

function drawChecklist() {
  const box = $('#checklist');
  if (!state.model) { box.innerHTML = ''; return; }
  let empty = 0;
  const emptyPages = [];
  const overPages = [];
  for (const [n, r] of state.results) {
    const e = r.slots.filter((s) => s.kind === 'placeholder' && !s.replaced).length;
    if (e) { empty += e; emptyPages.push(n); }
    if (state.overflow.get(n)) overPages.push(n);
  }
  box.innerHTML = '';
  const pill = (cls, text, pages, title) => {
    const b = document.createElement('button');
    b.className = 'pill ' + cls;
    b.innerHTML = '<i></i>';
    b.append(text);
    b.title = title || '';
    if (pages) b.onclick = () => goTo(pages.find((p) => p > state.current) ?? pages[0]);
    box.appendChild(b);
  };
  if (empty) pill('amber', `${empty} photo${empty > 1 ? 's' : ''} to add`, emptyPages, 'Go to the next page with an empty photo box');
  else pill('green', 'All photo boxes filled');
  if (overPages.length) pill('orange', `Text doesn’t fit on ${overPages.length} page${overPages.length > 1 ? 's' : ''}`, overPages, 'Go to the next page where text doesn’t fit');
  const { photos, texts } = findOrphans();
  const n = photos.length + texts.length;
  if (n) {
    pill('amber', `${n} left over from the old layout`, null, 'Review changes that have no place in this layout');
    box.lastChild.onclick = showOrphans;
  }
}

// ================================================================ people
const colorFor = (name) => COLORS[[...String(name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const initials = (name) => String(name).trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || '?';

function avatar(name, cls = 'avatar') {
  const a = document.createElement('span');
  a.className = cls;
  a.style.background = colorFor(name);
  a.textContent = initials(name);
  a.title = name;
  return a;
}

function setPeople(people) {
  // one entry per person (they may have several tabs)
  const seen = new Map();
  for (const p of people) if (!seen.has(p.name) || p.at > seen.get(p.name).at) seen.set(p.name, p);
  const list = [...seen.values()];
  const sig = JSON.stringify(list.map((p) => [p.name, p.page, p.focus]));
  if (sig === state.peopleSig) return;
  const prevPages = new Set(state.people.map((p) => p.page));
  state.peopleSig = sig;
  state.people = list;
  const box = $('#people');
  box.innerHTML = '';
  for (const p of list.slice(0, 5)) {
    const a = avatar(p.name);
    a.title = `${p.name}${p.page ? ` · page ${p.page}` : ''}`;
    a.style.cursor = 'pointer';
    a.onclick = () => p.page && goTo(p.page);
    box.appendChild(a);
  }
  const pages = new Set([...prevPages, ...list.map((p) => p.page)]);
  for (const n of pages) if (n) { updateStatus(n); showRemoteMarks(n); }
}

function showRemoteMarks(num) {
  const r = state.results.get(num);
  if (!r) return;
  markRemote(r, state.people.filter((p) => p.page === num && p.focus).map((p) => ({ key: p.focus, name: p.name, color: colorFor(p.name) })));
}

function setSaveState(s) {
  const el = $('#saveState');
  el.className = 'save-state ' + s;
  el.querySelector('span').textContent = s === 'saving' ? 'Saving…' : s === 'offline' ? 'Offline · will retry' : 'All changes saved';
}

// ================================================================ photos
async function processImage(file) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch {
    try { bmp = await createImageBitmap(file); }
    catch { throw new Error(`“${file.name}” couldn’t be opened. Please use a JPG or PNG (iPhone HEIC photos: save as JPG first).`); }
  }
  const s = Math.min(1, MAX_PHOTO_PX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  let quality = 0.9;
  let blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
  while (blob && blob.size > 3.8 * 1024 * 1024 && quality > 0.5) {
    quality -= 0.1;
    blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
  }
  if (!blob) throw new Error('The photo could not be processed.');
  return { blob, aspect: w / h, w };
}

async function setPhoto(slot, file) {
  if (!file) return;
  if (!file.type.startsWith('image/') && !/\.(jpe?g|png|webp|gif|heic|heif)$/i.test(file.name)) return toast('Please choose a photo (JPG or PNG).', true);
  const key = slot.key;
  state.busySlots.add(key);
  slot.el.classList.add('yb-busy');
  hidePhotobar(true);
  toast('Uploading photo…');
  try {
    const { blob, aspect, w } = await processImage(file);
    const id = crypto.randomUUID();
    await uploadFile(`photos/${id}.jpg`, blob);
    setShared('photo:' + key, { id, aspect, name: file.name.slice(0, 120) });
    toast(w < 1200 ? `Photo added. It’s quite small (${w}px wide), so it may look soft in print.` : 'Photo added.');
  } catch (e) {
    toast(e.message, true);
  } finally {
    state.busySlots.delete(key);
    slot.el.classList.remove('yb-busy');
    updatePhotoInPlace(key, slot.page.num) || refreshPage(slot.page.num);
    updateStatus(slot.page.num);
  }
}

function resetSlot(slot) {
  setShared('photo:' + slot.key, null);
  hidePhotobar(true);
  updatePhotoInPlace(slot.key, slot.page.num) || refreshPage(slot.page.num);
  updateStatus(slot.page.num);
}

// ---- photo toolbar
const bar = { slot: null, hideT: 0, adjusting: null };
const ICONS = {
  add: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  replace: '<svg viewBox="0 0 24 24"><path d="M4 7h11l-3-3M20 17H9l3 3"/></svg>',
  move: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M12 3l-3 3m3-3l3 3M12 21l-3-3m3 3l3-3M3 12l3-3m-3 3l3 3M21 12l-3-3m3 3l-3 3"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

function bindSlot(slot) {
  const el = slot.el;
  el.addEventListener('mouseenter', () => showPhotobar(slot));
  el.addEventListener('mouseleave', () => scheduleHide());
  el.addEventListener('click', (e) => {
    if (bar.adjusting) return;
    e.preventDefault();
    if (slot.kind === 'placeholder' && !slot.replaced) pickPhoto(slot);
    else showPhotobar(slot);
  });
  el.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault(); e.stopPropagation();
    el.classList.add('yb-drop');
  });
  el.addEventListener('dragleave', () => el.classList.remove('yb-drop'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('yb-drop');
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
  if (state.busySlots.has(slot.key)) return;
  clearTimeout(bar.hideT);
  bar.slot = slot;
  const pb = $('#photobar');
  pb.innerHTML = '';
  const btn = (icon, text, fn, cls) => {
    const b = document.createElement('button');
    b.innerHTML = ICONS[icon];
    b.append(text);
    if (cls) b.className = cls;
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    pb.appendChild(b);
  };
  if (bar.adjusting === slot) {
    pb.appendChild(Object.assign(document.createElement('span'), { className: 'hint', textContent: 'Drag the photo to choose what shows' }));
    btn('check', 'Done', () => stopAdjust(), 'primary');
  } else if (slot.kind === 'placeholder' && !slot.replaced) {
    btn('add', 'Add photo', () => pickPhoto(slot), 'primary');
  } else {
    btn('replace', 'Replace', () => pickPhoto(slot));
    if (canAdjust(slot)) btn('move', 'Reposition', () => startAdjust(slot));
    if (slot.changed) btn('undo', slot.kind === 'placeholder' ? 'Remove' : 'Undo', () => resetSlot(slot));
  }
  pb.hidden = false;
  placePhotobar();
}

function canAdjust(slot) {
  const img = slot.img;
  if (!img) return false;
  if (!img.naturalWidth) return true;
  const r = img.getBoundingClientRect();
  return Math.abs(r.width / r.height - img.naturalWidth / img.naturalHeight) > 0.02;
}

function placePhotobar() {
  const pb = $('#photobar');
  if (pb.hidden || !bar.slot) return;
  const r = bar.slot.el.getBoundingClientRect();
  if (r.bottom < 70 || r.top > innerHeight) return hidePhotobar(true);
  pb.style.top = Math.max(70, Math.min(innerHeight - 60, r.bottom - pb.offsetHeight - 12)) + 'px';
  pb.style.left = Math.max(8, Math.min(innerWidth - pb.offsetWidth - 8, r.left + r.width / 2 - pb.offsetWidth / 2)) + 'px';
}

function scheduleHide() {
  if (bar.adjusting) return;
  clearTimeout(bar.hideT);
  bar.hideT = setTimeout(() => hidePhotobar(), 300);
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
  state.sync.setPresence({ page: slot.page.num, focus: 'photo:' + slot.key });
  showPhotobar(slot);
}

function stopAdjust(silent) {
  const s = bar.adjusting;
  if (!s) return;
  bar.adjusting = null;
  s.el.classList.remove('yb-adjust');
  state.sync.setPresence({ page: s.page.num, focus: null });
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
    const rec = { ...(state.content.photos[slot.key] || {}), pos: { x: +pos.x.toFixed(1), y: +pos.y.toFixed(1) } };
    setShared('photo:' + slot.key, rec);
    slot.changed = true;
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
}

// ================================================================ layout upload, backup, restore
function progress(title, done, total) {
  const d = $('#progressDialog');
  if (done == null) { if (d.open) d.close(); return; }
  $('#progressTitle').textContent = title;
  $('#progressText').textContent = `${done} of ${total}`;
  $('#progressBar').style.width = (total ? (100 * done) / total : 0) + '%';
  if (!d.open) d.showModal();
}

async function uploadAll(entries, title) {
  let done = 0;
  progress(title, 0, entries.length);
  const queue = [...entries];
  const worker = async () => {
    while (queue.length) {
      const [p, blob] = queue.shift();
      let tries = 0;
      for (;;) {
        try { await uploadFile(p, blob); break; }
        catch (e) { if (++tries >= 3) throw e; await new Promise((r) => setTimeout(r, 800 * tries)); }
      }
      progress(title, ++done, entries.length);
    }
  };
  try { await Promise.all([1, 2, 3, 4].map(worker)); }
  finally { progress(); }
}

async function openZipFile(file) {
  if (!file) return;
  try {
    const files = await readZip(file);
    if (files.has('content.json') && [...files.keys()].some((k) => k.startsWith('design/'))) await restoreBackup(files);
    else await uploadLayout(files, file.name);
  } catch (e) {
    progress();
    toast(e.message, true);
  }
}

async function uploadLayout(raw, name) {
  const files = normalizeDesignFiles(raw);
  // check it reads before anyone else sees it
  await buildDesignModel({ paths: [...files.keys()], text: (p) => files.get(p).text() });
  for (const [p, b] of files) if (b.size > 4.3 * 1024 * 1024) throw new Error(`“${p}” is larger than 4 MB. Please make it smaller and upload again.`);
  if (state.design && !confirm('Replace the current layout for everyone? All photos and text edits are kept and moved onto the new layout.')) return;
  const id = crypto.randomUUID();
  await uploadAll([...files].map(([p, b]) => [`design/${id}/${p}`, b]), 'Uploading layout…');
  const folder = [...raw.keys()].find((k) => /(^|\/)layout\.json$/.test(k))?.split('/').slice(-2, -1)[0];
  const title = prettyTitle(folder || name);
  const meta = { id, files: [...files.keys()], title };
  setShared('design', meta);
  await loadDesign(meta);
  toast('Layout ready. Everyone signed in will see it.');
}

function prettyTitle(name) {
  return String(name || '').replace(/\.zip$/i, '').replace(/^[0-9a-f]{6,}[-_ ]/i, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim().slice(0, 60);
}

async function downloadBackup() {
  if (!state.design) return toast('There is nothing to back up yet.', true);
  try {
    const items = Object.fromEntries(state.items);
    const photoIds = new Set(Object.values(state.content.photos).map((p) => p.id).filter(Boolean));
    const fetches = [...state.design.files.map((p) => [`design/${p}`, `design/${state.design.id}/${p}`]), ...[...photoIds].map((id) => [`photos/${id}.jpg`, `photos/${id}.jpg`])];
    const entries = [
      { name: 'README.txt', blob: new Blob(['Yearbook backup. Restore it in the Yearbook tool with “Restore from a backup”.\n']) },
      { name: 'content.json', blob: new Blob([JSON.stringify({ version: 2, design: state.design.title, items }, null, 1)], { type: 'application/json' }) },
    ];
    let done = 0;
    progress('Preparing backup…', 0, fetches.length);
    for (const [name, src] of fetches) {
      const r = await fetch(fileUrl(src));
      if (r.ok) entries.push({ name, blob: await r.blob() });
      progress('Preparing backup…', ++done, fetches.length);
    }
    progress();
    const zip = await writeZip(entries);
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(zip), download: `yearbook-backup-${new Date().toISOString().slice(0, 10)}.zip` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(`Backup downloaded (${(zip.size / 1048576).toFixed(1)} MB).`);
  } catch (e) { progress(); toast(e.message, true); }
}

async function restoreBackup(files) {
  const content = JSON.parse(await files.get('content.json').text());
  // version 2: { items } · version 1 (single-computer tool): { photos, texts }
  let items = content.items;
  if (!items && content.photos && content.texts) {
    items = {};
    for (const [slot, v] of Object.entries(content.photos)) items['photo:' + slot] = v;
    for (const [pk, map] of Object.entries(content.texts)) for (const [k, v] of Object.entries(map)) items[`text:${pk}:${k}`] = v;
  }
  if (!items) throw new Error('This backup file could not be read.');
  if (!confirm('Restore this backup for everyone? It replaces the current layout, and every photo and text edit in the backup is put back.')) return;
  const design = new Map();
  for (const [k, v] of files) if (k.startsWith('design/')) design.set(k.slice(7), v);
  const layout = normalizeDesignFiles(design);
  const id = crypto.randomUUID();
  const uploads = [...layout].map(([p, b]) => [`design/${id}/${p}`, b]);
  for (const [k, v] of files) if (/^photos\/[a-zA-Z0-9-]{8,64}\.jpg$/.test(k)) uploads.push([k, v]);
  await uploadAll(uploads, 'Restoring backup…');
  // clear what the backup doesn't have, then put back what it has
  const keys = new Set(Object.keys(items).filter((k) => k !== 'design'));
  for (const k of state.items.keys()) if (k !== 'design' && !keys.has(k)) setShared(k, null);
  for (const k of keys) setShared(k, items[k]);
  const meta = { id, files: [...layout.keys()], title: content.design || items.design?.title || 'Restored backup' };
  setShared('design', meta);
  rebuildContent();
  await loadDesign(meta);
  toast('Backup restored.');
}

// ================================================================ left-over changes after a layout change
function findOrphans() {
  const slotKeys = new Set();
  const textKeys = {};
  for (const [num, r] of state.results) {
    r.slots.forEach((x) => slotKeys.add(x.key));
    textKeys[pageKey(num)] = new Set(r.texts.map((t) => t.key));
  }
  const photos = Object.keys(state.content.photos).filter((k) => !slotKeys.has(k));
  const texts = [];
  for (const [pk, map] of Object.entries(state.content.texts)) for (const key of Object.keys(map)) if (!textKeys[pk]?.has(key)) texts.push({ pk, key });
  return { photos, texts };
}

function showOrphans() {
  const { photos, texts } = findOrphans();
  const list = $('#orphanList');
  list.innerHTML = '';
  for (const k of photos) {
    const rec = state.content.photos[k];
    const item = document.createElement('div');
    item.className = 'item';
    if (rec.id) item.appendChild(Object.assign(document.createElement('img'), { src: photoUrl(rec.id) }));
    item.appendChild(Object.assign(document.createElement('div'), { textContent: `Photo for ${k}${rec.name ? ` (${rec.name})` : ''}` }));
    list.appendChild(item);
  }
  for (const { pk, key } of texts) {
    const tmp = document.createElement('div');
    tmp.innerHTML = state.content.texts[pk][key];
    const item = document.createElement('div');
    item.className = 'item';
    item.appendChild(Object.assign(document.createElement('div'), { className: 'text', textContent: `Page ${parseInt(pk.slice(1), 10)}: ${tmp.textContent}` }));
    list.appendChild(item);
  }
  $('#orphanDialog').showModal();
}

function discardOrphans() {
  const { photos, texts } = findOrphans();
  for (const k of photos) setShared('photo:' + k, null);
  for (const { pk, key } of texts) setShared(`text:${pk}:${key}`, null);
  $('#orphanDialog').close();
  updateChecklist();
}

// ================================================================ misc UI
function setZoom(z, keepPage = true) {
  const page = state.current;
  state.zoom = z;
  document.documentElement.style.setProperty('--zoom', z);
  localStorage.setItem('yb-zoom', z);
  $('#zoomLabel').textContent = Math.round(z * 100) + '%';
  hidePhotobar(true);
  if (keepPage && state.model) goTo(page, false);
}

function zoomStep(dir) {
  const z = Number(getComputedStyle(document.documentElement).getPropertyValue('--zoom')) || 0.75;
  const i = ZOOMS.findIndex((v) => v >= z - 0.001);
  setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (i < 0 ? ZOOMS.length - 1 : i) + dir))]);
}

function fitWidth() {
  const w = $('#canvas').clientWidth - (innerWidth < 980 ? 24 : 64);
  setZoom(Math.max(0.3, Math.min(1.5, Math.floor((w / 794) * 20) / 20)));
}

function toast(msg, error) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (error ? ' error' : '');
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), error ? 7000 : 3200);
}

function openExport() {
  const empty = [...state.results.values()].reduce((s, r) => s + r.slots.filter((x) => x.kind === 'placeholder' && !x.replaced).length, 0);
  const over = [...state.overflow.entries()].filter(([, n]) => n).map(([n]) => n);
  const warn = [];
  if (empty) warn.push(`${empty} photo box${empty > 1 ? 'es are' : ' is'} still empty and will print as placeholders.`);
  if (over.length) warn.push(`Text doesn’t fit on page${over.length > 1 ? 's' : ''} ${over.join(', ')}.`);
  $('#exportWarn').textContent = warn.join(' ');
  $('#exportWarn').hidden = !warn.length;
  $('#exportDialog').showModal();
}

async function signOut() {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
}

function doAction(act) {
  $('#menu').hidden = true;
  if (act === 'layout' || act === 'restore') { $('#zipInput').value = ''; $('#zipInput').click(); }
  if (act === 'layout-folder') { $('#folderInput').value = ''; $('#folderInput').click(); }
  if (act === 'backup') downloadBackup();
  if (act === 'signout') signOut();
}

function wireUi() {
  $('#signinForm').addEventListener('submit', signIn);
  document.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => doAction(b.dataset.act)));
  $('#menuBtn').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) $('#menu').hidden = true; });
  $('#sidebarToggle').onclick = (e) => { e.stopPropagation(); document.body.classList.toggle('nav-open'); };
  $('#canvas').addEventListener('click', () => document.body.classList.remove('nav-open'));
  $('#zipInput').onchange = () => openZipFile($('#zipInput').files[0]);
  $('#folderInput').onchange = async () => {
    const files = new Map();
    for (const f of $('#folderInput').files) files.set(f.webkitRelativePath || f.name, f);
    if (!files.size) return;
    try { await uploadLayout(files, [...files.keys()][0].split('/')[0]); } catch (e) { progress(); toast(e.message, true); }
  };
  $('#prevBtn').onclick = () => step(-1);
  $('#nextBtn').onclick = () => step(1);
  $('#zoomIn').onclick = () => zoomStep(1);
  $('#zoomOut').onclick = () => zoomStep(-1);
  $('#zoomLabel').onclick = fitWidth;
  $('#exportBtn').onclick = openExport;
  $('#exportCancel').onclick = () => $('#exportDialog').close();
  $('#exportGo').onclick = () => {
    $('#exportDialog').close();
    hidePhotobar(true);
    state.hosts.forEach((h) => h.classList.remove('editing'));
    setTimeout(() => { window.print(); state.hosts.forEach((h) => h.classList.add('editing')); }, 60);
  };
  $('#orphanKeep').onclick = () => $('#orphanDialog').close();
  $('#orphanDiscard').onclick = discardOrphans;
  $('#photobar').addEventListener('mouseenter', () => clearTimeout(bar.hideT));
  $('#photobar').addEventListener('mouseleave', scheduleHide);
  addEventListener('resize', placePhotobar);
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if (bar.adjusting) stopAdjust(); $('#menu').hidden = true; document.body.classList.remove('nav-open'); }
    const typing = e.composedPath().some((n) => n.isContentEditable || n.tagName === 'INPUT');
    if (!typing && state.model && (e.key === 'ArrowDown' || e.key === 'PageDown') && e.altKey) { e.preventDefault(); step(1); }
    if (!typing && state.model && (e.key === 'ArrowUp' || e.key === 'PageUp') && e.altKey) { e.preventDefault(); step(-1); }
  });
  addEventListener('dragover', (e) => { e.preventDefault(); if (!$('#emptyState').hidden) document.body.classList.add('dragging'); });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const f = e.dataTransfer.files[0];
    if (!f || $('#app').hidden) return;
    if (/\.zip$/i.test(f.name)) openZipFile(f);
    else toast('To add a photo, drop it onto a photo on the page.');
  });
}

boot();
