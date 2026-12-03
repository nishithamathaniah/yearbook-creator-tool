// Reads a design export.
//
// Expected layout (what the design file export produces):
//   layout.json        page list: [{page, file, title, photo_slots:[...]}]   (optional)
//   pages/pNN.html     one A4 page each, inline CSS
//   photos/...         images referenced by the pages
// Without layout.json, every pages/*.html file is used in name order.

/** Strip the common folder prefix so paths are relative to the folder holding layout.json. */
export function normalizeDesignFiles(files) {
  const paths = [...files.keys()];
  const rootPath = paths.filter((p) => /(^|\/)layout\.json$/.test(p)).sort((a, b) => a.length - b.length)[0];
  let prefix = '';
  if (rootPath) prefix = rootPath.slice(0, -'layout.json'.length);
  else {
    const page = paths.filter((p) => /(^|\/)pages\/[^/]+\.html?$/i.test(p)).sort((a, b) => a.length - b.length)[0];
    if (!page) throw new Error('This doesn’t look like a layout export: there is no layout.json and no pages/*.html.');
    prefix = page.slice(0, page.lastIndexOf('pages/'));
  }
  const out = new Map();
  for (const [p, blob] of files) if (p.startsWith(prefix)) out.set(p.slice(prefix.length), blob);
  return out;
}

/**
 * Build the page list. `source` = { paths: string[], text(path) => Promise<string> }.
 */
export async function buildDesignModel(source) {
  const has = new Set(source.paths);
  let layout = null;
  if (has.has('layout.json')) {
    try { layout = JSON.parse(await source.text('layout.json')); }
    catch { throw new Error('layout.json in the layout could not be read (it is not valid JSON).'); }
  }
  let entries;
  if (layout && Array.isArray(layout.pages)) {
    entries = layout.pages.map((p, i) => ({ num: Number(p.page) || i + 1, file: p.file, title: p.title || '' }));
  } else {
    entries = source.paths
      .filter((p) => /^pages\/[^/]+\.html?$/i.test(p))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((file, i) => ({ num: i + 1, file, title: '' }));
  }
  const missing = entries.filter((e) => !has.has(e.file)).map((e) => e.file);
  const found = entries.filter((e) => has.has(e.file));
  const htmls = await Promise.all(found.map((e) => source.text(e.file)));
  const pages = [];
  const fontHrefs = new Set();
  found.forEach((e, i) => {
    const html = htmls[i];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('link[rel="stylesheet"][href]').forEach((l) => fontHrefs.add(l.getAttribute('href')));
    let title = e.title || (doc.title || '').replace(/^Page\s*\d+\s*:\s*/i, '') || `Page ${e.num}`;
    pages.push({ num: e.num, file: e.file, title, section: findSection(doc), html });
  });
  if (!pages.length) throw new Error('No pages could be found in this layout.');
  // Pages without a footer section (cover, contents…) join the section before them, or "Opening".
  let last = 'Opening';
  for (const p of pages) { if (p.section) last = p.section; else p.section = pages.indexOf(p) === pages.length - 1 ? 'Closing' : last; }
  return { pages, fontHrefs: [...fontHrefs], missing };
}

/** The running footer reads e.g. "Hesed · Days of Joy": use the part after the dot as the section name. */
function findSection(doc) {
  const spans = [...doc.querySelectorAll('span')].filter((s) => /\s·\s/.test(s.textContent) && s.children.length === 0);
  const t = spans.length ? spans[spans.length - 1].textContent : '';
  const part = t.split('·').slice(1).join('·').trim();
  return part && part.length < 40 && !/^[\d\s–\-/]+$/.test(part) ? part : '';
}

/** Resolve an image src written in a page (e.g. "../photos/a.jpg") to a design path ("photos/a.jpg"). */
export function resolvePath(pageFile, src) {
  if (!src || /^(data:|blob:|https?:)/i.test(src)) return null;
  const u = new URL(src, 'http://design/' + pageFile);
  return decodeURIComponent(u.pathname.slice(1));
}
