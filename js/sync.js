// Keeps this browser in step with the shared project.
//  - set(key, value): queued, sent in small batches, retried until the server has it
//  - every few seconds: report where I am, receive what others changed
// Each photo slot and each text box is its own item, so two people working on
// different things never overwrite each other. On the very same item, the last save wins.

const VISIBLE_MS = 2500;
const HIDDEN_MS = 20000;

export class Sync {
  constructor({ onChanges, onPeople, onStatus, onSignedOut, onProblem }) {
    Object.assign(this, { onChanges, onPeople, onStatus, onSignedOut, onProblem });
    this.since = 0;
    this.clientId = sessionStorage.getItem('yb-client') || crypto.randomUUID();
    sessionStorage.setItem('yb-client', this.clientId);
    this.pending = new Map();   // key -> value, not yet sent
    this.inflight = new Map();  // key -> value, sent, waiting for the answer
    this.presence = { page: null, focus: null };
    this.timer = 0;
    this.flushTimer = 0;
    this.failures = 0;
    this.stopped = false;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.pollSoon(0); });
    addEventListener('online', () => { this.pollSoon(0); this.flushSoon(0); });
    addEventListener('pagehide', () => this.flushNow(true));
    addEventListener('beforeunload', (e) => { if (this.pending.size || this.inflight.size) { e.preventDefault(); e.returnValue = ''; } });
  }

  /** First full load. Resolves with the initial changes list. */
  async start() {
    const first = await this.request('/api/sync', { since: 0, clientId: this.clientId, presence: this.presence });
    this.since = first.ver;
    this.onPeople(first.people.filter((p) => p.id !== this.clientId));
    this.pollSoon();
    return first.changes;
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }

  setPresence(p) {
    const changed = p.page !== this.presence.page || p.focus !== this.presence.focus;
    Object.assign(this.presence, p);
    if (changed) { clearTimeout(this.presT); this.presT = setTimeout(() => this.pollSoon(0), 400); }
  }

  set(key, value) {
    this.pending.set(key, value ?? null);
    this.status();
    this.flushSoon();
  }

  /** True when this browser has unsaved or in-flight work for the key. */
  busy(key) { return this.pending.has(key) || this.inflight.has(key); }

  status() {
    if (this.failures) this.onStatus('offline');
    else if (this.pending.size || this.inflight.size) this.onStatus('saving');
    else this.onStatus('saved');
  }

  flushSoon(ms = 600) {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flushNow(), ms);
  }

  async flushNow(leaving) {
    if (!this.pending.size || (this.inflight.size && !leaving)) return;
    const batch = new Map(this.pending);
    this.pending.clear();
    for (const [k, v] of batch) this.inflight.set(k, v);
    const changes = [...batch].map(([key, value]) => ({ key, value }));
    try {
      const res = await this.request('/api/change', { changes }, leaving);
      if (res && res.ver) this.failures = 0;
      for (const k of batch.keys()) if (this.inflight.get(k) === batch.get(k)) this.inflight.delete(k);
    } catch (e) {
      // put them back unless something newer was typed meanwhile
      for (const [k, v] of batch) { this.inflight.delete(k); if (!this.pending.has(k)) this.pending.set(k, v); }
      if (e.status === 401 || e.status === 503) return;
      this.failures++;
      this.flushSoon(Math.min(30000, 1000 * 2 ** this.failures));
    }
    this.status();
    if (this.pending.size) this.flushSoon(200);
  }

  pollSoon(ms) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), ms ?? (document.hidden ? HIDDEN_MS : VISIBLE_MS));
  }

  async poll() {
    if (this.stopped) return;
    try {
      const res = await this.request('/api/sync', { since: this.since, clientId: this.clientId, presence: this.presence });
      this.since = Math.max(this.since, res.ver);
      // ignore echoes of what this browser is still saving: its own value is newer
      const changes = res.changes.filter((c) => !this.busy(c.key));
      if (changes.length) this.onChanges(changes);
      this.onPeople(res.people.filter((p) => p.id !== this.clientId));
      if (this.failures) { this.failures = 0; this.flushSoon(0); }
      this.status();
    } catch (e) {
      if (e.status === 401 || e.status === 503) return;
      this.failures++;
      this.status();
    }
    this.pollSoon(this.failures ? Math.min(30000, 2000 * this.failures) : undefined);
  }

  async request(url, body, keepalive) {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: !!keepalive });
    } catch {
      const err = new Error('You seem to be offline.'); err.status = 0; throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { this.stop(); this.onSignedOut(); }
    if (res.status === 503) { this.stop(); this.onProblem(data.error); }
    if (!res.ok) { const err = new Error(data.error || `Server error (${res.status})`); err.status = res.status; throw err; }
    return data;
  }
}

/** Upload one file. */
export async function uploadFile(pathname, blob) {
  let res;
  try { res = await fetch('/api/upload?p=' + encodeURIComponent(pathname), { method: 'POST', body: blob }); }
  catch { throw new Error('Upload failed: you seem to be offline.'); }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Upload failed (${res.status})`);
  }
}

export const fileUrl = (pathname) => '/api/file?p=' + encodeURIComponent(pathname);
