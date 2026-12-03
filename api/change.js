import { guarded, json, fail, change, route } from './_lib.js';

const KEY = /^(design|photo:[^\n]{1,200}|text:p\d{2,3}:[^\n]{1,2000}|(el|ink|note|hide):p\d{2,3}:[\w.-]{1,60})$/;

// Save changes: [{key, value}] where value null removes the item.
const POST = guarded(async (request, name) => {
  const body = await request.json().catch(() => null);
  const list = body && Array.isArray(body.changes) ? body.changes : null;
  if (!list || !list.length || list.length > 500) return fail('Bad request');
  for (const c of list) {
    if (typeof c.key !== 'string' || !KEY.test(c.key)) return fail('Bad change key');
    if (JSON.stringify(c.value ?? null).length > 200000) return fail('Change too large');
  }
  const ver = await change(list.map((c) => ({ key: c.key, value: c.value ?? null })), name);
  return json({ ver });
});

export default route({ POST });
