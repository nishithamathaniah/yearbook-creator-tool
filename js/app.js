import { readZip, writeZip } from './zip.js';
import { normalizeDesignFiles, buildDesignModel } from './design.js';
import { renderPage, updateSlot, findOverflow, markOverflow, markRemote, pageKey, parsePos } from './page.js';
import { Sync, uploadFile, fileUrl } from './sync.js';
import { mountLayers, paintSelection, editText, focusNote, elementPath, elementAt, pageRectOf, screenRect, hostBox, newId, PAGE_W, PAGE_H } from './layers.js';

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
  layers: new Map(),      // page key -> { el, ink, note, hide }: things drawn over the design
  selection: null,        // { page, kind: 'el'|'design'|'text', id|path|tkey }
  mode: { mode: 'edit', tool: 'pen', color: '#1F1D1A', finger: false },
  interacting: new Set(), // pages where this person is dragging, drawing or typing in a layer
  layersDirty: new Set(),
  history: { undo: [], redo: [] },
  showNotes: localStorage.getItem('yb-show-notes') !== '0',
};
const LAYER_KINDS = new Set(['el', 'ink', 'note', 'hide']);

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
  const k = parseKey(key);
  if (LAYER_KINDS.has(k.kind)) {
    const m = layerData(k.pk)[k.kind];
    if (v == null) m.delete(k.id); else m.set(k.id, v);
  }
}

function layerData(pk) {
  let L = state.layers.get(pk);
  if (!L) state.layers.set(pk, (L = { el: new Map(), ink: new Map(), note: new Map(), hide: new Map() }));
  return L;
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
  const m = /^(el|ink|note|hide):(p\d+):(.+)$/.exec(key);
  if (m) return { kind: m[1], pk: m[2], id: m[3], page: parseInt(m[2].slice(1), 10) };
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

/**
 * A change made here that can be undone. changes: [[key, value]], value null = remove.
 * Text typed into the design is left to the browser's own undo.
 */
function commit(changes, { record = true, before: given } = {}) {
  const entry = [];
  for (const [k, v] of changes) {
    const cur = state.items.has(k) ? state.items.get(k) : null;
    // `given` lets an edit that was saved bit by bit while typing become one undo step
    const before = given && k in given ? given[k] : cur;
    const same = JSON.stringify(cur) === JSON.stringify(v ?? null);
    if (same && JSON.stringify(before) === JSON.stringify(v ?? null)) continue;
    entry.push({ k, before, after: v ?? null });
    if (!same) setShared(k, v ?? null);
  }
  if (!entry.length) return;
  if (record) {
    state.history.undo.push(entry);
    if (state.history.undo.length > 200) state.history.undo.shift();
    state.history.redo = [];
  }
  afterChange(entry.map((e) => e.k));
}

function undo() {
  const e = state.history.undo.pop();
  if (!e) return toast('Nothing to undo.');
  for (const x of [...e].reverse()) setShared(x.k, x.before);
  state.history.redo.push(e);
  afterChange(e.map((x) => x.k));
}

function redo() {
  const e = state.history.redo.pop();
  if (!e) return;
  for (const x of e) setShared(x.k, x.after);
  state.history.undo.push(e);
  afterChange(e.map((x) => x.k));
}

/** Bring the pages up to date after keys changed (here, by undo, or by someone else). */
function afterChange(keys) {
  const pages = new Set();
  const layerPages = new Set();
  for (const key of keys) {
    const k = parseKey(key);
    if (k.kind === 'photo') updatePhotoInPlace(k.slot, k.page) || pages.add(k.page);
    else if (k.kind === 'text') updateTextInPlace(k, state.items.get(key)) || pages.add(k.page);
    else if (LAYER_KINDS.has(k.kind)) layerPages.add(k.page);
  }
  for (const n of pages) refreshPage(n);
  for (const n of layerPages) if (!pages.has(n)) remountLayers(n);
  for (const n of new Set([...pages, ...layerPages])) updateStatus(n);
  updateNotesUi();
  updateUndoUi();
  if (state.selection && !selectionExists(state.selection)) select(null);
  else showElbar();
}

/** Changes made by someone else. */
async function applyRemote(changes) {
  let designChange = null;
  const pages = new Set();
  const layerPages = new Set();
  for (const c of changes) {
    setItem(c.key, c.v);
    if (c.key === 'design') { designChange = c; continue; }
    applyToContent(state.content, c.key, c.v);
    const k = parseKey(c.key);
    if (k.kind === 'text') updateTextInPlace(k, c.v) || pages.add(k.page);
    else if (k.kind === 'photo') updatePhotoInPlace(k.slot, k.page) || pages.add(k.page);
    else if (LAYER_KINDS.has(k.kind)) layerPages.add(k.page);
  }
  if (designChange) {
    if (designChange.v && designChange.v.id !== state.design?.id) {
      toast(`${designChange.by || 'Someone'} uploaded a new layout.`);
      await loadDesign(designChange.v);
    }
    return;
  }
  for (const n of pages) refreshPage(n);
  for (const n of layerPages) if (!pages.has(n)) remountLayers(n);
  updateAllStatus();
  updateNotesUi();
  if (state.selection && !selectionExists(state.selection)) select(null);
  else showElbar();
}

function remountLayers(num) {
  const host = state.hosts.get(num);
  if (!host || !state.results.has(num)) return;
  if (state.interacting.has(num)) { state.layersDirty.add(num); return; }
  state.layersDirty.delete(num);
  mountLayers(host, num, layerData(pageKey(num)), layerCtx);
}

const layerCtx = {
  mode: () => state.mode,
  selected: () => state.selection,
  select: (s) => select(s),
  commit: (changes, opts) => commit(changes, opts),
  setInteracting: (num, on) => {
    if (on) { state.interacting.add(num); return; }
    state.interacting.delete(num);
    if (state.dirtyPages.has(num)) setTimeout(() => refreshPage(num), 30);
    else if (state.layersDirty.has(num)) remountLayers(num);
  },
  addNote: (num, p) => addNote(num, p),
  onMove: () => placeElbar(),
  get me() { return state.me; },
  photoUrl: (id) => photoUrl(id),
};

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
  if (host.shadowRoot?.activeElement || state.interacting.has(num)) { state.dirtyPages.add(num); return; }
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
  updateNotesUi();
  updateUndoUi();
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
      if (key) select({ page: n, kind: 'text', tkey: key.slice(5) });
      else setTimeout(() => {
        if (state.selection?.kind === 'text' && !state.hosts.get(n)?.shadowRoot.activeElement) select(null);
        if (state.dirtyPages.has(n)) refreshPage(n);
      }, 50);
    },
    onMigrate: (from, to, rec) => { setShared('photo:' + from, null); setShared('photo:' + to, rec); },
  });
  state.results.set(num, result);
  host.classList.toggle('notes-mode', state.mode.mode === 'notes');
  host.classList.toggle('finger', state.mode.finger);
  host.classList.toggle('notes-hidden', !state.showNotes);
  state.layersDirty.delete(num);
  mountLayers(host, num, layerData(pageKey(num)), layerCtx);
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
  canvas.onscroll = () => { cancelAnimationFrame(update.f); update.f = requestAnimationFrame(update); placePhotobar(); placeElbar(); };
  update();
}

function step(dir) {
  const pages = state.model?.pages || [];
  const idx = pages.findIndex((p) => p.num === state.current);
  const next = pages[Math.max(0, Math.min(pages.length - 1, idx + dir))];
  if (next) goTo(next.num);
}

const emptySlots = (r) => (r ? r.slots.filter((s) => ((s.kind === 'placeholder' && !s.replaced) || s.removed) && !s.el.closest('[data-yb-hidden]')) : []);

function pageStatus(num) {
  const r = state.results.get(num);
  const L = state.layers.get(pageKey(num));
  return {
    empty: emptySlots(r).length,
    notes: L ? [...L.note.values()].filter((n) => !n.done).length + (L.ink.size ? 1 : 0) : 0,
    hidden: L ? L.hide.size : 0,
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
    if (st.notes) navItem.appendChild(Object.assign(document.createElement('span'), { className: 'dot blue', title: 'Has notes' }));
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
    if (st.hidden) {
      const b = Object.assign(document.createElement('button'), { className: 'tag link', textContent: `${st.hidden} removed · Restore`, title: 'Put back the parts of the design removed from this page' });
      b.onclick = () => commit([...layerData(pageKey(num)).hide.keys()].map((p) => [`hide:${pageKey(num)}:${p}`, null]));
      info.appendChild(b);
    }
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
    const e = emptySlots(r).length;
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
    commit([['photo:' + key, { id, aspect, name: file.name.slice(0, 120) }]]);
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
  hidePhotobar(true);
  commit([['photo:' + slot.key, null]]);
}

/** Take the photo out and leave an empty box in its place. */
function removePhoto(slot) {
  hidePhotobar(true);
  commit([['photo:' + slot.key, { removed: true }]]);
  toast('Photo removed. Undo brings it back.');
}

/** Remove the whole box from the page (the frame, not only the photo). */
function deleteSlotBox(slot) {
  const shadow = state.hosts.get(slot.page.num)?.shadowRoot;
  if (!shadow) return;
  let target = slot.el;
  const p = slot.el.parentElement;
  if (slot.kind === 'photo' && p && p.parentNode !== shadow && p.children.length === 1 && p.offsetWidth * p.offsetHeight < 0.6 * PAGE_W * PAGE_H) target = p;
  const path = elementPath(shadow, target);
  if (!path) return;
  hidePhotobar(true);
  commit([[`hide:${pageKey(slot.page.num)}:${path}`, true]]);
  toast('Box removed. Use Undo, or “Restore” above the page, to bring it back.');
}

// ---- photo toolbar
const bar = { slot: null, hideT: 0, adjusting: null };
const ICONS = {
  add: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  replace: '<svg viewBox="0 0 24 24"><path d="M4 7h11l-3-3M20 17H9l3 3"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M4 5h16v14H4zM4 15l4-4 4 4M14 13l2-2 4 4M3 3l18 18"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>',
  front: '<svg viewBox="0 0 24 24"><path d="M5 4h14M12 20V9m0 0l-4 4m4-4l4 4"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M5 20h14M12 4v11m0 0l-4-4m4 4l4-4"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><path d="M9 9h10v10H9z"/><path d="M5 15V5h10"/></svg>',
  bold: '<svg viewBox="0 0 24 24"><path d="M7 5h6a3.5 3.5 0 010 7H7zM7 12h7a3.5 3.5 0 010 7H7z"/></svg>',
  italic: '<svg viewBox="0 0 24 24"><path d="M10 5h8M6 19h8M14 5l-4 14"/></svg>',
  left: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 10h10M4 14h16M4 18h10"/></svg>',
  center: '<svg viewBox="0 0 24 24"><path d="M4 6h16M7 10h10M4 14h16M7 18h10"/></svg>',
  right: '<svg viewBox="0 0 24 24"><path d="M4 6h16M10 10h10M4 14h16M10 18h10"/></svg>',
  corner: '<svg viewBox="0 0 24 24"><path d="M5 19V11a6 6 0 016-6h8"/></svg>',
  move: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M12 3l-3 3m3-3l3 3M12 21l-3-3m3 3l3-3M3 12l3-3m-3 3l3 3M21 12l-3-3m3 3l-3 3"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

let lastPointer = 'mouse';
function bindSlot(slot) {
  const el = slot.el;
  el.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; }, true);
  // hover only for a real mouse; on iPad and phones the toolbar opens with a tap
  el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse' && state.mode.mode === 'edit' && !state.selection) showPhotobar(slot); });
  el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') scheduleHide(); });
  el.addEventListener('click', (e) => {
    if (bar.adjusting || state.mode.mode !== 'edit') return;
    e.preventDefault();
    const empty = (slot.kind === 'placeholder' && !slot.replaced) || slot.removed;
    if (empty && lastPointer === 'mouse') pickPhoto(slot);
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
  } else if ((slot.kind === 'placeholder' && !slot.replaced) || slot.removed) {
    btn('add', 'Add photo', () => pickPhoto(slot), 'primary');
    if (slot.removed) btn('undo', 'Original', () => resetSlot(slot));
    btn('trash', 'Delete box', () => deleteSlotBox(slot));
  } else {
    btn('replace', 'Replace', () => pickPhoto(slot));
    if (canAdjust(slot)) btn('move', 'Reposition', () => startAdjust(slot));
    btn('remove', 'Remove', () => (slot.kind === 'placeholder' ? resetSlot(slot) : removePhoto(slot)));
    if (slot.kind === 'photo' && slot.changed) btn('undo', 'Original', () => resetSlot(slot));
    btn('trash', 'Delete box', () => deleteSlotBox(slot));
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

// Stops iPad Safari from scrolling the page while a photo is being repositioned.
const noScroll = (e) => e.preventDefault();

function startAdjust(slot) {
  bar.adjusting = slot;
  slot.el.classList.add('yb-adjust');
  slot.el.addEventListener('touchstart', noScroll, { passive: false });
  slot.el.addEventListener('touchmove', noScroll, { passive: false });
  state.sync.setPresence({ page: slot.page.num, focus: 'photo:' + slot.key });
  showPhotobar(slot);
}

function stopAdjust(silent) {
  const s = bar.adjusting;
  if (!s) return;
  bar.adjusting = null;
  s.el.classList.remove('yb-adjust');
  s.el.removeEventListener('touchstart', noScroll);
  s.el.removeEventListener('touchmove', noScroll);
  state.sync.setPresence({ page: s.page.num, focus: null });
  if (!silent) showPhotobar(s);
}

function startDrag(slot, e) {
  if (bar.adjusting !== slot || !slot.img) return;
  e.preventDefault();
  e.stopPropagation();
  const img = slot.img;
  const el = slot.el;
  try { el.setPointerCapture(e.pointerId); } catch { /* not supported */ }
  const z = state.zoom || 1;
  const w = img.offsetWidth, h = img.offsetHeight;
  const nw = img.naturalWidth || w, nh = img.naturalHeight || h;
  const scale = Math.max(w / nw, h / nh);
  // how far the photo can travel, in screen pixels
  const overX = (nw * scale - w) * z, overY = (nh * scale - h) * z;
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
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    if (pos === start) return;
    const rec = { ...(state.content.photos[slot.key] || {}), pos: { x: +pos.x.toFixed(1), y: +pos.y.toFixed(1) } };
    setShared('photo:' + slot.key, rec);
    state.history.undo.push([{ k: 'photo:' + slot.key, before, after: rec }]);
    state.history.redo = [];
    updateUndoUi();
    slot.changed = true;
  };
  const before = state.items.get('photo:' + slot.key) ?? null;
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

// ================================================================ selection & element toolbar
const SWATCHES = ['#1F1D1A', '#FFFFFF', '#9E1B32', '#C9A227', '#2F6B4F', '#2E5C8A', '#F4EFE6', '#E8D9B5', '#F2C4CE', '#BFD8C9'];
const FONT_NAMES = { serif: 'Serif', sans: 'Sans', hand: 'Handwritten' };

function select(s) {
  const prev = state.selection;
  if (!prev && !s) return;
  state.selection = s;
  for (const n of new Set([prev?.page, s?.page])) { const h = n && state.hosts.get(n); if (h) paintSelection(h, s); }
  if (s && s.kind !== 'text') hidePhotobar(true);
  showElbar();
}

function selectionExists(s) {
  const L = state.layers.get(pageKey(s.page));
  if (s.kind === 'el') return !!L?.el.has(s.id);
  if (s.kind === 'design') return !L?.hide.has(s.path) && !!selectionNode(s);
  return !!selectionNode(s);
}

function selectionNode(s) {
  const host = state.hosts.get(s?.page);
  const shadow = host?.shadowRoot;
  if (!shadow) return null;
  if (s.kind === 'el') return [...shadow.querySelectorAll('.yb-el')].find((d) => d.dataset.id === s.id) || null;
  if (s.kind === 'design') return elementAt(shadow, s.path);
  if (s.kind === 'text') return state.results.get(s.page)?.texts.find((t) => t.key === s.tkey)?.el || null;
  return null;
}

const elKey = (s) => `el:${pageKey(s.page)}:${s.id}`;
const elRec = (s) => state.layers.get(pageKey(s.page))?.el.get(s.id);
const zRange = (pk) => { const zs = [...layerData(pk).el.values()].map((r) => r.z || 0); return { max: Math.max(0, ...zs), min: Math.min(0, ...zs) }; };

function updateEl(patch) {
  const s = state.selection;
  const rec = s?.kind === 'el' && elRec(s);
  if (rec) commit([[elKey(s), { ...rec, ...patch }]]);
}

function deleteSelection() {
  const s = state.selection;
  if (!s) return;
  if (s.kind === 'el') commit([[elKey(s), null]]);
  else {
    const host = state.hosts.get(s.page);
    const node = selectionNode(s);
    const path = s.kind === 'design' ? s.path : node && elementPath(host.shadowRoot, node);
    if (!path) return;
    node?.blur?.();
    commit([[`hide:${pageKey(s.page)}:${path}`, true]]);
    toast('Removed from the page. Use Undo, or “Restore” above the page, to bring it back.');
  }
  select(null);
}

function duplicateSelection() {
  const s = state.selection;
  const rec = s?.kind === 'el' && elRec(s);
  if (!rec) return;
  const id = newId();
  commit([[`el:${pageKey(s.page)}:${id}`, { ...rec, x: rec.x + 16, y: rec.y + 16, z: zRange(pageKey(s.page)).max + 1 }]]);
  select({ page: s.page, kind: 'el', id });
}

function showElbar() {
  const eb = $('#elbar');
  const s = state.selection;
  eb.innerHTML = '';
  if (!s || state.mode.mode !== 'edit' || !selectionNode(s)) { eb.hidden = true; return; }
  const btn = (icon, text, fn, cls, title) => {
    const b = document.createElement('button');
    if (icon) b.innerHTML = ICONS[icon];
    if (text) b.append(text);
    if (cls) b.className = cls;
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    b.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the text being edited focused
    b.onclick = (e) => { e.stopPropagation(); fn(b); };
    eb.appendChild(b);
    return b;
  };
  const sep = () => eb.appendChild(Object.assign(document.createElement('span'), { className: 'sep' }));
  if (s.kind === 'text') {
    btn('trash', 'Remove text box', deleteSelection, '', 'Remove this text box from the page');
  } else if (s.kind === 'design') {
    eb.appendChild(Object.assign(document.createElement('span'), { className: 'hint', textContent: 'Part of the design' }));
    btn('trash', 'Remove', deleteSelection, 'danger', 'Remove from the page');
  } else {
    const rec = elRec(s);
    if (rec.type === 'text') {
      const f = document.createElement('select');
      f.title = 'Font';
      for (const [k, v] of Object.entries(FONT_NAMES)) f.appendChild(Object.assign(document.createElement('option'), { value: k, textContent: v, selected: rec.font === k }));
      f.onchange = () => updateEl({ font: f.value });
      eb.appendChild(f);
      btn(null, '−', () => updateEl({ size: Math.max(8, (rec.size || 16) - 2) }), 'sq', 'Smaller');
      eb.appendChild(Object.assign(document.createElement('span'), { className: 'num', textContent: rec.size || 16 }));
      btn(null, '+', () => updateEl({ size: Math.min(160, (rec.size || 16) + 2) }), 'sq', 'Larger');
      btn('bold', '', () => updateEl({ bold: !rec.bold }), 'sq' + (rec.bold ? ' on' : ''), 'Bold');
      btn('italic', '', () => updateEl({ italic: !rec.italic }), 'sq' + (rec.italic ? ' on' : ''), 'Italic');
      const next = { left: 'center', center: 'right', right: 'left' };
      btn(rec.align || 'left', '', () => updateEl({ align: next[rec.align || 'left'] }), 'sq', 'Alignment');
    }
    if (rec.type === 'image') btn('replace', 'Replace', () => pickFile((f) => replaceElementPhoto(s, f)));
    if (rec.type !== 'image') {
      const colour = rec.type === 'text' ? rec.color : rec.fill;
      const c = btn(null, '', () => eb.classList.toggle('show-swatches'), 'sq', rec.type === 'text' ? 'Text colour' : 'Colour');
      c.appendChild(Object.assign(document.createElement('i'), { className: 'swatch' })).style.background = colour || '#1F1D1A';
    }
    if (rec.type === 'rect' || rec.type === 'image') btn('corner', '', () => updateEl({ radius: rec.radius ? 0 : 18 }), 'sq' + (rec.radius ? ' on' : ''), 'Rounded corners');
    sep();
    btn('front', '', () => updateEl({ z: zRange(pageKey(s.page)).max + 1 }), 'sq', 'Bring to front');
    btn('back', '', () => updateEl({ z: zRange(pageKey(s.page)).min - 1 }), 'sq', 'Send backward');
    btn('copy', '', duplicateSelection, 'sq', 'Duplicate');
    btn('trash', '', deleteSelection, 'sq danger', 'Delete');
    if (rec.type !== 'image') {
      const row = document.createElement('div');
      row.className = 'swatches';
      for (const c of SWATCHES) {
        const b = Object.assign(document.createElement('button'), { title: c });
        b.style.background = c;
        b.addEventListener('pointerdown', (e) => e.preventDefault());
        b.onclick = (e) => { e.stopPropagation(); updateEl(rec.type === 'text' ? { color: c } : { fill: c }); };
        row.appendChild(b);
      }
      eb.appendChild(row);
    }
  }
  eb.hidden = false;
  placeElbar();
}

function placeElbar() {
  const eb = $('#elbar');
  const s = state.selection;
  if (eb.hidden || !s) return;
  const host = state.hosts.get(s.page);
  let r;
  if (s.kind === 'el') {
    const node = selectionNode(s);
    const rec = elRec(s);
    if (!node || !rec) return;
    r = screenRect(host, { x: parseFloat(node.style.left), y: parseFloat(node.style.top), w: parseFloat(node.style.width), h: parseFloat(node.style.height) });
  } else {
    const node = selectionNode(s);
    if (!node) return;
    r = screenRect(host, pageRectOf(host, node));
  }
  const gap = s.kind === 'el' ? 50 : 12;
  let top = r.top - eb.offsetHeight - gap;
  if (top < 70) top = Math.min(innerHeight - eb.offsetHeight - 70, r.bottom + 14);
  eb.style.top = Math.max(70, top) + 'px';
  eb.style.left = Math.max(8, Math.min(innerWidth - eb.offsetWidth - 8, r.left + r.width / 2 - eb.offsetWidth / 2)) + 'px';
}

// ================================================================ adding elements
const PRESETS = {
  heading: { type: 'text', w: 460, h: 64, text: 'Heading', font: 'serif', size: 44, color: '#9E1B32', align: 'center' },
  body: { type: 'text', w: 320, h: 80, text: 'Add a little text here', font: 'sans', size: 16, color: '#1F1D1A', align: 'left' },
  hand: { type: 'text', w: 320, h: 54, text: 'A handwritten note', font: 'hand', size: 32, color: '#1F1D1A', align: 'center' },
  rect: { type: 'rect', w: 260, h: 170, fill: '#E8D9B5' },
  rounded: { type: 'rect', w: 260, h: 170, fill: '#F4EFE6', radius: 18 },
  circle: { type: 'ellipse', w: 170, h: 170, fill: '#9E1B32' },
  line: { type: 'line', w: 320, h: 3, fill: '#1F1D1A' },
  image: { type: 'image', w: 320, h: 240 },
};

/** The middle of the part of the page that is on screen, in page pixels. */
function visibleCenter(num) {
  const host = state.hosts.get(num);
  const b = hostBox(host);
  const cr = $('#canvas').getBoundingClientRect();
  const top = Math.max(b.top, cr.top), bottom = Math.min(b.top + PAGE_H * b.z, cr.bottom);
  const y = bottom > top ? ((top + bottom) / 2 - b.top) / b.z : PAGE_H / 2;
  return { x: PAGE_W / 2, y: Math.max(40, Math.min(PAGE_H - 40, y)) };
}

function addElement(kind, extra = {}) {
  const num = state.current;
  if (!state.hosts.has(num)) return;
  setMode('edit');
  const pk = pageKey(num);
  const rec = { ...PRESETS[kind], ...extra, rot: 0, z: zRange(pk).max + 1 };
  const c = visibleCenter(num);
  rec.x = Math.round(Math.max(0, Math.min(PAGE_W - rec.w, c.x - rec.w / 2)));
  rec.y = Math.round(Math.max(0, Math.min(PAGE_H - rec.h, c.y - rec.h / 2)));
  const id = newId();
  commit([[`el:${pk}:${id}`, rec]]);
  select({ page: num, kind: 'el', id });
  if (rec.type === 'text') editText(state.hosts.get(num), id);
}

function pickFile(fn) {
  const input = $('#photoInput');
  input.value = '';
  input.onchange = () => { if (input.files[0]) fn(input.files[0]); };
  input.click();
}

async function uploadPhotoFile(file) {
  toast('Uploading photo…');
  const { blob, aspect, w } = await processImage(file);
  const id = crypto.randomUUID();
  await uploadFile(`photos/${id}.jpg`, blob);
  toast(w < 1200 ? `Photo added. It’s quite small (${w}px wide), so it may look soft in print.` : 'Photo added.');
  return { id, aspect };
}

async function addPhotoElement(file) {
  try {
    const { id, aspect } = await uploadPhotoFile(file);
    let w = 340, h = w / aspect;
    if (h > 420) { h = 420; w = h * aspect; }
    addElement('image', { photo: id, w: Math.round(w), h: Math.round(h) });
  } catch (e) { toast(e.message, true); }
}

async function replaceElementPhoto(s, file) {
  try {
    const { id, aspect } = await uploadPhotoFile(file);
    const rec = elRec(s);
    if (rec) commit([[elKey(s), { ...rec, photo: id, h: Math.round(rec.w / aspect) }]]);
  } catch (e) { toast(e.message, true); }
}

function toggleAddMenu(force) {
  const m = $('#addMenu');
  m.hidden = force != null ? !force : !m.hidden;
  $('#addBtn').classList.toggle('active', !m.hidden);
}

// ================================================================ notes: Apple Pencil, sticky notes
const PENS = [['#1F1D1A', 'Black'], ['#C62828', 'Red'], ['#1E5BD8', 'Blue'], ['#2E7D32', 'Green']];
const NOTE_ICONS = {
  pencil: '<svg viewBox="0 0 24 24"><path d="M4 20l4.5-1 10-10a2.1 2.1 0 00-3-3l-10 10L4 20zM14 7l3 3"/></svg>',
  hl: '<svg viewBox="0 0 24 24"><path d="M9 15l-3 5h6l1-2M9 15l7-11 4 3-7 11zM9 15l4 3"/></svg>',
  eraser: '<svg viewBox="0 0 24 24"><path d="M8 20h12M5.5 14.5l8-8a2 2 0 012.8 0l2.2 2.2a2 2 0 010 2.8L11 19H8z"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M5 4h14v10l-6 6H5zM13 20v-6h6"/></svg>',
  hand: '<svg viewBox="0 0 24 24"><path d="M8 13V5.5a1.5 1.5 0 013 0V12m0-1.5V4a1.5 1.5 0 013 0v7m0-5a1.5 1.5 0 013 0v7.5c0 4-2.5 6.5-6 6.5-2.6 0-4.1-1.2-5.4-3.2L4.3 13a1.4 1.4 0 012.3-1.6L8 13"/></svg>',
};

function setMode(mode) {
  if (state.mode.mode === mode) return;
  state.mode.mode = mode;
  const on = mode === 'notes';
  if (on) {
    select(null);
    hidePhotobar(true);
    toggleAddMenu(false);
    state.hosts.forEach((h) => h.shadowRoot?.activeElement?.blur());
    if (!state.showNotes) setShowNotes(true);
  }
  document.body.classList.toggle('notes-on', on);
  state.hosts.forEach((h) => h.classList.toggle('notes-mode', on));
  $('#notesModeBtn').classList.toggle('active', on);
  $('#inkbar').hidden = !on;
  drawInkbar();
}

function setTool(tool, color) {
  state.mode.tool = tool;
  if (color) state.mode.color = color;
  state.hosts.forEach((h) => h.classList.toggle('erasing', tool === 'eraser'));
  drawInkbar();
}

function drawInkbar() {
  const ib = $('#inkbar');
  if (ib.hidden) return;
  const m = state.mode;
  ib.innerHTML = '';
  const btn = (html, title, fn, cls = '') => {
    const b = document.createElement('button');
    b.innerHTML = html;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.className = cls;
    b.onclick = fn;
    ib.appendChild(b);
    return b;
  };
  const sep = () => ib.appendChild(Object.assign(document.createElement('span'), { className: 'sep' }));
  for (const [c, name] of PENS) {
    btn(`<i class="pen-dot" style="background:${c}"></i>`, `${name} pen`, () => setTool('pen', c), m.tool === 'pen' && m.color === c ? 'on' : '');
  }
  btn(NOTE_ICONS.hl, 'Highlighter', () => setTool('hl'), m.tool === 'hl' ? 'on' : '');
  btn(NOTE_ICONS.eraser, 'Eraser', () => setTool('eraser'), m.tool === 'eraser' ? 'on' : '');
  sep();
  btn(NOTE_ICONS.note + '<span>Sticky</span>', 'Sticky note: tap the page where it should go', () => setTool('note'), 'wide' + (m.tool === 'note' ? ' on' : ''));
  btn(NOTE_ICONS.hand, m.finger ? 'Finger draws (tap to scroll with finger instead)' : 'Finger scrolls (tap to draw with finger)', () => {
    m.finger = !m.finger;
    state.hosts.forEach((h) => h.classList.toggle('finger', m.finger));
    toast(m.finger ? 'Your finger now draws too. Tap the hand again to scroll with it.' : 'Your finger scrolls; Apple Pencil writes.');
    drawInkbar();
  }, m.finger ? 'on' : '');
  sep();
  btn('<span>Done</span>', 'Leave notes mode', () => setMode('edit'), 'done');
}

function addNote(num, p) {
  const id = newId();
  commit([[`note:${pageKey(num)}:${id}`, { x: Math.round(Math.max(0, Math.min(PAGE_W - 120, p.x - 16))), y: Math.round(Math.max(0, Math.min(PAGE_H - 60, p.y - 12))), text: '', by: state.me, at: Date.now(), done: false }]]);
  if (state.mode.tool === 'note') setTool('pen');
  requestAnimationFrame(() => focusNote(state.hosts.get(num), id));
}

function setShowNotes(on) {
  state.showNotes = on;
  localStorage.setItem('yb-show-notes', on ? '1' : '0');
  state.hosts.forEach((h) => h.classList.toggle('notes-hidden', !on));
  $('#showNotesToggle').checked = on;
}

function updateNotesUi() {
  let count = 0;
  for (const L of state.layers.values()) {
    for (const n of L.note.values()) if (!n.done) count++;
    if (L.ink.size) count++;
  }
  const c = $('#notesCount');
  c.textContent = count || '';
  c.hidden = !count;
  if (!$('#notesPanel').hidden) drawNotesPanel();
}

const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (!t || m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

function drawNotesPanel() {
  const list = $('#notesList');
  list.innerHTML = '';
  const pages = [...state.layers.entries()].map(([pk, L]) => ({ pk, num: parseInt(pk.slice(1), 10), L })).filter((p) => p.L.note.size || p.L.ink.size).sort((a, b) => a.num - b.num);
  const titleOf = (num) => state.model?.pages.find((p) => p.num === num)?.title || '';
  const done = [];
  for (const { pk, num, L } of pages) {
    const open = [...L.note].filter(([, n]) => !n.done).sort((a, b) => a[1].y - b[1].y);
    for (const [id, n] of L.note) if (n.done) done.push({ pk, num, id, n });
    if (!open.length && !L.ink.size) continue;
    const g = document.createElement('section');
    g.className = 'np-page';
    const h = document.createElement('button');
    h.className = 'np-title';
    h.innerHTML = '<b></b><span></span><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>';
    h.querySelector('b').textContent = `Page ${num}`;
    h.querySelector('span').textContent = titleOf(num);
    h.onclick = () => goTo(num);
    g.appendChild(h);
    for (const [id, n] of open) g.appendChild(noteRow(pk, num, id, n));
    if (L.ink.size) {
      const row = document.createElement('div');
      row.className = 'np-row ink';
      const who = [...new Set([...L.ink.values()].map((x) => x.by).filter(Boolean))].join(', ');
      row.innerHTML = NOTE_ICONS.pencil;
      const t = document.createElement('div');
      t.className = 'np-text';
      t.textContent = `${L.ink.size} pencil mark${L.ink.size > 1 ? 's' : ''}`;
      t.appendChild(Object.assign(document.createElement('small'), { textContent: who }));
      t.onclick = () => goTo(num);
      const clear = Object.assign(document.createElement('button'), { className: 'btn-mini', textContent: 'Clear' });
      clear.title = 'Clear the pencil marks on this page (Undo brings them back)';
      clear.onclick = () => commit([...L.ink.keys()].map((id) => [`ink:${pk}:${id}`, null]));
      row.append(t, clear);
      g.appendChild(row);
    }
    list.appendChild(g);
  }
  if (!list.children.length) {
    list.appendChild(Object.assign(document.createElement('p'), { className: 'np-empty', innerHTML: 'Nothing to follow up.<br>Tap <b>Notes</b> in the bar at the bottom to write on a page with Apple Pencil, or add a sticky note.' }));
  }
  if (done.length) {
    const g = document.createElement('section');
    g.className = 'np-page done';
    const h = document.createElement('div');
    h.className = 'np-sub';
    h.append(`Done (${done.length})`);
    const clear = Object.assign(document.createElement('button'), { className: 'btn-mini', textContent: 'Delete all' });
    clear.onclick = () => commit(done.map((d) => [`note:${d.pk}:${d.id}`, null]));
    h.appendChild(clear);
    g.appendChild(h);
    for (const d of done) g.appendChild(noteRow(d.pk, d.num, d.id, d.n, true));
    list.appendChild(g);
  }
}

function noteRow(pk, num, id, n, showPage) {
  const row = document.createElement('div');
  row.className = 'np-row' + (n.done ? ' is-done' : '');
  const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!n.done, title: n.done ? 'Mark as not done' : 'Mark as done' });
  cb.onchange = () => commit([[`note:${pk}:${id}`, { ...n, done: cb.checked }]]);
  const t = document.createElement('div');
  t.className = 'np-text';
  t.textContent = n.text?.trim() || 'Empty note';
  if (!n.text?.trim()) t.classList.add('muted');
  t.appendChild(Object.assign(document.createElement('small'), { textContent: [n.by, showPage ? `page ${num}` : '', ago(n.at)].filter(Boolean).join(' · ') }));
  t.onclick = () => {
    goTo(num);
    if (!state.showNotes) setShowNotes(true);
    setTimeout(() => focusNote(state.hosts.get(num), id, true), 450);
  };
  row.append(cb, t);
  return row;
}

function toggleNotesPanel(force) {
  const p = $('#notesPanel');
  p.hidden = force != null ? !force : !p.hidden;
  document.body.classList.toggle('panel-open', !p.hidden);
  $('#notesPanelBtn').classList.toggle('active', !p.hidden);
  if (!p.hidden) drawNotesPanel();
}

function updateUndoUi() {
  $('#undoBtn').disabled = !state.history.undo.length;
  $('#redoBtn').disabled = !state.history.redo.length;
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
    for (const L of state.layers.values()) for (const r of L.el.values()) if (r.photo) photoIds.add(r.photo);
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
  requestAnimationFrame(placeElbar);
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
  const empty = [...state.results.values()].reduce((s, r) => s + emptySlots(r).length, 0);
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
  // leaving the tab (closing it, switching apps on iPad): finish any edit so it is saved
  const finishEdits = () => state.hosts.forEach((h) => h.shadowRoot?.activeElement?.blur());
  addEventListener('pagehide', finishEdits);
  document.addEventListener('visibilitychange', () => { if (document.hidden) finishEdits(); });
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
    select(null);
    setMode('edit');
    state.hosts.forEach((h) => h.classList.remove('editing'));
    setTimeout(() => { window.print(); state.hosts.forEach((h) => h.classList.add('editing')); }, 60);
  };
  $('#orphanKeep').onclick = () => $('#orphanDialog').close();
  $('#orphanDiscard').onclick = discardOrphans;
  $('#photobar').addEventListener('pointerenter', () => clearTimeout(bar.hideT));
  $('#photobar').addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') scheduleHide(); });
  addEventListener('resize', () => { placePhotobar(); placeElbar(); });
  $('#undoBtn').onclick = undo;
  $('#redoBtn').onclick = redo;
  $('#addBtn').onclick = (e) => { e.stopPropagation(); toggleAddMenu(); };
  $('#addMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-add]');
    if (!b) return;
    toggleAddMenu(false);
    const kind = b.dataset.add;
    if (kind === 'image') pickFile(addPhotoElement);
    else if (kind === 'note') { if (state.hosts.has(state.current)) addNote(state.current, visibleCenter(state.current)); }
    else addElement(kind);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#addMenu, #addBtn')) toggleAddMenu(false); });
  $('#notesModeBtn').onclick = () => setMode(state.mode.mode === 'notes' ? 'edit' : 'notes');
  $('#notesPanelBtn').onclick = () => toggleNotesPanel();
  $('#notesClose').onclick = () => toggleNotesPanel(false);
  $('#showNotesToggle').checked = state.showNotes;
  $('#showNotesToggle').onchange = () => setShowNotes($('#showNotesToggle').checked);
  // clicking the grey around the pages clears the selection
  $('#canvas').addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.page-host') && !e.target.closest('.dock')) select(null);
    if (!bar.adjusting && !$('#photobar').hidden && !e.composedPath().some((n) => n === bar.slot?.el)) hidePhotobar();
  });
  addEventListener('keydown', (e) => {
    const typing = e.composedPath().some((n) => n.isContentEditable || n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT');
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') {
      if (bar.adjusting) stopAdjust();
      $('#menu').hidden = true;
      toggleAddMenu(false);
      document.body.classList.remove('nav-open');
      if (!typing) { if (state.selection) select(null); else if (state.mode.mode === 'notes') setMode('edit'); }
    }
    if (!state.model || $('#app').hidden || document.querySelector('dialog[open]')) return;
    if (mod && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    const s = state.selection;
    if (s && !typing && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); deleteSelection(); return; }
    if (s?.kind === 'el' && !typing) {
      if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelection(); return; }
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (d && !e.altKey) {
        e.preventDefault();
        const rec = elRec(s);
        const k = e.shiftKey ? 10 : 1;
        if (rec) updateEl({ x: rec.x + d[0] * k, y: rec.y + d[1] * k });
        return;
      }
      if (e.key === 'Enter' && elRec(s)?.type === 'text') { e.preventDefault(); editText(state.hosts.get(s.page), s.id); return; }
    }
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
