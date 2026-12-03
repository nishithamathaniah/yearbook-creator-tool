import { clearCookie, json, route } from './_lib.js';

function POST() {
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
}

export default route({ POST });
