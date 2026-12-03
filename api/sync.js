import { guarded, json, fail, sync, route } from './_lib.js';

// Report who I am / where I am, and get everything that changed since version `since`.
const POST = guarded(async (request, name) => {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.clientId !== 'string') return fail('Bad request');
  const since = Math.max(0, Number(body.since) || 0);
  const p = body.presence || {};
  const presence = {
    id: body.clientId.slice(0, 40),
    name,
    page: Number(p.page) || null,
    focus: typeof p.focus === 'string' ? p.focus.slice(0, 300) : null,
  };
  return json(await sync(since, presence.id, presence));
});

export default route({ POST });
