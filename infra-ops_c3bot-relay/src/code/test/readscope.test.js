// #2065 read scope: C3BOT_RELAY_READ_TOKEN reads (/poll, /events) and holds the lease (/claim, /release), nothing else.
// Real server on a loopback ephemeral port (CI only, build.json tests.relay). No Telegram token: /send would answer 503,
// so a 403 on /send proves the scope check ran first.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
process.env.C3BOT_RELAY_TOKEN = 'full-relay-token';
process.env.C3BOT_RELAY_READ_TOKEN = 'read-only-relay-token';
process.env.READ_RATE_PER_MIN = '20';
process.env.READ_MAX_WAITERS = '2';
process.env.C3BOT_ALLOWED_FROM = '42';
process.env.BASE_PATH = '/c3bot-relay';
delete process.env.C3BOT_A_BOT_TOKEN;

const logs = [];
const origLog = console.log;
console.log = (...a) => { logs.push(a.join(' ')); };

const { server, relay, readLimiter } = await import('../server.js');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/c3bot-relay`;
const READ = { authorization: 'Bearer read-only-relay-token' };
const READ_HDR = `Authorization: ${READ.authorization}\r\n\r\n`;
// The public c3-pvt shape: the edge gate's fleet bearer in Authorization, the relay read token in X-Relay-Authorization.
const PUBLIC = { authorization: 'Bearer fleet-edge-bearer', 'x-relay-authorization': 'Bearer read-only-relay-token' };
const inject = (id, text) => relay.ingestUpdate({ update_id: id, message: { message_id: id, date: 1, chat: { id: 42 }, from: { id: 42 }, text } });
const post = (path, headers, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test.beforeEach(() => readLimiter.reset());
test.after(() => { console.log = origLog; server.closeAllConnections?.(); server.close(); });

test('health reports the read token as configured (never its value)', async () => {
  const j = await (await fetch(`${base}/health`)).json();
  assert.equal(j.readTokenConfigured, true);
  assert.ok(!JSON.stringify(j).includes('read-only-relay-token'));
});

test('read token: long-poll on the mesh shape (Authorization) and the public shape (X-Relay-Authorization)', async () => {
  inject(101, 'hello read');
  for (const h of [READ, PUBLIC]) {
    const r = await fetch(`${base}/poll?after=0&wait=0`, { headers: h });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.ok(j.events.some((e) => e.text === 'hello read'));
  }
});

test('read token: a published event wakes a waiting long-poll in under 2 s', async () => {
  const head = relay.cursor;
  const t0 = Date.now();
  const pending = fetch(`${base}/poll?after=${head}&wait=50`, { headers: PUBLIC }).then((r) => r.json());
  setTimeout(() => inject(102, 'instant'), 100);
  const j = await pending;
  const ms = Date.now() - t0;
  assert.equal(j.events[0].text, 'instant');
  assert.ok(ms < 2000, `long-poll took ${ms} ms`);
});

test('read token: claim, lease snapshot and release are allowed', async () => {
  const c = await (await post('/claim', PUBLIC, { session: 'c3:READ01', ttl: 60 })).json();
  assert.equal(c.granted, true);
  assert.equal((await fetch(`${base}/claim`, { headers: READ })).status, 200);
  const r = await (await post('/release', READ, { session: 'c3:READ01' })).json();
  assert.equal(r.released, true);
});

test('read token cannot send, in either header', async () => {
  for (const h of [READ, PUBLIC]) {
    const r = await post('/send', h, { text: 'should never go out' });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /read-only/);
  }
});

test('read token is never accepted in the URL', async () => {
  assert.equal((await fetch(`${base}/poll?after=0&wait=0&token=read-only-relay-token`)).status, 401);
});

test('read token cannot open /ws (it carries send frames)', async () => {
  const port = server.address().port;
  const line = await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(
      'GET /c3bot-relay/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` + READ_HDR));
    let b = ''; s.on('data', (d) => { b += d; }); s.on('close', () => resolve(b.split('\r\n')[0])); s.on('error', reject);
  });
  assert.match(line, /401/);
});

test('a wrong read token and the fleet bearer alone are refused', async () => {
  assert.equal((await fetch(`${base}/poll?wait=0`, { headers: { 'x-relay-authorization': 'Bearer nope' } })).status, 401);
  assert.equal((await fetch(`${base}/poll?wait=0`, { headers: { authorization: 'Bearer fleet-edge-bearer' } })).status, 401);
});

test('the relay token still has full scope in either header', async () => {
  const r = await post('/send', { 'x-relay-authorization': 'Bearer full-relay-token' }, { text: 'x' });
  assert.equal(r.status, 503); // past the scope check; no bot token in this test
});

test('read scope is rate-limited per minute', async () => {
  const codes = [];
  for (let i = 0; i < 22; i++) codes.push((await fetch(`${base}/claim`, { headers: READ })).status);
  assert.equal(codes.filter((c) => c === 200).length, 20);
  assert.equal(codes.at(-1), 429);
});

test('read scope caps concurrent long-poll waiters', async () => {
  const head = relay.cursor;
  const a = fetch(`${base}/poll?after=${head}&wait=5`, { headers: READ });
  const b = fetch(`${base}/poll?after=${head}&wait=5`, { headers: READ });
  await new Promise((r) => setTimeout(r, 150));
  const c = await fetch(`${base}/poll?after=${head}&wait=5`, { headers: READ });
  assert.equal(c.status, 429);
  inject(103, 'release waiters');
  assert.equal((await a).status, 200); assert.equal((await b).status, 200);
});

test('publish probe: relay token only; the event wakes a read-scope long-poll in under 2 s and is not an owner message', async () => {
  assert.equal((await post('/publish', READ, { nonce: 'n1' })).status, 403);
  assert.equal((await post('/publish', { authorization: 'Bearer full-relay-token' }, { nonce: 'bad nonce/x' })).status, 400);
  const head = relay.cursor;
  const t0 = Date.now();
  const pending = fetch(`${base}/poll?after=${head}&wait=50`, { headers: PUBLIC }).then((r) => r.json());
  setTimeout(() => post('/publish', { authorization: 'Bearer full-relay-token' }, { nonce: 'probe-1' }), 100);
  const j = await pending;
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(j.events[0].type, 'relay.test');
  assert.equal(j.events[0].nonce, 'probe-1');
});

test('e2e-longpoll.mjs passes against a live relay (tokens in env, never argv) and never prints a token', async () => {
  const script = fileURLToPath(new URL('../e2e-longpoll.mjs', import.meta.url));
  const run = (extra) => new Promise((resolve) => execFile(process.execPath, [script], {
    env: { PATH: process.env.PATH, E2E_URL: base, C3BOT_RELAY_TOKEN: 'full-relay-token', ...extra }, timeout: 45000,
  }, (err, stdout) => resolve({ code: err ? err.code : 0, out: String(stdout) })));
  const a = await run({ C3BOT_RELAY_READ_TOKEN: 'read-only-relay-token' });
  const ra = JSON.parse(a.out.trim().split('\n').pop());
  assert.equal(a.code, 0, a.out);
  assert.equal(ra.ok, true); assert.equal(ra.scope, 'read'); assert.equal(ra.readSendRefused, true); assert.ok(ra.ms < 2000);
  assert.ok(!a.out.includes('read-only-relay-token') && !a.out.includes('full-relay-token'));
  readLimiter.reset();
  const b = await run({ E2E_MAX_MS: '0' }); // mutation: an impossible bound must fail the check
  assert.equal(b.code, 1);
});

test('read-scope calls are logged, without the token or the query string', async () => {
  await fetch(`${base}/poll?after=0&wait=0`, { headers: PUBLIC, });
  await new Promise((r) => setTimeout(r, 50));
  const access = logs.filter((l) => l.includes('"log":"access"'));
  assert.ok(access.some((l) => l.includes('"scope":"read"') && l.includes('"p":"/poll"') && l.includes('"st":200')));
  assert.ok(access.some((l) => l.includes('"st":403')));
  assert.ok(access.some((l) => l.includes('"st":401')));
  for (const l of logs) { assert.ok(!l.includes('read-only-relay-token')); assert.ok(!l.includes('full-relay-token')); assert.ok(!l.includes('after=')); }
});
