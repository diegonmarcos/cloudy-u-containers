// #2092 P2/P3/P6: the feed over HTTP on a real server (loopback). Roles: relay token publishes and reads, the feed token reads, votes
// and writes as the owner and nothing else, the read token has no feed. /send fans out to Telegram, the Cloud Chat mirror AND the feed;
// PLANTED DEFECT: Cloud Chat down (hang, 503, refused) must not stop Telegram or the feed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.C3BOT_RELAY_TOKEN = 'full-relay-token';
process.env.C3BOT_RELAY_READ_TOKEN = 'read-only-relay-token';
process.env.C3BOT_FEED_TOKEN = 'feed-reader-token';
process.env.C3BOT_A_BOT_TOKEN = 'FAKEA';
process.env.C3BOT_WEBHOOK_SECRET = 'wh-secret';
process.env.C3BOT_ALLOWED_FROM = '4242';
process.env.BASE_PATH = '/c3bot-relay';
process.env.C3_PUBLISH_TOKEN = 'publish-token-not-secret';

const tgCalls = [];
let tgMode = 'ok';
const fakeTg = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => b += d);
  req.on('end', () => { tgCalls.push([req.url, JSON.parse(b || '{}')]); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(tgMode === 'ok' ? { ok: true, result: { message_id: 11 } } : { ok: false, description: 'telegram down' })); });
});
await new Promise((r) => fakeTg.listen(0, '127.0.0.1', r));
process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${fakeTg.address().port}`;

let bridgeMode = 'ok'; const sockets = new Set(); const bridgeCalls = [];
const fakeBridge = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => b += d);
  req.on('end', () => { bridgeCalls.push(req.url); if (bridgeMode === 'hang') return; res.setHeader('content-type', 'application/json'); if (bridgeMode === '503') { res.statusCode = 503; return res.end('{}'); } res.end('{"mirrored":true}'); });
});
fakeBridge.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
await new Promise((r) => fakeBridge.listen(0, '127.0.0.1', r));
process.env.C3_CHAT_PUBLISH_URL = `http://127.0.0.1:${fakeBridge.address().port}/`;

const { server, relay, feed, readLimiter } = await import('../server.js');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/c3bot-relay`;
const FULL = { authorization: 'Bearer full-relay-token' };
const FEED = { authorization: 'Bearer feed-reader-token' };
const PUBLIC = { authorization: 'Bearer fleet-edge-bearer', 'x-relay-authorization': 'Bearer feed-reader-token' };
const call = (path, headers, body, method) => fetch(`${base}${path}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const GROUP = '-100777';

test.beforeEach(() => readLimiter.reset());
test.after(() => { for (const s of sockets) s.destroy(); server.closeAllConnections?.(); server.close(); fakeTg.close(); fakeBridge.close(); });

test('publish needs the relay token; the feed token and the read token are refused', async () => {
  assert.equal((await call('/feed/publish', {}, { id: 'n1', kind: 'text', text: 'x' })).status, 401);
  assert.equal((await call('/feed/publish', FEED, { id: 'n1', kind: 'text', text: 'x' })).status, 403);
  assert.equal((await call('/feed/publish', { authorization: 'Bearer read-only-relay-token' }, { id: 'n1', kind: 'text', text: 'x' })).status, 403);
  assert.equal((await call('/feed', { authorization: 'Bearer read-only-relay-token' })).status, 403, 'the session read token has no feed');
  const r = await call('/feed/publish', FULL, { id: 'n1', kind: 'text', chat_id: GROUP, thread_id: 7, text: '[c3:abc123] shipped' });
  assert.equal(r.status, 200);
  const j = await r.json(); assert.deepEqual([j.duplicate, j.topic, j.surface], [false, 'done', 'group']);
  assert.equal((await (await call('/feed/publish', FULL, { id: 'n1', kind: 'text', text: 'again' })).json()).duplicate, true);
});

test('the feed token reads the feed with topics, on the mesh header and on the public header; /send, /ws routes stay shut', async () => {
  for (const h of [FEED, PUBLIC]) {
    const j = await (await call('/feed?after=0', h)).json();
    assert.equal(j.ok, true); assert.ok(j.items.some((i) => i.id === 'n1' && i.topic === 'done'));
    assert.deepEqual(j.topics.map((t) => t.key), ['summary', 'questions', 'approvals', 'running', 'waiting', 'done']);
  }
  for (const [p, b] of [['/send', { text: 'x' }], ['/publish', { nonce: 'n' }], ['/polls/register', { poll_id: 'p' }], ['/claim', {}]]) assert.equal((await call(p, FEED, b)).status, 403, p);
  assert.equal((await call('/poll?wait=0', FEED)).status, 403);
  assert.equal((await fetch(`${base}/feed?token=feed-reader-token`)).status, 401, 'never accepted in a URL');
});

test('poll item: Cloud SI answers it, the item shows the choice and sessions get a cloudchat.poll_answer from cloud-si', async () => {
  await call('/feed/publish', FULL, { id: 'poll1', kind: 'poll', chat_id: GROUP, thread_id: 27, question: '[c3:abc123] Deploy api?', options: ['Approve', 'Deny', 'Later'], telegram_poll_id: 'TG1' });
  const head = relay.cursor;
  const r = await (await call('/feed/answer', FEED, { poll_id: 'poll1', option_ids: [0] })).json();
  assert.deepEqual(r.chosen, [0]);
  const ev = relay.since(head).find((e) => e.type === 'cloudchat.poll_answer');
  assert.deepEqual([ev.source, ev.options, ev.question, ev.thread_id], ['cloud-si', ['Approve'], '[c3:abc123] Deploy api?', 27]);
  assert.deepEqual(feed.byId.get('poll1').poll.chosen, [0]);
  assert.equal((await call('/feed/answer', FEED, { poll_id: 'nope', option_ids: [0] })).status, 404);
  // a Telegram vote on the linked poll updates the feed item too
  relay.registerPoll({ poll_id: 'TG1', chat_id: GROUP, thread_id: 27, message_id: 70, question: 'q', options: ['Approve', 'Deny', 'Later'] });
  relay.ingestUpdate({ update_id: 5, poll_answer: { poll_id: 'TG1', option_ids: [1], user: { id: 4242 } } });
  assert.deepEqual(feed.byId.get('poll1').poll.chosen, [1]);
});

test('the owner writes in Cloud SI: a feed item and an owner message for the sessions; a reply routes by the replied-to tag', async () => {
  const head = relay.cursor;
  await call('/feed/publish', FULL, { id: 'q1', kind: 'text', chat_id: GROUP, thread_id: 5, text: '[c3:abc123] which stack?' });
  const r = await (await call('/feed/send', FEED, { text: 'the new one', reply_to: 'q1' })).json();
  const ev = relay.since(head).find((e) => e.type === 'telegram.message');
  assert.deepEqual([ev.source, ev.text, ev.thread_id, ev.from.id], ['cloud-si', 'the new one', 5, 4242]);
  assert.match(ev.update.message.reply_to_message.text, /\[c3:abc123\]/);
  assert.deepEqual([feed.byId.get(r.id).kind, feed.byId.get(r.id).from, feed.byId.get(r.id).reply_to], ['owner', 'me', 'q1']);
  assert.equal((await call('/feed/send', FEED, { text: '  ' })).status, 400);
});

test('the owner writes to a group topic by its key, no chat id needed (the group is learned from the feed)', async () => {
  await call('/feed/publish', FULL, { id: 'learn1', kind: 'text', chat_id: GROUP, thread_id: 6, text: 'x' });
  const head = relay.cursor;
  const r = await (await call('/feed/send', FEED, { text: 'status?', topic: 'running' })).json();
  const it = feed.byId.get(r.id);
  assert.deepEqual([it.surface, it.chat_id, it.thread_id, it.topic], ['group', GROUP, 6, 'running']);
  assert.equal(relay.since(head).find((e) => e.type === 'telegram.message').thread_id, 6);
  assert.equal(feed.byId.get((await (await call('/feed/send', FEED, { text: 'x', topic: 'topic-99' })).json()).id).thread_id, 99);
  assert.equal(feed.byId.get((await (await call('/feed/send', FEED, { text: 'dm' })).json()).id).surface, 'dm');
});

test('the owner reacts to an item and takes it back; the item moves to the head', async () => {
  await call('/feed/publish', FULL, { id: 'r1', kind: 'text', text: 'react to me' });
  const a = await (await call('/feed/react', FEED, { id: 'r1', emoji: 'thumbsup' })).json();
  assert.deepEqual(a.reactions, ['thumbsup']); assert.equal(feed.since(0).at(-1).id, 'r1');
  assert.deepEqual((await (await call('/feed/react', FEED, { id: 'r1', emoji: 'tada' })).json()).reactions, ['thumbsup', 'tada']);
  assert.deepEqual((await (await call('/feed/react', FEED, { id: 'r1', emoji: 'thumbsup', on: false })).json()).reactions, ['tada']);
  assert.equal((await call('/feed/react', FEED, { id: 'r1', emoji: 'No Way!' })).status, 404);
  assert.equal((await call('/feed/react', FEED, { id: 'nope', emoji: 'tada' })).status, 404);
});

test('files: publish raw bytes, the feed token downloads them as an attachment', async () => {
  const q = new URLSearchParams({ id: 'file1', chat_id: GROUP, thread_id: '5', filename: 'details.md', mime: 'text/markdown', caption: Buffer.from('details').toString('base64') });
  const r = await fetch(`${base}/feed/publish/file?${q}`, { method: 'POST', headers: FULL, body: Buffer.from('# plan') });
  assert.equal(r.status, 200);
  const it = feed.byId.get('file1'); assert.deepEqual([it.file.name, it.file.size, it.text, it.topic], ['details.md', 6, 'details', 'questions']);
  const g = await fetch(`${base}/feed/file/file1`, { headers: FEED });
  assert.equal(await g.text(), '# plan'); assert.match(g.headers.get('content-disposition'), /attachment/); assert.equal(g.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/feed/file/nope`, { headers: FEED })).status, 404);
  assert.equal((await fetch(`${base}/feed/file/file1`)).status, 401);
});

test('the owner sends an attachment from Cloud SI: owner file item, downloadable, one owner message for the sessions', async () => {
  const head = relay.cursor;
  const q = new URLSearchParams({ id: 'of1', topic: 'questions', filename: '../plan.txt', mime: 'text/plain', caption: Buffer.from('see this').toString('base64') });
  const post = (qq, h, body) => fetch(`${base}/feed/send/file?${qq}`, { method: 'POST', headers: h, body });
  const r = await post(q, FEED, Buffer.from('owner bytes'));
  assert.equal(r.status, 200);
  const it = feed.byId.get('of1');
  assert.deepEqual([it.kind, it.from, it.surface, it.topic, it.file.size, it.file.name, it.text], ['owner', 'me', 'group', 'questions', 11, '.._plan.txt', 'see this']);
  assert.equal(await (await fetch(`${base}/feed/file/of1`, { headers: FEED })).text(), 'owner bytes');
  const ev = relay.since(head).filter((e) => e.type === 'telegram.message' && e.source === 'cloud-si');
  assert.equal(ev.length, 1); assert.match(ev[0].text, /^\[attachment \.\._plan\.txt, text\/plain, 11 bytes, feed file of1\] see this$/); assert.equal(ev[0].thread_id, 5);
  // the same id again is a no-op; an empty body, no token and the read token are refused
  const d = await (await post(q, FEED, Buffer.from('owner bytes'))).json(); assert.equal(d.duplicate, true);
  assert.equal(relay.since(head).filter((e) => e.source === 'cloud-si').length, 1);
  assert.equal((await post(new URLSearchParams({ id: 'of2' }), FEED, Buffer.alloc(0))).status, 400);
  assert.equal((await post(q, {}, Buffer.from('x'))).status, 401);
  // over the cap: the relay cuts the upload (413 or a closed socket) and stores nothing
  const big = await post(new URLSearchParams({ id: 'of3' }), FEED, Buffer.alloc(5 * 1024 * 1024 + 1)).then((x) => x.status, () => 413);
  assert.equal(big, 413); assert.equal(feed.byId.has('of3'), false);
});

test('long-poll: GET /feed waits and wakes on a new item', async () => {
  const head = feed.cursor; const t0 = Date.now();
  const p = call(`/feed?after=${head}&wait=20`, FEED).then((r) => r.json());
  setTimeout(() => call('/feed/publish', FULL, { id: `lp-${head}`, kind: 'text', text: 'wake' }), 40);
  const j = await p;
  assert.deepEqual(j.items.map((i) => i.id), [`lp-${head}`]); assert.ok(Date.now() - t0 < 2000);
});

test('PLANTED DEFECT: Cloud Chat down (503, hang) must not stop Telegram or the feed on /send', async () => {
  for (const mode of ['503', 'hang']) {
    bridgeMode = mode; tgCalls.length = 0; const before = feed.items.length;
    const t0 = Date.now();
    const r = await call('/send', FULL, { chat_id: GROUP, thread_id: 6, text: `[c3:abc123] running ${mode}` });
    assert.equal(r.status, 200, `telegram still sent with cloud chat ${mode}`);
    assert.ok(Date.now() - t0 < 2500, 'not held by the mirror');
    assert.equal(tgCalls.filter(([u]) => u.endsWith('/sendMessage')).length, 1);
    const added = feed.items.slice(before);
    assert.equal(added.length, 1, 'the feed took it'); assert.deepEqual([added[0].topic, added[0].text], ['running', `[c3:abc123] running ${mode}`]);
  }
  bridgeMode = 'ok';
});

test('Telegram down must not stop the feed: /send answers 502 and the feed still has the message', async () => {
  tgMode = 'down'; const before = feed.items.length;
  const r = await call('/send', FULL, { chat_id: GROUP, thread_id: 7, text: 'done while telegram is down' });
  assert.equal(r.status, 502);
  assert.equal(feed.items.length, before + 1);
  tgMode = 'ok';
});

test('feed status (relay token only) reports the feed and FCM state without any secret; /health keeps its shape', async () => {
  assert.equal((await call('/feed/status', FEED)).status, 403);
  const h = await (await fetch(`${base}/health`)).json(); assert.equal(h.feed, undefined); assert.equal(h.fcm, undefined);
  const j = await (await call('/feed/status', FULL)).json();
  assert.equal(j.feedTokenConfigured, true); assert.equal(j.fcm.state, 'unconfigured'); assert.ok(j.feed.items > 0);
  assert.ok(!JSON.stringify(j).includes('feed-reader-token'));
});
