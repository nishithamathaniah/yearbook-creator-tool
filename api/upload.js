import { guarded, json, fail, putFile, SAFE_PATH, typeFor, route } from './_lib.js';

const MAX = 4.3 * 1024 * 1024; // Vercel functions accept request bodies up to 4.5 MB

// Upload one file (raw body) to ?p=photos/<id>.jpg or ?p=design/<id>/<path>
const POST = guarded(async (request) => {
  const p = new URL(request.url).searchParams.get('p') || '';
  if (!SAFE_PATH.test(p) || p.includes('..')) return fail('Bad file path');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return fail('Empty file');
  if (bytes.length > MAX) return fail('File is too large (max 4 MB).', 413);
  await putFile(p, bytes, typeFor(p));
  return json({ ok: true, path: p });
});

export default route({ POST });
