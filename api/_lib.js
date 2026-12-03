// Shared server code: sign-in, shared state (Redis) and file storage (Vercel Blob).
//
// Online (Vercel):  state  -> Upstash Redis   (KV_REST_API_URL / KV_REST_API_TOKEN)
//                   files  -> Vercel Blob, private store (BLOB_READ_WRITE_TOKEN)
// Local (`npm start` without those variables): everything is kept in ./.data/
//
// Shared state model
//   yb:items     hash   key -> JSON {v, by, at}   (v = null means "removed")
//   yb:ver       int    increases by one on every change
//   yb:log       zset   key scored by the version that last changed it (for "what changed since N")
//   yb:presence  hash   clientId -> "<ms>|{json}" (who is online, on which page)

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const BLOB_ON = !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
const ON_VERCEL = !!process.env.VERCEL;
const DATA_DIR = path.resolve(process.env.YB_DATA_DIR || '.data');

export function storageProblem() {
  if (!ON_VERCEL) return null;
  const missing = [];
  if (!REDIS_URL || !REDIS_TOKEN) missing.push('the Redis database (Upstash)');
  if (!BLOB_ON) missing.push('the Blob store');
  if (!process.env.APP_PASSWORD) missing.push('the APP_PASSWORD setting');
  return missing.length ? `Not connected yet: ${missing.join(', ')}.` : null;
}

// ------------------------------------------------------------------ responses
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

export const fail = (message, status = 400) => json({ error: message }, status);

// ------------------------------------------------------------------ auth
const COOKIE = 'yb_session';
const password = () => process.env.APP_PASSWORD || (ON_VERCEL ? '' : 'yearbook');
const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', 'yb1:' + password()).update(data).digest('base64url');

export function checkPassword(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(password());
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function sessionCookie(name, request) {
  const exp = Date.now() + 60 * 86400e3;
  const data = b64(JSON.stringify({ n: name, e: exp }));
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${data}.${sign(data)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}${secure}`;
}

export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

/** Returns the signed-in person's name, or null. */
export function who(request) {
  const m = (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m || !password()) return null;
  const [data, sig] = m[1].split('.');
  if (!data || !sig) return null;
  const good = sign(data);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const { n, e } = JSON.parse(Buffer.from(data, 'base64url').toString());
    return e > Date.now() ? n : null;
  } catch { return null; }
}

/** Wraps a handler: checks storage config and sign-in. */
export function guarded(fn) {
  return async (request) => {
    const problem = storageProblem();
    if (problem) return fail(problem, 503);
    const name = who(request);
    if (!name) return fail('Please sign in.', 401);
    try { return await fn(request, name); }
    catch (e) { console.error(e); return fail('Something went wrong on the server: ' + e.message, 500); }
  };
}

// ------------------------------------------------------------------ shared state
const K = ['yb:presence', 'yb:ver', 'yb:log', 'yb:items'];

const SYNC_LUA = `
local since = tonumber(ARGV[1])
local now = tonumber(ARGV[4])
if ARGV[3] ~= '' then redis.call('HSET', KEYS[1], ARGV[2], ARGV[3]) end
local raw = redis.call('HGETALL', KEYS[1])
local pres = {}
for i = 1, #raw, 2 do
  local at = tonumber(string.match(raw[i+1], '^(%d+)|'))
  if at == nil or at < now - 45000 then redis.call('HDEL', KEYS[1], raw[i]) else table.insert(pres, raw[i+1]) end
end
local ver = tonumber(redis.call('GET', KEYS[2]) or '0')
local out = {}
if ver > since then
  local fields = redis.call('ZRANGEBYSCORE', KEYS[3], '(' .. since, '+inf')
  for i = 1, #fields, 400 do
    local chunk = {}
    for j = i, math.min(i + 399, #fields) do table.insert(chunk, fields[j]) end
    local vals = redis.call('HMGET', KEYS[4], unpack(chunk))
    for j = 1, #chunk do table.insert(out, chunk[j]); table.insert(out, vals[j] or '') end
  end
end
return {ver, pres, out}`;

const CHANGE_LUA = `
local ver = 0
for i = 1, #ARGV, 2 do
  ver = redis.call('INCR', KEYS[2])
  redis.call('HSET', KEYS[4], ARGV[i], ARGV[i + 1])
  redis.call('ZADD', KEYS[3], ver, ARGV[i])
end
return ver`;

async function redis(cmd) {
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error('Database: ' + (body.error || res.status));
  return body.result;
}

// --- local fallback (single process, saved to .data/state.json)
let local;
async function localState() {
  if (local) return local;
  try { local = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'state.json'), 'utf8')); }
  catch { local = { ver: 0, items: {}, log: {} }; }
  local.presence = {};
  return local;
}
let saveT;
function saveLocal() {
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const { presence, ...rest } = local;
    await fs.writeFile(path.join(DATA_DIR, 'state.json'), JSON.stringify(rest));
  }, 200);
}

/** Report presence and return everything that changed after version `since`. */
export async function sync(since, clientId, presence) {
  const now = Date.now();
  const pres = presence ? `${now}|${JSON.stringify(presence)}` : '';
  let ver, presList, flat;
  if (REDIS_URL) {
    [ver, presList, flat] = await redis(['EVAL', SYNC_LUA, K.length, ...K, String(since), clientId, pres, String(now)]);
  } else {
    const s = await localState();
    if (pres) s.presence[clientId] = pres;
    for (const [id, p] of Object.entries(s.presence)) if (parseInt(p, 10) < now - 45000) delete s.presence[id];
    presList = Object.values(s.presence);
    ver = s.ver;
    flat = [];
    for (const [k, v] of Object.entries(s.log)) if (v > since) flat.push(k, s.items[k]);
  }
  const changes = [];
  for (let i = 0; i < flat.length; i += 2) {
    try { changes.push({ key: flat[i], ...JSON.parse(flat[i + 1]) }); } catch { /* skip damaged */ }
  }
  const people = presList.map((p) => {
    try { const i = p.indexOf('|'); return { at: Number(p.slice(0, i)), ...JSON.parse(p.slice(i + 1)) }; } catch { return null; }
  }).filter(Boolean);
  return { ver: Number(ver), changes, people };
}

/** Apply changes [{key, value}] (value null = remove). Returns the new version. */
export async function change(list, by) {
  const at = Date.now();
  const args = [];
  for (const { key, value } of list) args.push(key, JSON.stringify({ v: value ?? null, by, at }));
  if (REDIS_URL) return Number(await redis(['EVAL', CHANGE_LUA, K.length, ...K, ...args]));
  const s = await localState();
  for (let i = 0; i < args.length; i += 2) {
    s.ver += 1;
    s.items[args[i]] = args[i + 1];
    s.log[args[i]] = s.ver;
  }
  saveLocal();
  return s.ver;
}

// ------------------------------------------------------------------ files
export const SAFE_PATH = /^(photos\/[a-zA-Z0-9-]{8,64}\.jpg|design\/[a-zA-Z0-9-]{8,64}\/[^\0\\]{1,300})$/;

export async function putFile(pathname, bytes, contentType) {
  if (BLOB_ON) {
    const { put } = await import('@vercel/blob');
    await put(pathname, Buffer.from(bytes), { access: 'private', allowOverwrite: true, contentType, addRandomSuffix: false });
    return;
  }
  const file = path.join(DATA_DIR, 'files', pathname);
  if (!file.startsWith(path.join(DATA_DIR, 'files') + path.sep)) throw new Error('Bad path');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, Buffer.from(bytes));
}

/** Returns { body: ReadableStream|Buffer, type } or null. */
export async function getFile(pathname) {
  if (BLOB_ON) {
    const { get } = await import('@vercel/blob');
    const r = await get(pathname, { access: 'private' });
    if (!r || r.statusCode !== 200) return null;
    return { body: r.stream, type: r.blob.contentType };
  }
  const file = path.join(DATA_DIR, 'files', pathname);
  if (!file.startsWith(path.join(DATA_DIR, 'files') + path.sep)) return null;
  try { return { body: await fs.readFile(file), type: null }; } catch { return null; }
}

const TYPES = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', json: 'application/json', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', css: 'text/css', md: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8' };
export const typeFor = (p) => TYPES[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

/** Vercel function export: dispatch by HTTP method. */
export function route(handlers) {
  return {
    fetch(request) {
      const h = handlers[request.method];
      return h ? h(request) : fail('Method not allowed', 405);
    },
  };
}
