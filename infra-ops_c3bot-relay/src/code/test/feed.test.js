// #2092 P2: the C3 Bot feed store. Pure class tests: ids, topics, idempotence, polls and votes, cursor and long wait, files, restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Feed, TOPICS, topicOf } from '../feed.js';

const GROUP_CHAT = '-100777', DM_CHAT = '4242';   // any ids: the feed spells none (guard chat-id-literal)
const mk = (o = {}) => new Feed({ dmChat: DM_CHAT, ...o });

test('the six C3 topics are declared in the owner order with their thread ids', () => {
  assert.deepEqual(TOPICS.map((t) => [t.key, t.thread]), [['summary', null], ['questions', 5], ['approvals', 27], ['running', 6], ['waiting', 2], ['done', 7]]);
  assert.equal(topicOf(null).key, 'summary'); assert.equal(topicOf(1).key, 'summary'); assert.equal(topicOf(27).key, 'approvals');
  assert.equal(topicOf(99).key, 'topic-99');
});

test('a group message carries chat, thread and topic; a DM has no topic', () => {
  const f = mk();
  const g = f.add({ id: 'a1', kind: 'text', chat_id: GROUP_CHAT, thread_id: 6, text: '[c3:abc123] building' }).item;
  assert.deepEqual([g.surface, g.chat_id, g.thread_id, g.topic, g.topic_label, g.from], ['group', GROUP_CHAT, 6, 'running', 'Running', 'c3-bot']);
  const d = f.add({ id: 'a2', kind: 'text', chat_id: DM_CHAT, thread_id: 6, text: 'hi' }).item;
  assert.deepEqual([d.surface, d.thread_id, d.topic], ['dm', null, null]);
  const dflt = f.add({ id: 'a3', kind: 'text', text: 'default chat is the DM' }).item;
  assert.equal(dflt.surface, 'dm');
  assert.equal(f.add({ id: 'a4', kind: 'text', chat_id: GROUP_CHAT, text: 'general' }).item.topic, 'summary');
});

test('the group chat is learned from the first group item, never spelled; a given one is kept', () => {
  const f = mk(); assert.equal(f.groupChat, '');
  f.add({ id: 'g', kind: 'text', chat_id: '-100999', text: 'x' }); assert.equal(f.groupChat, '-100999');
  f.add({ id: 'h', kind: 'text', chat_id: '-100111', text: 'y' }); assert.equal(f.groupChat, '-100999');
  assert.equal(mk({ groupChat: '-1005' }).groupChat, '-1005');
  assert.equal(mk({ statePath: undefined }).surfaceOf(DM_CHAT), 'dm');
});

test('the same publish id is a duplicate and changes nothing; a bad id is refused', () => {
  const f = mk();
  const a = f.add({ id: 'x', kind: 'text', text: 'one' });
  const b = f.add({ id: 'x', kind: 'text', text: 'two' });
  assert.equal(b.duplicate, true); assert.equal(b.item.text, 'one'); assert.equal(f.items.length, 1);
  assert.throws(() => f.add({ id: '', kind: 'text' }), /id/); assert.throws(() => f.add({ id: 'a b', kind: 'text' }), /id/);
  assert.equal(a.item.seq, 1);
});

test('a poll item keeps question, options and the telegram poll link; a vote moves it to the head with the choice', () => {
  const f = mk();
  f.add({ id: 'p1', kind: 'poll', chat_id: GROUP_CHAT, thread_id: 27, question: '[c3:abc123] Deploy?', options: ['Approve', 'Deny', 'Later'], multiple: false, telegram_poll_id: 'TG9' });
  f.add({ id: 't1', kind: 'text', text: 'after' });
  const it = f.applyAnswer({ poll_id: 'TG9', option_ids: [1] });
  assert.deepEqual(it.poll.chosen, [1]); assert.equal(it.rev, 2);
  assert.deepEqual(f.since(0).map((i) => i.id), ['t1', 'p1'], 'the changed poll is the newest item');
  assert.equal(f.applyAnswer({ poll_id: 'p1', option_ids: [0, 0, 7, -1, 'x'] }).poll.chosen.length, 1, 'out of range and repeated ids are dropped');
  assert.deepEqual(f.applyAnswer({ poll_id: 'p1', option_ids: [] }).poll.chosen, [], 'a retraction');
  assert.equal(f.applyAnswer({ poll_id: 'nope', option_ids: [0] }), null);
});

test('since() returns items after a cursor and waitFor wakes on a new item', async () => {
  const f = mk();
  f.add({ id: 'a', kind: 'text', text: '1' });
  assert.equal(f.since(1).length, 0);
  const t0 = Date.now();
  const w = f.waitFor(1, 3000);
  setTimeout(() => f.add({ id: 'b', kind: 'text', text: '2' }), 30);
  const got = await w;
  assert.deepEqual(got.map((i) => i.id), ['b']); assert.ok(Date.now() - t0 < 1500);
  assert.deepEqual(await f.waitFor(2, 20), []);
});

test('the ring is bounded and old items go', () => {
  const f = mk({ max: 3 });
  for (let i = 0; i < 5; i++) f.add({ id: `m${i}`, kind: 'text', text: String(i) });
  assert.deepEqual(f.items.map((i) => i.id), ['m2', 'm3', 'm4']); assert.equal(f.byId.has('m0'), false);
});

test('a subscriber that throws never blocks the feed or the next subscriber', () => {
  const f = mk(); const seen = [];
  f.subscribe(() => { throw new Error('boom'); }); f.subscribe((i) => seen.push(i.id));
  f.add({ id: 'z', kind: 'text', text: 'x' });
  assert.deepEqual(seen, ['z']);
});

test('files: bytes are stored apart from the item, served back, bounded, and an oversize file is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const f = mk({ statePath: join(dir, 'feed.json'), maxFiles: 2 });
  const r = f.addFile({ id: 'f1', bytes: Buffer.from('hello'), name: '../evil name.txt', mime: 'text/plain', caption: 'details', chat_id: GROUP_CHAT, thread_id: 5 });
  assert.deepEqual([r.item.kind, r.item.file.name, r.item.file.size, r.item.topic], ['file', '.._evil name.txt', 5, 'questions']);
  assert.equal(f.readFile('f1').toString(), 'hello');
  assert.equal(f.readFile('../feed.json'), null, 'a path is never an id');
  f.addFile({ id: 'f2', bytes: Buffer.from('2') }); f.addFile({ id: 'f3', bytes: Buffer.from('3') });
  assert.equal(f.byId.get('f1').file.expired, true); assert.equal(existsSync(join(dir, 'feed-files', 'f1')), false);
  assert.throws(() => f.addFile({ id: 'big', bytes: Buffer.alloc(5 * 1024 * 1024 + 1) }), /over/);
});

test('the feed survives a restart (items, cursor, poll choice)', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'feed-')), 'feed.json');
  const a = mk({ statePath: p });
  a.add({ id: 'p1', kind: 'poll', question: 'q', options: ['a', 'b'] }); a.applyAnswer({ poll_id: 'p1', option_ids: [1] }); a.flush();
  const b = mk({ statePath: p });
  assert.equal(b.persist.loaded, true); assert.equal(b.cursor, a.cursor);
  assert.deepEqual(b.byId.get('p1').poll.chosen, [1]);
  assert.equal(b.add({ id: 'n', kind: 'text', text: 'x' }).item.seq, a.cursor + 1);
});
