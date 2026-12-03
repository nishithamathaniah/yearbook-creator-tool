// Turns a design export (zip or folder) into a list of pages.
//
// Expected layout (what the design file export produces):
//   layout.json        page list: [{page, file, title, photo_slots:[{slot,...}]}]
//   pages/pNN.html     one A4 page each, inline CSS
//   photos/...         images referenced by the pages
// layout.json is optional: without it, every pages/*.html file is used in name order.

/** Strip the common folder prefix so paths are relative to the folder holding layout.json. */
export function normalizeDesignFiles(files) {
  const paths = [...files.keys()];
  let rootPath = paths.filter((p) => /(^|\/)layout\.json$/.test(p)).sort((a, b) => a.length - b.length)[0];
  let prefix = '';
  if (rootPath) prefix = rootPath.slice(0, -'layout.json'.length);
  else {
    const page = paths.filter((p) => /(^|\/)pages\/[^/]+\.html?$/i.test(p)).sort((a, b) => a.length - b.length)[0];
    if (!page) throw new Error('This does not look like a design export: no layout.json and no pages/*.html found.');
    prefix = page.slice(0, page.lastIndexOf('pages/'));
  }
  const out = new Map();
  for (const [p, blob] of files) if (p.startsWith(prefix)) out.set(p.slice(prefix.length), blob);
  return out;
}

export async function buildDesignModel(files) {
  let layout = null;
  if (files.has('layout.json')) {
    try { layout = JSON.parse(await files.get('layout.json').text()); }
    catch { throw new Error('layout.json in the design could not be read (it is not valid JSON).'); }
  }
  let entries;
  if (layout && Array.isArray(layout.pages)) {
    entries = layout.pages.map((p, i) => ({ num: Number(p.page) || i + 1, file: p.file, title: p.title || '' }));
  } else {
    entries = [...files.keys()]
      .filter((p) => /^pages\/[^/]+\.html?$/i.test(p))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((file, i) => ({ num: i + 1, file, title: '' }));
  }
  const pages = [];
  const fontHrefs = new Set();
  const missing = [];
  for (const e of entries) {
    const blob = files.get(e.file);
    if (!blob) { missing.push(e.file); continue; }
    const html = await blob.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('link[rel="stylesheet"][href]').forEach((l) => fontHrefs.add(l.getAttribute('href')));
    let title = e.title;
    if (!title) title = (doc.title || '').replace(/^Page\s*\d+\s*:\s*/i, '') || `Page ${e.num}`;
    pages.push({ num: e.num, file: e.file, title, html });
  }
  if (!pages.length) throw new Error('No pages could be found in this design.');
  return { pages, fontHrefs: [...fontHrefs], missing, size: layout && layout.page };
}

/** Resolve an image src written in a page (e.g. "../photos/a.jpg") to a design path ("photos/a.jpg"). */
export function resolvePath(pageFile, src) {
  if (!src || /^(data:|blob:|https?:)/i.test(src)) return null;
  const u = new URL(src, 'http://design/' + pageFile);
  return decodeURIComponent(u.pathname.slice(1));
}
