// #2103 P6 server half: feed edit (versions kept), delete (tombstone) and multi-reactor reactions, over HTTP on a real loopback
// server; plus the ntfy wake wiring (#2092/#2103). PLANTED DEFECTS: the owner editing a c3-bot message, the relay editing an owner
// message, an edit that loses the earlier text, a delete that removes the item or its file, a tombstone in search, a second reactor
// replacing the first, the feed token reacting as someone else, a wake for the owner's own message, a wake that names the text.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const T1 = 'c'.repeat(64);
const ntfyCalls = [];
const fakeNtfy = http.createServer((req, res) => { let b = ''; req.on('data', (d) => b += d); req.on('end', () => { ntfyCalls.push({ url: req.url, body: b }); res.end('{}'); }); });
await new Promise((r) => fakeNtfy.listen(0, '127.0.0.1', r));

process.env.NODE_ENV = 'test';
process.env.C3BOT_RELAY_TOKEN = 'full-relay-token';
process.env.C3BOT_FEED_TOKEN = 'feed-reader-token';
process.env.C3BOT_ALLOWED_FROM = '4242';
process.env.BASE_PATH = '/c3bot-relay';
process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:9';
process.env.C3BOT_NTFY_URL = `http://127.0.0.1:${fakeNtfy.address().port}`;
process.env.C3BOT_WAKE_TOPIC_S21PLUS = T1;

const { server, relay, feed, readLimiter, wake } = await import('../server.js');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/c3bot-relay`;
const FULL = { authorization: 'Bearer full-relay-token' };
const FEED = { authorization: 'Bearer feed-reader-token' };
const call = (path, headers, body) => fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const j = async (r) => [r.status, await r.json()];
const settle = () => new Promise((r) => setTimeout(r, 120));

test.beforeEach(() => readLimiter.reset());
test.after(() => { server.closeAllConnections?.(); server.close(); fakeNtfy.close(); });

test('the owner edits its own message: new seq, rev up, earlier text kept in versions, the sessions get feed.edit', async () => {
  const sent = await (await call('/feed/send', FEED, { text: 'first draft', id: 'own-e1' })).json();
  const head = relay.cursor;
  const [st, e] = await j(await call('/feed/edit', FEED, { id: 'own-e1', text: 'second draft' }));
  assert.equal(st, 200); assert.equal(e.changed, true); assert.ok(e.seq > sent.seq); assert.equal(e.versions, 1);
  const it = feed.byId.get('own-e1');
  assert.equal(it.text, 'second draft'); assert.equal(it.rev, 2); assert.ok(it.edited_at);
  assert.deepEqual(it.versions.map((v) => [v.rev, v.text]), [[1, 'first draft']]);
  await call('/feed/edit', FEED, { id: 'own-e1', text: 'third' });
  assert.deepEqual(feed.byId.get('own-e1').versions.map((v) => v.text), ['first draft', 'second draft'], 'every earlier text is kept');
  const ev = relay.since(head).filter((x) => x.type === 'feed.edit');
  assert.deepEqual(ev.map((x) => [x.source, x.id, x.text, x.previous]), [['cloud-si', 'own-e1', 'second draft', 'first draft'], ['cloud-si', 'own-e1', 'third', 'second draft']]);
  const same = await (await call('/feed/edit', FEED, { id: 'own-e1', text: '  third ' })).json();
  assert.equal(same.changed, false); assert.equal(same.event, null);
  assert.equal((await call('/feed/edit', FEED, { id: 'own-e1', text: '  ' })).status, 400);
});

test('only the author: the owner never edits or deletes a c3-bot message, the relay never an owner message; polls never edit', async () => {
  await call('/feed/publish', FULL, { id: 'bot-e1', kind: 'text', text: 'from the bot' });
  await call('/feed/send', FEED, { text: 'mine', id: 'own-e2' });
  assert.equal((await call('/feed/edit', FEED, { id: 'bot-e1', text: 'hijack' })).status, 403);
  assert.equal((await call('/feed/delete', FEED, { id: 'bot-e1' })).status, 403);
  assert.equal((await call('/feed/edit', FULL, { id: 'own-e2', text: 'hijack' })).status, 403);
  assert.equal((await call('/feed/delete', FULL, { id: 'own-e2' })).status, 403);
  assert.equal(feed.byId.get('bot-e1').text, 'from the bot'); assert.equal(feed.byId.get('own-e2').text, 'mine');
  const [st, e] = await j(await call('/feed/edit', FULL, { id: 'bot-e1', text: 'bot corrected' }));
  assert.equal(st, 200); assert.equal(e.event, null, 'a bot edit is not an owner event');
  await call('/feed/publish', FULL, { id: 'poll-e1', kind: 'poll', question: 'q?', options: ['a', 'b'] });
  assert.equal((await call('/feed/edit', FULL, { id: 'poll-e1', text: 'other' })).status, 409);
  assert.equal((await call('/feed/edit', FEED, { id: 'nope', text: 'x' })).status, 404);
  assert.equal((await call('/feed/edit', { authorization: 'Bearer nope' }, { id: 'own-e2', text: 'x' })).status, 401);
});

test('delete is a tombstone: the item stays with its history, its file bytes stay for the sessions, search skips it', async () => {
  await call('/feed/send', FEED, { text: 'findme tombstone text', id: 'own-d1' });
  assert.equal((await (await call('/feed/search?q=findme', FEED)).json()).items.length, 1);
  const head = relay.cursor;
  const [st, d] = await j(await call('/feed/delete', FEED, { id: 'own-d1' }));
  assert.equal(st, 200); assert.deepEqual([d.changed, d.deleted], [true, true]);
  const it = feed.byId.get('own-d1');
  assert.ok(it, 'nothing is hard-deleted'); assert.equal(it.deleted, true); assert.equal(it.deleted_by, 'me'); assert.equal(it.text, '');
  assert.deepEqual(it.versions.map((v) => v.text), ['findme tombstone text']);
  assert.equal(feed.since(0).at(-1).id, 'own-d1', 'the tombstone takes a new seq so every reader replaces it');
  assert.equal((await (await call('/feed/search?q=findme', FEED)).json()).items.length, 0);
  assert.equal(relay.since(head).filter((x) => x.type === 'feed.delete').length, 1);
  const again = await (await call('/feed/delete', FEED, { id: 'own-d1' })).json();
  assert.equal(again.changed, false);
  assert.equal((await call('/feed/edit', FEED, { id: 'own-d1', text: 'back' })).status, 409);
  assert.equal((await call('/feed/react', FEED, { id: 'own-d1', emoji: 'tada' })).status, 409);
  // a deleted owner file: the feed token gets 410, the relay token (the sessions) still reads the bytes
  const q = new URLSearchParams({ id: 'own-f1', filename: 'a.txt', mime: 'text/plain' });
  assert.equal((await fetch(`${base}/feed/send/file?${q}`, { method: 'POST', headers: FEED, body: Buffer.from('bytes kept') })).status, 200);
  await call('/feed/delete', FEED, { id: 'own-f1' });
  assert.equal((await fetch(`${base}/feed/file/own-f1`, { headers: FEED })).status, 410);
  const r = await fetch(`${base}/feed/file/own-f1`, { headers: FULL });
  assert.equal(r.status, 200); assert.equal(await r.text(), 'bytes kept');
  assert.equal(feed.byId.get('own-f1').file.name, 'a.txt');
});

test('reactions are multi-reactor: owner and sessions on one emoji, each takes back only its own; the feed token is always me', async () => {
  await call('/feed/publish', FULL, { id: 'rx1', kind: 'text', text: 'react' });
  await call('/feed/react', FEED, { id: 'rx1', emoji: 'thumbsup' });
  const [, b] = await j(await call('/feed/react', FULL, { id: 'rx1', emoji: 'thumbsup', by: 'c3:abc123' }));
  assert.deepEqual(b.reactors, [{ emoji: 'thumbsup', by: ['me', 'c3:abc123'] }]); assert.deepEqual(b.reactions, ['thumbsup']);
  const [, c] = await j(await call('/feed/react', FULL, { id: 'rx1', emoji: 'tada' }));
  assert.deepEqual(c.reactors, [{ emoji: 'thumbsup', by: ['me', 'c3:abc123'] }, { emoji: 'tada', by: ['c3-bot'] }]);
  const [, d] = await j(await call('/feed/react', FEED, { id: 'rx1', emoji: 'thumbsup', on: false, by: 'c3:abc123' }));
  assert.deepEqual(d.reactors, [{ emoji: 'thumbsup', by: ['c3:abc123'] }, { emoji: 'tada', by: ['c3-bot'] }], 'the feed token removed only me, its by was ignored');
  const [, e] = await j(await call('/feed/react', FULL, { id: 'rx1', emoji: 'thumbsup', on: false, by: 'c3:abc123' }));
  assert.deepEqual(e.reactions, ['tada']);
  assert.equal((await call('/feed/react', FULL, { id: 'rx1', emoji: 'tada', by: 'bad reactor!' })).status, 404);
  assert.equal((await call('/feed/react', FEED, { id: 'rx1' })).status, 404, 'no emoji is refused');
});

test('an item stored before P6 (names only) reads as reacted by the owner and keeps them on the next reaction', async () => {
  await call('/feed/publish', FULL, { id: 'old1', kind: 'text', text: 'old' });
  feed.byId.get('old1').reactions = ['heart', null, 'Bad'];
  const [, r] = await j(await call('/feed/react', FULL, { id: 'old1', emoji: 'heart', by: 'c3-bot' }));
  assert.deepEqual(r.reactors, [{ emoji: 'heart', by: ['me', 'c3-bot'] }]);
});

test('wake: a new c3-bot item wakes the device topic with the head only; the owner\'s own message and reactions do not', async () => {
  await settle(); ntfyCalls.length = 0;
  const p = await (await call('/feed/publish', FULL, { id: 'wk1', kind: 'text', text: 'WAKE SECRET TEXT' })).json();
  await settle();
  assert.deepEqual(ntfyCalls, [{ url: `/${T1}`, body: String(p.seq) }]);
  ntfyCalls.length = 0;
  await call('/feed/send', FEED, { text: 'my own' });
  await call('/feed/react', FEED, { id: 'wk1', emoji: 'tada' });
  await settle();
  assert.deepEqual(ntfyCalls, [], 'the owner never wakes itself');
  await call('/feed/edit', FULL, { id: 'wk1', text: 'bot fixed it' });
  await settle();
  assert.equal(ntfyCalls.length, 1, 'a c3-bot edit wakes');
  const st = await (await call('/feed/status', FULL)).json();
  assert.equal(st.wake.state, 'ready'); assert.equal(st.wake.devices, 1); assert.ok(!JSON.stringify(st).includes(T1), 'the topic is never shown');
  assert.equal(st.fcm.state, 'unconfigured', 'FCM stays dormant');
  assert.equal(wake.stats.failed, 0);
});
