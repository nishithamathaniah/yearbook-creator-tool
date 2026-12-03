import { guarded, fail, getFile, SAFE_PATH, typeFor, route } from './_lib.js';

// Serve a stored file. Paths never change content (new uploads get new ids), so browsers may cache forever.
const GET = guarded(async (request) => {
  const p = new URL(request.url).searchParams.get('p') || '';
  if (!SAFE_PATH.test(p) || p.includes('..')) return fail('Bad file path');
  const f = await getFile(p);
  if (!f) return fail('Not found', 404);
  return new Response(f.body, {
    headers: {
      'Content-Type': typeFor(p),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
    },
  });
});

export default route({ GET });
