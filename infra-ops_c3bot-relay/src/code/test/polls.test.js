// #2087 polls: poll updates and registration fill the poll map, poll_answer becomes telegram.poll_answer with the option
// texts and the poll's chat/thread, the map survives a restart, Cloud Chat votes become cloudchat.poll_answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Relay, ALLOWED_UPDATES } from '../relay.js';

const answer = (id, poll_id, option_ids, uid = 42) => ({ update_id: id, poll_answer: { poll_id, option_ids, user: { id: uid, username: 'ann', first_name: 'Ann', last_name: 'Lee' } } });
const pollUpd = (id, pid) => ({ update_id: id, poll: { id: pid, question: '[c3:abc123] Deploy?', options: [{ text: 'Approve', voter_count: 0 }, { text: 'Deny', voter_count: 0 }, { text: 'Later', voter_count: 0 }] } });
const reg = { poll_id: 'P1', chat_id: -100, thread_id: 27, message_id: 555, question: '[c3:abc123] Deploy?', options: ['Approve', 'Deny', 'Later'] };

test('getUpdates and the webhook ask for poll_answer and poll without dropping the message types', () => {
  for (const t of ['message', 'edited_message', 'poll_answer', 'poll']) assert.ok(ALLOWED_UPDATES.includes(t), t);
});

test('a registered poll: the answer carries option texts, chat, thread, message id and question', () => {
  const r = new Relay({ allowedFrom: ['42'] });
  r.registerPoll(reg);
  const ev = r.ingestUpdate(answer(1, 'P1', [0, 2]), 'A');
  assert.equal(ev.type, 'telegram.poll_answer');
  assert.deepEqual([ev.poll_id, ev.option_ids, ev.options], ['P1', [0, 2], ['Approve', 'Later']]);
  assert.deepEqual([ev.chat_id, ev.thread_id, ev.poll_message_id, ev.question], [-100, 27, 555, '[c3:abc123] Deploy?']);
  assert.deepEqual(ev.from, { id: 42, username: 'ann', name: 'Ann Lee' });
});

test('a poll update teaches question and options; chat and thread stay null; the answer is kept', () => {
  const r = new Relay({ allowedFrom: ['42'] });
  assert.equal(r.ingestUpdate(pollUpd(1, 'P2')), null, 'a poll update is not an event');
  const ev = r.ingestUpdate(answer(2, 'P2', [1]));
  assert.deepEqual(ev.options, ['Deny']); assert.equal(ev.question, '[c3:abc123] Deploy?');
  assert.deepEqual([ev.chat_id, ev.thread_id, ev.poll_message_id], [null, null, null]);
});

test('a poll update never overwrites the chat registered earlier', () => {
  const r = new Relay({ allowedFrom: ['42'] });
  r.registerPoll(reg); r.ingestUpdate(pollUpd(1, 'P1'));
  assert.equal(r.ingestUpdate(answer(2, 'P1', [0])).chat_id, -100);
});

test('an unknown poll keeps the answer with null texts', () => {
  const r = new Relay({ allowedFrom: ['42'] });
  const ev = r.ingestUpdate(answer(1, 'NOPE', [3]));
  assert.deepEqual([ev.options, ev.question, ev.chat_id], [[null], null, null]);
});

test('only allowlisted voters surface; a redelivered update is a duplicate; a retraction is an empty answer', () => {
  const r = new Relay({ allowedFrom: ['42'] });
  r.registerPoll(reg);
  assert.equal(r.ingestUpdate(answer(1, 'P1', [0], 99)), null);
  assert.ok(r.ingestUpdate(answer(2, 'P1', [0])));
  assert.equal(r.ingestUpdate(answer(2, 'P1', [0])), null);
  assert.deepEqual(r.ingestUpdate(answer(3, 'P1', [])).options, []);
});

test('the poll map survives a restart and stays bounded', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'relay-')), 's.json');
  const a = new Relay({ allowedFrom: ['42'], statePath: f, pollMax: 2 });
  a.registerPoll(reg); a.registerPoll({ ...reg, poll_id: 'P2' }); a.registerPoll({ ...reg, poll_id: 'P3' }); a.flush();
  const b = new Relay({ allowedFrom: ['42'], statePath: f, pollMax: 2 });
  assert.deepEqual([...b.polls.keys()], ['P2', 'P3']);
  assert.equal(b.ingestUpdate(answer(1, 'P3', [1])).options[0], 'Deny');
});

test('a Cloud Chat vote becomes cloudchat.poll_answer, filled from the linked Telegram poll', () => {
  const r = new Relay({ allowedFrom: ['42'] });
  r.registerPoll(reg);
  const ev = r.ingestCloudChatAnswer({ poll_id: 'C1', telegram_poll_id: 'P1', option_ids: [1], from: { username: 'diego' } });
  assert.equal(ev.type, 'cloudchat.poll_answer'); assert.equal(ev.source, 'cloud-chat');
  assert.deepEqual([ev.options, ev.chat_id, ev.thread_id, ev.poll_message_id, ev.question, ev.telegram_poll_id], [['Deny'], -100, 27, 555, '[c3:abc123] Deploy?', 'P1']);
  assert.equal(ev.from.username, 'diego');
  assert.equal(r.ingestCloudChatAnswer({ option_ids: [0] }), null);
});
