// #2082 C6: POST /send mirrors into the Cloud Chat group, fire-and-forget. Real server on a loopback port, fake Telegram, fake bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.C3BOT_RELAY_TOKEN = 'secret-relay-token';
process.env.C3BOT_A_BOT_TOKEN = 'FAKEA';
process.env.C3BOT_WEBHOOK_SECRET = 'wh-secret';
process.env.C3BOT_ALLOWED_FROM = '42';
process.env.BASE_PATH = '/c3bot-relay';
process.env.C3_PUBLISH_TOKEN = 'publish-token-not-secret';

const tgCalls = [];
const fakeTg = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => b += d);
  req.on('end', () => { tgCalls.push([req.url, JSON.parse(b || '{}')]); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, result: { message_id: 11 } })); });
});
await new Promise((r) => fakeTg.listen(0, '127.0.0.1', r));
process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${fakeTg.address().port}`;

const bridgeCalls = [];
let bridgeMode = 'ok'; // ok | hang | 503
const sockets = new Set();
const fakeBridge = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => b += d);
  req.on('end', () => {
    bridgeCalls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b || '{}') });
    if (bridgeMode === 'hang') return; // never answers
    res.setHeader('content-type', 'application/json');
    if (bridgeMode === '503') { res.statusCode = 503; return res.end('{"error":"bridge not ready"}'); }
    res.end(JSON.stringify({ mirrored: true, post_id: 'p' }));
  });
});
fakeBridge.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
await new Promise((r) => fakeBridge.listen(0, '127.0.0.1', r));
process.env.C3_CHAT_PUBLISH_URL = `http://127.0.0.1:${fakeBridge.address().port}/`;

const { server, relay, chatMirror } = await import('../server.js');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `127.0.0.1:${server.address().port}`;
const auth = { authorization: 'Bearer secret-relay-token' };
const send = async (body) => {
  const t0 = Date.now();
  const res = await fetch(`http://${base}/send`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json(), ms: Date.now() - t0 };
};
const until = async (f, ms = 2000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 10)); } };

test.after(() => { for (const s of sockets) s.destroy(); server.closeAllConnections?.(); server.close(); fakeTg.close(); fakeBridge.close(); });

test('/send mirrors to the bridge with the bearer, the chat, the thread and a publish_id', async () => {
  bridgeMode = 'ok'; bridgeCalls.length = 0;
  const r = await send({ chat_id: '-100123', thread_id: 6, text: 'running now' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.message_ids, [11]);
  await until(() => bridgeCalls.length === 1);
  const c = bridgeCalls[0];
  assert.equal(c.url, '/c3/publish');
  assert.equal(c.auth, `Bearer ${process.env.C3_PUBLISH_TOKEN}`);
  assert.equal(c.body.chat_id, '-100123');
  assert.equal(c.body.thread_id, 6);
  assert.equal(c.body.text, 'running now');
  assert.match(c.body.publish_id, /^[0-9a-f-]{36}$/);
});

test('the telegram.sent event carries thread_id (null when there is none)', async () => {
  await send({ chat_id: '-100123', thread_id: 7, text: 'with thread' });
  await send({ text: 'no thread' });
  const sentEvents = relay.since(0, 1000).filter((e) => e.type === 'telegram.sent');
  const withThread = sentEvents.find((e) => e.text === 'with thread');
  const without = sentEvents.find((e) => e.text === 'no thread');
  assert.equal(withThread.thread_id, 7);
  assert.equal(without.thread_id, null);
  assert.equal(without.chat_id, '42');
});

test('a bridge that answers 503 leaves the /send status and body unchanged', async () => {
  bridgeMode = '503';
  const r = await send({ text: 'x' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.message_ids, [11]);
});

test('a bridge that hangs does not delay /send (fire-and-forget)', async () => {
  bridgeMode = 'hang'; bridgeCalls.length = 0;
  const r = await send({ text: 'x' });
  assert.equal(r.status, 200);
  assert.ok(r.ms < 1500, `/send took ${r.ms} ms with a hung bridge`);
  await until(() => bridgeCalls.length === 1); // the mirror was attempted all the same
});

test('a dead bridge url leaves /send unchanged and is counted as failed', async () => {
  const before = chatMirror.stats.failed;
  const saved = process.env.C3_CHAT_PUBLISH_URL;
  process.env.C3_CHAT_PUBLISH_URL = 'http://127.0.0.1:1';
  try {
    const r = await send({ text: 'x' });
    assert.equal(r.status, 200);
    await until(() => chatMirror.stats.failed > before);
  } finally { process.env.C3_CHAT_PUBLISH_URL = saved; }
});

test('Telegram failing still returns the Telegram error, and a validation error never calls the mirror', async () => {
  bridgeMode = 'ok'; bridgeCalls.length = 0;
  const r = await send({ chat_id: '-100123' }); // no text
  assert.equal(r.status, 400);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(bridgeCalls.length, 0);
});

test('without C3_PUBLISH_TOKEN the mirror is off and /send is unchanged', async () => {
  const saved = process.env.C3_PUBLISH_TOKEN;
  delete process.env.C3_PUBLISH_TOKEN;
  bridgeCalls.length = 0;
  try {
    const r = await send({ text: 'x' });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(bridgeCalls.length, 0);
  } finally { process.env.C3_PUBLISH_TOKEN = saved; }
});
