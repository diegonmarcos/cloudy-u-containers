// #2092 / #2103 push wake over the fleet's own ntfy (no Firebase). fetch is a stub; the topics are made up for the test.
// PLANTED DEFECTS: a wake that carries the item text or id, a topic that shows up in the status or a log line, an ntfy that is down
// blocking the caller, a burst of items producing one request per item instead of coalescing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWake, wakeConfig, TOPIC_RE } from '../wake.js';

const T1 = 'a'.repeat(64), T2 = 'b0'.repeat(20);
const ENV = { C3BOT_NTFY_URL: 'https://ntfy.mesh.example/', C3BOT_WAKE_TOPIC_S21PLUS: T1, C3BOT_WAKE_TOPIC_TABLET: T2 };
const item = { seq: 9, id: 'secret-id', kind: 'text', from: 'c3-bot', text: 'SECRET TEXT never in the wake' };
const ok = (status = 200) => ({ ok: status < 400, status });

test('config: every C3BOT_WAKE_TOPIC_<DEVICE> with an unguessable value; short, odd or missing values and a bad URL turn it off', () => {
  const c = wakeConfig(ENV);
  assert.equal(c.configured, true); assert.equal(c.url, 'https://ntfy.mesh.example');
  assert.deepEqual(c.topics.map((t) => t.device), ['s21plus', 'tablet']);
  assert.equal(wakeConfig({ ...ENV, C3BOT_WAKE_TOPIC_S21PLUS: 'short', C3BOT_WAKE_TOPIC_TABLET: 'x y' + 'z'.repeat(40) }).configured, false);
  assert.equal(wakeConfig({ C3BOT_WAKE_TOPIC_S21PLUS: T1 }).configured, false, 'no ntfy URL');
  assert.equal(wakeConfig({ C3BOT_NTFY_URL: 'https://h/path?x', C3BOT_WAKE_TOPIC_S21PLUS: T1 }).configured, false, 'a URL with a path or query is refused');
  assert.ok(TOPIC_RE.test(T1)); assert.ok(!TOPIC_RE.test('abc'));
});

test('not configured: skipped, no request', async () => {
  let n = 0; const w = createWake({ env: {}, fetchImpl: async () => { n++; return ok(); } });
  assert.deepEqual(await w.fire(item), { status: 'skipped', reason: 'not configured' }); assert.equal(n, 0); assert.equal(w.state, 'unconfigured');
});

test('one content-free POST per device topic: the body is the feed head only, never text or id; no redirect is followed', async () => {
  const seen = [];
  const w = createWake({ env: ENV, fetchImpl: async (url, init) => { seen.push({ url, init }); return ok(); } });
  assert.deepEqual(await w.fire(item), { status: 'ok', reason: '' });
  assert.deepEqual(seen.map((s) => s.url).sort(), [`https://ntfy.mesh.example/${T1}`, `https://ntfy.mesh.example/${T2}`].sort());
  for (const s of seen) {
    assert.equal(s.init.method, 'POST'); assert.equal(s.init.body, '9'); assert.equal(s.init.redirect, 'error');
    assert.equal(s.init.headers.firebase, 'no');
    const all = JSON.stringify(s.init);
    assert.ok(!all.includes('SECRET') && !all.includes('secret-id'), 'the wake carries no content');
  }
  assert.equal(w.stats.sent, 2); assert.equal(w.state, 'ready');
});

test('the status names how many devices, never a topic; a failure is a class, never the topic or URL', async () => {
  const logs = [];
  const w = createWake({ env: ENV, fetchImpl: async () => { throw new Error(`connect ECONNREFUSED https://ntfy.mesh.example/${T1}`); }, log: (o) => logs.push(JSON.stringify(o)) });
  const r = await w.fire(item);
  assert.deepEqual(r, { status: 'failed', reason: 'unreachable' });
  const st = JSON.stringify(w.status());
  assert.ok(!st.includes(T1) && !st.includes(T2)); assert.equal(w.status().devices, 2); assert.equal(w.state, 'error');
  for (const l of logs) assert.ok(!l.includes(T1) && !l.includes('ntfy.mesh'), l);
  const w5 = createWake({ env: ENV, fetchImpl: async () => ok(503), log: () => {} });
  assert.deepEqual(await w5.fire(item), { status: 'failed', reason: 'http 503' });
});

test('a hanging ntfy never blocks: fire resolves at the timeout and never rejects', async () => {
  const w = createWake({ env: ENV, timeoutMs: 50, log: () => {}, fetchImpl: (url, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(Object.assign(new Error('t'), { name: 'TimeoutError' })))) });
  const keep = setInterval(() => {}, 1000);   // AbortSignal.timeout is unref'd: keep the loop alive while the stub hangs
  const t0 = Date.now(); const r = await w.fire(item); clearInterval(keep);
  assert.equal(r.reason, 'timeout'); assert.ok(Date.now() - t0 < 2000);
});

test('a burst coalesces: while a wake is in flight, later items make exactly one more wake per topic with the newest head', async () => {
  const seen = []; let release; const gate = new Promise((r) => { release = r; });
  const w = createWake({ env: { C3BOT_NTFY_URL: 'https://n.example', C3BOT_WAKE_TOPIC_S21PLUS: T1 }, fetchImpl: async (url, init) => { seen.push(init.body); if (seen.length === 1) await gate; return ok(); } });
  const first = w.fire({ seq: 1 });
  await new Promise((r) => setImmediate(r));
  for (let s = 2; s <= 20; s++) void w.fire({ seq: s });
  release(); await first;
  assert.deepEqual(seen, ['1', '20']); assert.equal(w.stats.coalesced, 19);
});
