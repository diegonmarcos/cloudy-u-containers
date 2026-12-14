// #2092 P2: the C3 Bot FEED, the third independent delivery path of every c3-bot message (beside Telegram and Cloud Chat).
// cloud-infra-mcp (and /send of this relay) publish each message here with its DM / group / topic / thread ids; Cloud SI reads it
// (through c3-public-api, fleet bearer) without Mattermost. The feed is its own store: it never writes into the Telegram event
// ring, so the /poll, /events and /ws transcripts (and the Go port's parity) are unchanged.
//
// Item: {seq, id, ts, rev, kind: text|poll|file|owner, surface: dm|group, chat_id, thread_id, topic, topic_label, from, text,
//        poll?: {poll_id, telegram_poll_id, question, options[], multiple, chosen[]}, file?: {name, size, mime, caption}}.
// Ids are idempotent (`id` = the publisher's publish_id): a retry of the same message is a no-op. A changed item (a poll vote)
// takes a new seq, so a reader holding a cursor sees it again and replaces the old one by id.
// #2103 P6: an edit keeps every earlier text in `versions` [{rev, ts, text}] and stamps edited_at; a delete is a TOMBSTONE (deleted,
// deleted_at, deleted_by; the last text moves into versions, nothing is hard-deleted, the file bytes stay for the sessions' audit
// trail). Only the author edits or deletes: the owner (feed token) its own items (from 'me'), the relay token the c3-bot's items;
// polls are never edited. Reactions are multi-reactor: `reactors` [{emoji, by: [reactor...]}] in first-reaction order, and
// `reactions` stays the list of emoji names with at least one reactor (what older readers show).
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The C3 forum topics (rules/relay-inbox.md, owner order 2026-12-11): thread id -> key and label. Thread null or 1 = Summary (general).
export const TOPICS = [
  { key: 'summary', label: 'Summary', thread: null },
  { key: 'questions', label: 'Questions', thread: 5 },
  { key: 'approvals', label: 'Approvals', thread: 27 },
  { key: 'running', label: 'Running', thread: 6 },
  { key: 'waiting', label: 'Waiting', thread: 2 },
  { key: 'done', label: 'Done', thread: 7 },
];
export const MAX_FILE = 5 * 1024 * 1024;
export const MAX_VERSIONS = 50;      // #2103 P6: earlier texts kept per item
export const MAX_EMOJIS = 24;        // distinct emoji per item (the old cap of the names list)
export const MAX_REACTORS = 64;      // reactors per emoji
export const EMOJI_RE = /^[a-z0-9_+-]{1,32}$/;
export const REACTOR_RE = /^[A-Za-z0-9_.:@-]{1,64}$/;
const httpErr = (status, message) => Object.assign(new Error(message), { status });

export function topicOf(thread_id) {
  if (thread_id == null || Number(thread_id) === 1) return TOPICS[0];
  return TOPICS.find((t) => t.thread === Number(thread_id)) || { key: `topic-${thread_id}`, label: `Topic ${thread_id}`, thread: Number(thread_id) };
}

export class Feed {
  // No chat id is spelled here (the forum chat id is declared once, in chat-mattermost build.json#chat_groups): the owner DM is the one chat the
  // relay already knows (C3BOT_ALLOWED_FROM, passed as dmChat), every other chat is the group, and the group's id is learned from the first
  // group item it sees (or given by C3BOT_FEED_GROUP_CHAT).
  constructor({ statePath = '', max = 2000, maxFiles = 100, groupChat = '', dmChat = '', saveDelayMs = 200 } = {}) {
    this.max = max; this.maxFiles = maxFiles; this.groupChat = String(groupChat || ''); this.dmChat = String(dmChat || '');
    this.items = []; this.seq = 0; this.byId = new Map(); this.files = [];
    this.reads = {};   // #2103 P4: the owner's read mark per chat (chatKey -> seq), monotonic
    this.waiters = new Set(); this.subs = new Set();
    this.statePath = statePath; this.saveDelayMs = saveDelayMs; this.saveTimer = null;
    this.persist = { enabled: !!statePath, loaded: false, lastSaveAt: null, error: null };
    if (statePath) this.load();
  }
  get cursor() { return this.seq; }
  get filesDir() { return this.statePath ? join(dirname(this.statePath), 'feed-files') : ''; }
  load() {
    try {
      const j = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (Array.isArray(j.items)) { this.items = j.items.slice(-this.max); for (const i of this.items) this.byId.set(i.id, i); }
      this.seq = Math.max(+j.seq || 0, this.items.reduce((m, i) => Math.max(m, i.seq), 0));
      this.files = this.items.filter((i) => i.file).map((i) => i.id).slice(-this.maxFiles);
      if (!this.groupChat) this.groupChat = this.items.find((i) => i.surface === 'group')?.chat_id || '';
      if (j.reads && typeof j.reads === 'object') for (const [k, v] of Object.entries(j.reads)) if (Number.isFinite(+v)) this.reads[k] = +v;
      this.persist.loaded = true;
    } catch (e) { if (e.code !== 'ENOENT') this.persist.error = `load: ${e.message}`; }
  }
  save() {
    if (!this.statePath) return;
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, seq: this.seq, items: this.items, reads: this.reads }));
      renameSync(tmp, this.statePath);
      this.persist.lastSaveAt = Date.now(); this.persist.error = null;
    } catch (e) { this.persist.error = `save: ${e.message}`; }
  }
  scheduleSave() {
    if (!this.statePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.save(); }, this.saveDelayMs);
    this.saveTimer.unref?.();
  }
  flush() { if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; } this.save(); }
  subscribe(fn) { this.subs.add(fn); return () => this.subs.delete(fn); }

  surfaceOf(chat_id) { return String(chat_id) === this.dmChat || chat_id === '' ? 'dm' : 'group'; }

  // Stores one item; the same id again returns the stored one with duplicate:true and changes nothing.
  add(p) {
    const id = String(p.id || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) throw Object.assign(new Error('id (publish_id, 1-80 of [A-Za-z0-9_.:-]) required'), { status: 400 });
    const old = this.byId.get(id);
    if (old) return { item: old, duplicate: true };
    const chat_id = p.chat_id == null || p.chat_id === '' ? this.dmChat : String(p.chat_id);
    const surface = this.surfaceOf(chat_id);
    if (surface === 'group' && !this.groupChat) this.groupChat = chat_id;
    const thread_id = surface === 'group' && p.thread_id != null && Number(p.thread_id) !== 1 ? Number(p.thread_id) : null;
    const t = surface === 'group' ? topicOf(thread_id) : null;
    const item = {
      seq: ++this.seq, id, ts: p.ts || Date.now(), rev: 1, kind: p.kind, surface, chat_id, thread_id,
      topic: t ? t.key : null, topic_label: t ? t.label : null, from: p.from || 'c3-bot', text: String(p.text ?? ''),
    };
    if (p.kind === 'poll') {
      item.poll = {
        poll_id: id, telegram_poll_id: p.telegram_poll_id ?? null, question: String(p.question ?? p.text ?? ''),
        options: (p.options || []).map(String), multiple: !!p.multiple, chosen: [],
      };
      item.text = item.poll.question;
    }
    if (p.file) item.file = p.file;
    if (p.reply_to) item.reply_to = String(p.reply_to);
    this.put(item);
    return { item, duplicate: false };
  }
  put(item) {
    this.items.push(item); this.byId.set(item.id, item);
    while (this.items.length > this.max) { const o = this.items.shift(); this.byId.delete(o.id); this.dropFile(o); }
    this.notify(item);
  }
  notify(item) {
    this.scheduleSave();
    for (const s of this.subs) { try { s(item); } catch { /* one bad subscriber never blocks the feed */ } }
    for (const w of [...this.waiters]) w();
  }
  // A vote on a poll item (Telegram poll_answer or Cloud SI): chosen = option indexes; the item moves to the head under a new seq.
  applyAnswer({ poll_id, telegram_poll_id, option_ids }) {
    const it = this.items.find((i) => i.poll && (i.poll.poll_id === String(poll_id) || (telegram_poll_id != null && i.poll.telegram_poll_id === String(telegram_poll_id)) || i.poll.telegram_poll_id === String(poll_id)));
    if (!it) return null;
    const n = it.poll.options.length;
    it.poll.chosen = [...new Set((option_ids || []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x < n))].sort((a, b) => a - b);
    this.touch(it);
    return it;
  }
  // #2103 P6: a reaction by one reactor (the owner is 'me'; the relay token names its reactor, default c3-bot) on an item.
  // emoji must be a name string (e.g. thumbsup); null for an unknown item, a bad name or a bad reactor. A deleted item refuses (409).
  reactorsOf(it) {
    if (Array.isArray(it.reactors)) return it.reactors.map((r) => ({ emoji: r.emoji, by: [...r.by] }));
    // An item stored before #2103 P6 holds names only: the owner was the only reactor.
    return (it.reactions || []).filter((n) => typeof n === 'string' && EMOJI_RE.test(n)).map((n) => ({ emoji: n, by: ['me'] }));
  }
  react(id, emoji, on, by = 'me') {
    const it = this.byId.get(String(id));
    if (!it || typeof emoji !== 'string' || !EMOJI_RE.test(emoji) || typeof by !== 'string' || !REACTOR_RE.test(by)) return null;
    if (it.deleted) throw httpErr(409, 'the item is deleted');
    const rs = this.reactorsOf(it);
    let r = rs.find((x) => x.emoji === emoji);
    if (on) {
      if (!r && rs.length < MAX_EMOJIS) { r = { emoji, by: [] }; rs.push(r); }
      if (r && !r.by.includes(by) && r.by.length < MAX_REACTORS) r.by.push(by);
    } else if (r) r.by = r.by.filter((x) => x !== by);
    it.reactors = rs.filter((x) => x.by.length);
    it.reactions = it.reactors.map((x) => x.emoji);
    this.touch(it);
    return it;
  }
  // #2103 P6: who may change an item: the owner (actor 'owner') only its own items, the relay (actor 'relay') only the c3-bot's.
  authorOf(it, actor) {
    const own = actor === 'owner' ? it.from === 'me' : it.from !== 'me';
    if (!own) throw httpErr(403, 'only the author may edit or delete this item');
  }
  // An edit keeps the earlier text in versions; same text = no change. A file item's caption is its text.
  edit(id, text, actor) {
    const it = this.byId.get(String(id ?? ''));
    if (!it) throw httpErr(404, 'no such item');
    this.authorOf(it, actor);
    if (it.deleted) throw httpErr(409, 'the item is deleted');
    if (it.poll) throw httpErr(409, 'a poll cannot be edited');
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t && !it.file) throw httpErr(400, 'text required');
    if (t === it.text) return { item: it, changed: false };
    it.versions = [...(it.versions || []), { rev: it.rev, ts: it.edited_at ?? it.ts, text: it.text }].slice(-MAX_VERSIONS);
    it.text = t;
    if (it.file) it.file = { ...it.file, caption: t };
    it.edited_at = Date.now();
    this.touch(it);
    return { item: it, changed: true };
  }
  // A delete is a tombstone: flagged, the text moved into versions, everything else (file bytes, poll) kept. Twice = no change.
  remove(id, actor) {
    const it = this.byId.get(String(id ?? ''));
    if (!it) throw httpErr(404, 'no such item');
    this.authorOf(it, actor);
    if (it.deleted) return { item: it, changed: false };
    it.versions = [...(it.versions || []), { rev: it.rev, ts: it.edited_at ?? it.ts, text: it.text }].slice(-MAX_VERSIONS);
    it.text = '';
    if (it.file) it.file = { ...it.file, caption: '' };
    it.deleted = true; it.deleted_at = Date.now(); it.deleted_by = actor === 'owner' ? 'me' : String(it.from || 'c3-bot');
    this.touch(it);
    return { item: it, changed: true };
  }
  touch(it) {
    this.items.splice(this.items.indexOf(it), 1);
    it.seq = ++this.seq; it.rev++;
    this.items.push(it);
    this.notify(it);
  }
  // The Telegram message id of a published message, learned after the send (used to route a reply to it).
  setTelegramId(id, message_id) { const it = this.byId.get(String(id)); if (it && message_id != null) { it.telegram_message_id = message_id; this.scheduleSave(); } }
  since(after = 0, limit = 100) { return this.items.filter((i) => i.seq > after).slice(0, limit); }
  // #2103 P3: the page just older than `before` (oldest first, at most limit), for "load older"; more = still older ones exist.
  before(before, limit = 100) {
    const older = this.items.filter((i) => i.seq < before);
    return { items: older.slice(-limit), more: older.length > limit };
  }
  // #2103 P8: server search over the stored feed (text, poll question and options, file name, from), case-insensitive, newest first.
  search(q, limit = 50) {
    const needle = String(q ?? '').trim().toLowerCase();
    if (!needle) return [];
    const hay = (i) => [i.text, i.poll?.question, ...(i.poll?.options || []), i.file?.name, i.from].filter((x) => typeof x === 'string').join('\n').toLowerCase();
    const out = [];
    for (let k = this.items.length - 1; k >= 0 && out.length < limit; k--) if (!this.items[k].deleted && hay(this.items[k]).includes(needle)) out.push(this.items[k]);   // #2103 P6: a tombstone is never a hit
    return out;
  }
  // #2103 P4: one read mark per chat: the DM, or the group's topic thread (General = thread 1 = null), keyed like the items.
  chatKey(chat_id, thread_id) {
    const chat = chat_id == null || chat_id === '' ? this.dmChat : String(chat_id);
    const group = this.surfaceOf(chat) === 'group';
    const thread = group && thread_id != null && Number(thread_id) !== 1 ? Number(thread_id) : null;
    return `${chat}:${thread ?? ''}`;
  }
  // Monotonic: a mark never moves back (two devices, one stale). Returns { key, seq, changed }.
  markRead(chat_id, thread_id, seq) {
    const s = Math.floor(+seq);
    if (!Number.isFinite(s) || s < 0 || s > this.seq) throw Object.assign(new Error('seq must be 0..head'), { status: 400 });
    const key = this.chatKey(chat_id, thread_id);
    const changed = s > (this.reads[key] ?? 0);
    if (changed) { this.reads[key] = s; this.scheduleSave(); }
    return { key, seq: this.reads[key] ?? 0, changed };
  }
  waitFor(after, waitMs, limit = 100) {
    const now = this.since(after, limit);
    if (now.length || waitMs <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      let t;
      const w = () => { clearTimeout(t); this.waiters.delete(w); resolve(this.since(after, limit)); };
      t = setTimeout(w, waitMs);
      this.waiters.add(w);
    });
  }
  // Filter by surface / topic for a reader that wants one chat.
  static filter(items, { surface, topic } = {}) {
    return items.filter((i) => (!surface || i.surface === surface) && (!topic || i.topic === topic));
  }

  // Attachments: raw bytes under <state dir>/feed-files/<id>, bounded in count and size; metadata rides the item.
  saveFile(id, bytes) {
    if (!this.filesDir) { this.memFiles ??= new Map(); this.memFiles.set(id, bytes); return; }
    mkdirSync(this.filesDir, { recursive: true });
    writeFileSync(join(this.filesDir, id), bytes);
  }
  readFile(id) {
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) return null;
    if (!this.filesDir) return this.memFiles?.get(id) ?? null;
    const p = join(this.filesDir, id);
    return existsSync(p) ? readFileSync(p) : null;
  }
  dropFile(it) { if (it.file) { try { if (this.filesDir) rmSync(join(this.filesDir, it.id), { force: true }); else this.memFiles?.delete(it.id); } catch { /* best effort */ } } }
  addFile({ id, bytes, name, mime, caption, chat_id, thread_id, ts, kind = 'file', from, reply_to }) {
    if (bytes.length > MAX_FILE) throw Object.assign(new Error(`file over ${MAX_FILE} bytes`), { status: 413 });
    const safe = String(name || 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    const r = this.add({ id, kind, from, reply_to, chat_id, thread_id, ts, text: caption || '', file: { name: safe, size: bytes.length, mime: mime || 'application/octet-stream', caption: caption || '' } });
    if (!r.duplicate) {
      this.saveFile(r.item.id, bytes);
      this.files.push(r.item.id);
      while (this.files.length > this.maxFiles) { const o = this.byId.get(this.files.shift()); if (o) { this.dropFile(o); o.file = { ...o.file, expired: true }; } }
    }
    return r;
  }
}
