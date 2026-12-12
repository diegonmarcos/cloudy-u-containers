// #2103 server halves on the feed: P3 the `before` cursor (older history), P4 one read mark per chat, P8 feed search.
// Unit (Feed) and HTTP (real server on loopback). The feed token may call them, the read token may not. No Telegram.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.C3BOT_RELAY_TOKEN = 'full-relay-token';
process.env.C3BOT_RELAY_READ_TOKEN = 'read-only-relay-token';
process.env.C3BOT_FEED_TOKEN = 'feed-reader-token';
process.env.C3BOT_ALLOWED_FROM = '4242';
process.env.BASE_PATH = '/c3bot-relay';
delete process.env.C3BOT_A_BOT_TOKEN;

const { Feed } = await import('../feed.js');
const { server, feed, readLimiter } = await import('../server.js');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/c3bot-relay`;
const FULL = { authorization: 'Bearer full-relay-token' };
const FEED = { authorization: 'Bearer feed-reader-token' };
const READ = { authorization: 'Bearer read-only-relay-token' };
const call = (path, headers, body) => fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const GROUP = '-100777';

test.beforeEach(() => readLimiter.reset());
test.after(() => { server.closeAllConnections?.(); server.close(); });

const fill = (f, n, extra = {}) => { for (let i = 1; i <= n; i++) f.add({ id: `m${i}`, kind: 'text', text: `message ${i}`, ...extra }); };

test('P3 unit: before() is the page just older than the cursor, oldest first, with more', () => {
  const f = new Feed({ dmChat: '4242' }); fill(f, 10);
  const p1 = f.before(11, 4);
  assert.deepEqual(p1.items.map((i) => i.seq), [7, 8, 9, 10]); assert.equal(p1.more, true);
  const p2 = f.before(p1.items[0].seq, 4);
  assert.deepEqual(p2.items.map((i) => i.seq), [3, 4, 5, 6]); assert.equal(p2.more, true);
  const p3 = f.before(3, 4);
  assert.deepEqual(p3.items.map((i) => i.seq), [1, 2]); assert.equal(p3.more, false);
  assert.deepEqual(f.before(1, 4).items, []);
});

test('P8 unit: search is case-insensitive over text, poll and file name, newest first, limited', () => {
  const f = new Feed({ dmChat: '4242' });
  f.add({ id: 'a', kind: 'text', text: 'Deploy GREEN on oci-apps' });
  f.add({ id: 'b', kind: 'poll', question: 'Ship it?', options: ['deploy now', 'later'] });
  f.add({ id: 'c', kind: 'file', text: '', file: { name: 'deploy-report.pdf', mime: 'application/pdf', size: 3 } });
  f.add({ id: 'd', kind: 'text', text: 'unrelated' });
  assert.deepEqual(f.search('deploy').map((i) => i.id), ['c', 'b', 'a']);
  assert.deepEqual(f.search('DEPLOY', 2).map((i) => i.id), ['c', 'b']);
  assert.deepEqual(f.search('   '), []);
  assert.deepEqual(f.search('nothing-matches'), []);
});

test('P4 unit: one monotonic read mark per chat (DM, group topic; General = thread 1 = no thread), persisted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feedread-'));
  const f = new Feed({ dmChat: '4242', statePath: join(dir, 'feed.json'), saveDelayMs: 0 }); fill(f, 5);
  assert.deepEqual(f.markRead('', null, 3), { key: '4242:', seq: 3, changed: true });
  assert.deepEqual(f.markRead('4242', undefined, 2), { key: '4242:', seq: 3, changed: false }, 'never moves back');
  assert.equal(f.markRead(GROUP, 1, 4).key, `${GROUP}:`);
  assert.equal(f.markRead(GROUP, 5, 5).key, `${GROUP}:5`);
  assert.throws(() => f.markRead('', null, 99), /seq must be 0..head/);
  assert.throws(() => f.markRead('', null, 'x'), /seq must be 0..head/);
  f.flush();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'feed.json'), 'utf8')).reads, { '4242:': 3, [`${GROUP}:`]: 4, [`${GROUP}:5`]: 5 });
  assert.deepEqual(new Feed({ dmChat: '4242', statePath: join(dir, 'feed.json') }).reads, f.reads, 'reloaded after a restart');
});

test('HTTP: GET /feed?before= pages older history (feed token), cursor is the oldest seq returned', async () => {
  for (let i = 1; i <= 6; i++) feed.add({ id: `h${i}`, kind: 'text', text: `history ${i}` });
  const head = feed.cursor;
  const j = await (await call(`/feed?before=${head + 1}&limit=4`, FEED)).json();
  assert.equal(j.ok, true); assert.equal(j.head, head); assert.equal(j.more, true);
  assert.deepEqual(j.items.map((i) => i.seq), [head - 3, head - 2, head - 1, head]);
  assert.equal(j.cursor, head - 3);
  const j2 = await (await call(`/feed?before=${j.cursor}&limit=500`, FEED)).json();
  assert.equal(j2.items.at(-1).seq, head - 4); assert.equal(j2.more, false);
  const fwd = await (await call(`/feed?after=${head - 1}&wait=0`, FEED)).json();
  assert.deepEqual(fwd.items.map((i) => i.seq), [head], 'the forward cursor is unchanged');
});

test('HTTP: GET /feed/search (feed token), q required', async () => {
  feed.add({ id: 's1', kind: 'text', text: 'the Quarterly report is ready' });
  const j = await (await call('/feed/search?q=quarterly', FEED)).json();
  assert.equal(j.ok, true); assert.deepEqual(j.items.map((i) => i.id), ['s1']);
  assert.equal((await call('/feed/search?q=', FEED)).status, 400);
});

test('HTTP: POST/GET /feed/read keeps one mark per chat (feed token); a bad seq is 400', async () => {
  const head = feed.cursor;
  const r = await (await call('/feed/read', FEED, { chat_id: GROUP, thread_id: 3, seq: head })).json();
  assert.deepEqual([r.ok, r.key, r.seq, r.changed], [true, `${GROUP}:3`, head, true]);
  const back = await (await call('/feed/read', FEED, { chat_id: GROUP, thread_id: 3, seq: 1 })).json();
  assert.equal(back.seq, head, 'monotonic over HTTP too');
  const g = await (await call('/feed/read', FEED)).json();
  assert.equal(g.marks[`${GROUP}:3`], head); assert.equal(g.head, feed.cursor);
  assert.equal((await call('/feed/read', FEED, { chat_id: GROUP, seq: head + 100 })).status, 400);
});

test('scopes: the read token gets 403 on every new route; the relay token may call them', async () => {
  for (const [p, b] of [['/feed?before=5', undefined], ['/feed/search?q=x', undefined], ['/feed/read', undefined], ['/feed/read', { seq: 0 }]]) {
    assert.equal((await call(p, READ, b)).status, 403, p);
    assert.equal((await call(p, FULL, b)).status, 200, p);
  }
});
