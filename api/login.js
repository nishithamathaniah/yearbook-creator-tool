import { checkPassword, sessionCookie, json, fail, storageProblem, route } from './_lib.js';

async function POST(request) {
  const problem = storageProblem();
  if (problem) return fail(problem, 503);
  let body = {};
  try { body = await request.json(); } catch { /* empty */ }
  const name = String(body.name || '').trim().slice(0, 40);
  if (!name) return fail('Please enter your name.');
  if (!checkPassword(body.password)) {
    await new Promise((r) => setTimeout(r, 400));
    return fail('That passcode is not right.', 401);
  }
  return json({ name }, 200, { 'Set-Cookie': sessionCookie(name, request) });
}

export default route({ POST });
