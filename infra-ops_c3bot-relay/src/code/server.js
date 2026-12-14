// c3bot-relay: Telegram <-> c3 over WebSocket (/ws), SSE (/events) and long-poll (/poll); outbound POST /send.
// Session lease POST /claim, POST /release, GET /claim (#1795). Bearer-gated (C3BOT_RELAY_TOKEN); /health is open. Bot tokens come from the vault secret env only.
// #2065 read scope: C3BOT_RELAY_READ_TOKEN may read (/poll, /events) and hold the lease (/claim, /release) and nothing else
// (no /send, no /ws). It is accepted only in a header, never in the URL: `Authorization: Bearer` on the mesh, or
// `X-Relay-Authorization: Bearer` on the public c3-pvt route, where Authorization carries the fleet bearer the edge gate
// checks first. Read-scope calls are rate-limited (READ_RATE_PER_MIN, READ_MAX_WAITERS) and logged one JSON line each.
// Ingestion: Bot A (the c3-bot, C3BOT_A_BOT_TOKEN) in WEBHOOK mode posts to POST /telegram/webhook (public edge route,
// authenticated by Telegram's secret_token header = C3BOT_WEBHOOK_SECRET, not by the bearer). Fallback is the SAME token in
// polling mode: while the webhook is unhealthy the relay calls deleteWebhook and reads getUpdates, then setWebhook again when
// the public route recovers (failover.js). One consumer at a time, so no 409. Outbound stays on Bot A.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Relay, Telegram, ALLOWED_UPDATES } from './relay.js';
import { Failover } from './failover.js';
import { accept } from './ws.js';
import { Lease } from './lease.js';
import { createMirror } from './chatmirror.js';
import { Feed, TOPICS, MAX_FILE } from './feed.js';
import { createFcm } from './fcm.js';
import { createWake } from './wake.js';
import { dirname, join } from 'node:path';

const env = process.env;
const PORT = +(env.PORT || 3119);
const HOST = env.HTTP_HOST || '127.0.0.1';
const BASE = env.BASE_PATH || '/c3bot-relay';
const TOKEN = env.C3BOT_RELAY_TOKEN || '';
const READ_TOKEN = env.C3BOT_RELAY_READ_TOKEN || '';
const FEED_TOKEN = env.C3BOT_FEED_TOKEN || '';   // #2092: the C3 Bot feed reader (c3-public-api holds the same value); feed routes only
const PUBLISH_TOKEN = String(env.C3_PUBLISH_TOKEN || '').trim();
const READ_RATE_PER_MIN = +(env.READ_RATE_PER_MIN || 240);
const READ_MAX_WAITERS = +(env.READ_MAX_WAITERS || 16);
const MAX_CLIENTS = +(env.MAX_CLIENTS || 32);
const POLL_MAX_WAIT_S = +(env.POLL_MAX_WAIT_S || 50);
const DEFAULT_CHAT = (env.C3BOT_ALLOWED_FROM || '').split(',')[0].trim() || null;

// Fail loudly: a missing bearer must stop the container (health and Ship go red), never serve open.
if (!TOKEN && env.NODE_ENV !== 'test') { console.error('FATAL: C3BOT_RELAY_TOKEN is not set (vault secret not mounted); refusing to start'); process.exit(78); }

export const relay = new Relay({
  bufferSize: +(env.BUFFER_SIZE || 500),
  allowedFrom: (env.C3BOT_ALLOWED_FROM || '').split(',').map((s) => s.trim()).filter(Boolean),
  statePath: env.RELAY_STATE_FILE || '',
});
const TG_BASE = env.TELEGRAM_API_BASE || undefined;
const WEBHOOK_SECRET = env.C3BOT_WEBHOOK_SECRET || '';
const WEBHOOK_URL = env.C3BOT_WEBHOOK_URL || 'https://c3-pub.diegonmarcos.com/c3bot-webhook';
export const botA = new Telegram({ token: env.C3BOT_A_BOT_TOKEN, base: TG_BASE });   // webhook, getUpdates fallback, outbound
export const telegram = botA;
export const lease = new Lease({ defaultTtlS: +(env.LEASE_TTL_S || 900) });
export const failover = new Failover({ windowMs: +(env.HEALTH_WINDOW_S || 600) * 1000, configured: botA.configured && !!WEBHOOK_SECRET });
let pollEnabled = false; // true only after deleteWebhook succeeded; the getUpdates loop never runs beside a webhook
const sender = () => botA;
export const chatMirror = createMirror(); // #2082: C3_CHAT_PUBLISH_URL + C3_PUBLISH_TOKEN (.secrets); off without them
export const feed = new Feed({
  statePath: env.RELAY_STATE_FILE ? join(dirname(env.RELAY_STATE_FILE), 'feed.json') : '',
  groupChat: env.C3BOT_FEED_GROUP_CHAT || '', dmChat: DEFAULT_CHAT || '',
});
// #2092 P3: Google FCM data-message wake. DORMANT and kept disabled on purpose (decision 2026-12-14, #2092/#2103): the fleet has no
// Firebase project and takes no Google push dependency; the push wake is ntfy below. fcm.js stays in place, off without
// FCM_SERVICE_ACCOUNT_JSON (which is not in the vault), reported as fcm.state "unconfigured" by /feed/status.
export const fcm = createFcm();
// #2092/#2103 push wake over the fleet's own ntfy: a content-free wake to each device topic for every new item the owner did not write.
export const wake = createWake();
feed.subscribe((item) => { if (item.rev === 1) { void fcm.fire(item); if (item.from !== 'me') void wake.fire(item); } });
// A vote (Telegram poll_answer, or a Cloud Chat one) updates the feed poll; the Cloud SI vote is applied by /feed/answer itself.
relay.subscribe((ev) => {
  if ((ev.type === 'telegram.poll_answer' || ev.type === 'cloudchat.poll_answer') && ev.source !== 'cloud-si') feed.applyAnswer({ poll_id: ev.poll_id, telegram_poll_id: ev.telegram_poll_id, option_ids: ev.option_ids });
});
const selfTests = new Set();
let clients = 0;

const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const bearerOf = (v) => { const h = String(v || ''); return h.startsWith('Bearer ') ? h.slice(7) : ''; };
const bearerOk = (req, url) => scopeOf(req, url) === 'full';
// 'full' (the relay token, header or legacy ?token=), 'read' (the read token, header only) or null. The relay token wins.
export const scopeOf = (req, url) => {
  const cands = [bearerOf(req.headers.authorization), bearerOf(req.headers['x-relay-authorization'])].filter(Boolean);
  const q = url.searchParams.get('token') || '';
  if (TOKEN && (cands.some((t) => eq(t, TOKEN)) || (!bearerOf(req.headers.authorization) && q && eq(q, TOKEN)))) return 'full';
  if (READ_TOKEN && cands.some((t) => eq(t, READ_TOKEN))) return 'read';
  if (FEED_TOKEN && cands.some((t) => eq(t, FEED_TOKEN))) return 'feed';
  return null;
};
const READ_ROUTES = new Set(['GET /poll', 'GET /events', 'POST /claim', 'POST /release', 'GET /claim']);
// #2092: what the feed token may call: read the feed and its files, vote on a feed poll, write as the owner. Never /send, /ws, /feed/publish.
const FEED_ROUTES = new Set(['GET /feed', 'POST /feed/answer', 'POST /feed/send', 'POST /feed/send/file', 'POST /feed/react',
  'GET /feed/search', 'GET /feed/read', 'POST /feed/read',   // #2103 P8 search, P4 read marks
  'POST /feed/edit', 'POST /feed/delete']);                   // #2103 P6 edit (versions kept) and delete (tombstone), own items only
const isFeedFile = (m, p) => m === 'GET' && /^\/feed\/file\/[A-Za-z0-9_.:-]{1,80}$/.test(p);
// Fixed one-minute window for the whole read scope (one token, shared by every cloud session).
const readRate = { start: 0, n: 0 };
export const readLimiter = { waiters: 0, reset() { readRate.start = 0; readRate.n = 0; this.waiters = 0; } };
const readAllowed = (now = Date.now()) => {
  if (now - readRate.start >= 60000) { readRate.start = now; readRate.n = 0; }
  return ++readRate.n <= READ_RATE_PER_MIN;
};
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || String(req.headers['x-real-ip'] || '') || req.socket.remoteAddress || '';
// One line per read-scope call and per refused credential; never the token, never the query string.
const accessLog = (req, path, scope, status, extra = {}) => {
  try { console.log(JSON.stringify({ t: new Date().toISOString(), log: 'access', scope: scope || 'none', m: req.method, p: path, ip: clientIp(req), st: status, ...extra })); } catch { /* logging never breaks a request */ }
};
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((ok, no) => {
  let b = '';
  req.on('data', (d) => { b += d; if (b.length > 1e6) { no(new Error('body too large')); req.destroy(); } });
  req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(new Error('invalid JSON')); } });
});
const route = (req) => {
  const url = new URL(req.url, 'http://x');
  let path = url.pathname;
  if (path.startsWith(BASE)) path = path.slice(BASE.length) || '/';
  return { url, path };
};
const health = () => ({
  ok: true, telegram: telegram.state, telegramError: telegram.lastError, cursor: relay.cursor, clients, transports: ['ws', 'sse', 'poll'],
  tokenConfigured: !!TOKEN, readTokenConfigured: !!READ_TOKEN, botConfigured: botA.configured, lease: { held: !!lease.live(), expiresAt: lease.live() ? lease.expiresAt : null }, persist: relay.persist,
  ingest: { ...failover.snapshot(), webhookSecretConfigured: !!WEBHOOK_SECRET, botA: botA.state, polling: pollEnabled, dupes: relay.dupes },
});

const readRaw = (req, max) => new Promise((ok, no) => {
  const chunks = []; let n = 0;
  req.on('data', (d) => { n += d.length; if (n > max) { no(Object.assign(new Error(`body over ${max} bytes`), { status: 413 })); req.destroy(); } else chunks.push(d); });
  req.on('end', () => ok(Buffer.concat(chunks)));
});

// #2092: a vote made in Cloud SI. The feed poll takes it, and the sessions get the same event a Cloud Chat vote produces
// (cloudchat.poll_answer, source cloud-si), so the asking session sees the choice.
async function feedAnswer(b) {
  const it = feed.byId.get(String(b.poll_id ?? ''));
  if (!it?.poll) throw Object.assign(new Error('no such feed poll'), { status: 404 });
  if (it.deleted) throw Object.assign(new Error('the item is deleted'), { status: 409 });
  const upd = feed.applyAnswer({ poll_id: it.poll.poll_id, option_ids: b.option_ids });
  const ev = relay.ingestCloudChatAnswer({
    poll_id: it.poll.poll_id, telegram_poll_id: it.poll.telegram_poll_id, chat_id: it.chat_id, thread_id: it.thread_id, message_id: it.telegram_message_id ?? null,
    question: it.poll.question, options: it.poll.options, option_ids: upd.poll.chosen, from: { id: DEFAULT_CHAT, username: 'cloud-si', name: 'Cloud SI' },
  }, 'cloud-si');
  return { seq: upd.seq, chosen: upd.poll.chosen, event: ev ? ev.seq : null };
}

// #2092: the owner writes in Cloud SI (DM or a group topic). The feed keeps it as an owner item and the sessions get it as an owner
// message (telegram.message, source cloud-si) with the replied-to item as reply_to_message, so the reply routes by its [c3:tag].
// `topic` (a feed topic key, or topic-<thread>) addresses the C3 group's topic without the client knowing the chat id.
function ownerTarget(b) {
  if (!DEFAULT_CHAT) throw Object.assign(new Error('no owner configured (C3BOT_ALLOWED_FROM)'), { status: 503 });
  const target = b.reply_to ? feed.byId.get(String(b.reply_to)) : null;
  const tk = typeof b.topic === 'string' ? TOPICS.find((t) => t.key === b.topic) || (/^topic-(\d{1,12})$/.test(b.topic) ? { thread: +b.topic.slice(6) } : null) : null;
  if (tk && !feed.groupChat) throw Object.assign(new Error('the group chat is not known yet (no group message in the feed)'), { status: 409 });
  return { target, chat_id: tk ? feed.groupChat : (b.chat_id ?? target?.chat_id ?? DEFAULT_CHAT), thread_id: tk ? tk.thread : (b.thread_id ?? target?.thread_id) };
}
// The sessions get an owner item as one telegram.message (source cloud-si); a reply carries the replied-to item as reply_to_message.
function ownerEvent(item, text, target) {
  const mid = 9_000_000_000 + item.seq;
  const message = {
    message_id: mid, date: Math.floor(item.ts / 1000), chat: { id: Number(item.chat_id) }, from: { id: Number(DEFAULT_CHAT) }, text,
    ...(item.thread_id != null ? { message_thread_id: item.thread_id } : {}),
    ...(target ? { reply_to_message: { message_id: target.telegram_message_id ?? 8_000_000_000 + target.seq, text: target.text } } : {}),
  };
  return relay.publish('telegram.message', {
    source: 'cloud-si', update: { update_id: mid, message }, update_id: mid, chat_id: message.chat.id, thread_id: item.thread_id,
    from: { id: Number(DEFAULT_CHAT), username: 'cloud-si', name: 'Cloud SI' }, message_id: mid, text, date: message.date,
  });
}
const newOwnerId = () => `owner-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
async function feedSend(b) {
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!text) throw Object.assign(new Error('text required'), { status: 400 });
  const { target, chat_id, thread_id } = ownerTarget(b);
  const id = String(b.id || newOwnerId());
  const r = feed.add({ id, kind: 'owner', from: 'me', text, reply_to: target?.id, chat_id, thread_id });
  if (r.duplicate) return { seq: r.item.seq, id, duplicate: true };
  return { seq: r.item.seq, id, event: ownerEvent(r.item, text, target).seq };
}

// #2092: the owner sends an attachment from Cloud SI. The feed keeps it as an owner file item (bytes under feed-files, downloadable
// by the same GET /feed/file/<id>); the sessions get one owner message that names the file, so the asking session knows it exists.
async function feedSendFile(q, bytes) {
  if (!bytes.length) throw Object.assign(new Error('empty file'), { status: 400 });
  const caption = q.get('caption') ? Buffer.from(q.get('caption'), 'base64').toString('utf8') : '';
  const { target, chat_id, thread_id } = ownerTarget({ topic: q.get('topic') || undefined, chat_id: q.get('chat_id') || undefined, thread_id: q.get('thread_id') ?? undefined, reply_to: q.get('reply_to') || undefined });
  const id = String(q.get('id') || newOwnerId());
  const r = feed.addFile({ id, bytes, name: q.get('filename'), mime: q.get('mime'), caption, chat_id, thread_id, kind: 'owner', from: 'me', reply_to: target?.id });
  if (r.duplicate) return { seq: r.item.seq, id, duplicate: true };
  const f = r.item.file;
  const text = `[attachment ${f.name}, ${f.mime}, ${f.size} bytes, feed file ${id}]${caption ? ` ${caption}` : ''}`;
  return { seq: r.item.seq, id, event: ownerEvent(r.item, text, target).seq };
}

// #2103 P6: edit and delete. The feed token acts as the owner (its own items only), the relay token as the c3-bot (the bot's items
// only). An owner change also reaches the sessions as one event (feed.edit / feed.delete, source cloud-si) with the item id, so the
// session that got the original message knows; routers act on telegram.message only, so it is never taken as a new owner message.
// A change by the c3-bot wakes the devices like a new item.
function feedEdit(b, scope) {
  const actor = scope === 'feed' ? 'owner' : 'relay';
  const prev = feed.byId.get(String(b.id ?? ''))?.text;
  const { item, changed } = feed.edit(b.id, b.text, actor);
  let event = null;
  if (changed && actor === 'owner') event = relay.publish('feed.edit', { source: 'cloud-si', id: item.id, feed_seq: item.seq, chat_id: item.chat_id, thread_id: item.thread_id, text: item.text, previous: prev ?? '' }).seq;
  if (changed && actor === 'relay') void wake.fire(item);
  return { seq: item.seq, id: item.id, rev: item.rev, changed, edited_at: item.edited_at ?? null, versions: (item.versions || []).length, event };
}
function feedDelete(b, scope) {
  const actor = scope === 'feed' ? 'owner' : 'relay';
  const { item, changed } = feed.remove(b.id, actor);
  let event = null;
  if (changed && actor === 'owner') event = relay.publish('feed.delete', { source: 'cloud-si', id: item.id, feed_seq: item.seq, chat_id: item.chat_id, thread_id: item.thread_id }).seq;
  if (changed && actor === 'relay') void wake.fire(item);
  return { seq: item.seq, id: item.id, rev: item.rev, changed, deleted: true, deleted_at: item.deleted_at, event };
}

async function cloudAnswer(req, res) {
  const ev = relay.ingestCloudChatAnswer(await readBody(req));
  return ev ? json(res, 200, { ok: true, seq: ev.seq }) : json(res, 400, { ok: false, error: 'poll_id required' });
}

async function doSend(msg) {
  const chat_id = msg.chat_id ?? DEFAULT_CHAT;
  if (!chat_id || typeof msg.text !== 'string' || !msg.text) throw Object.assign(new Error('chat_id (or default) and text required'), { status: 400 });
  try {
    const sending = sender().send({ chat_id, text: msg.text, thread_id: msg.thread_id });
    // #2082: fire-and-forget AFTER the Telegram call has started; never awaited, never throws, so /send status and latency are unchanged.
    void chatMirror.fire({ chat_id, thread_id: msg.thread_id, text: msg.text });
    // #2092: the third sink, independent too: a feed failure never changes the /send answer.
    try { feed.add({ id: `send-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, kind: 'text', chat_id, thread_id: msg.thread_id, text: msg.text }); } catch { /* the feed never blocks Telegram */ }
    const r = await sending;
    relay.publish('telegram.sent', { chat_id, thread_id: msg.thread_id ?? null, text: msg.text, ...r });
    return r;
  } catch (e) { throw Object.assign(e, { status: e.code === 'unconfigured' ? 503 : 502 }); }
}

// Webhook receiver. Authenticated ONLY by Telegram's secret_token header (constant-time compare); no secret configured
// means the route answers 503 rather than accepting anonymous posts. The body is answered 200 fast; one bad update never
// makes Telegram retry-storm (a 200 is returned for parseable bodies even when the update is dropped).
async function webhook(req, res) {
  if (!WEBHOOK_SECRET) return json(res, 503, { ok: false, error: 'webhook secret not configured' });
  const h = String(req.headers['x-telegram-bot-api-secret-token'] || '');
  if (!h || !eq(h, WEBHOOK_SECRET)) return json(res, 401, { ok: false, error: 'unauthorized' });
  let u; try { u = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  if (u && typeof u.selftest === 'string') { selfTests.add(u.selftest); return json(res, 200, { ok: true, selftest: true }); }
  failover.noteWebhookUpdate();
  relay.ingestUpdate(u, 'A');
  json(res, 200, { ok: true });
}

// Self-test of the whole public path: POST a probe to our own public webhook URL with the secret header and see it arrive.
export async function selfTest(f = fetch) {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    const r = await f(WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET }, body: JSON.stringify({ selftest: nonce }), signal: AbortSignal.timeout(10000) });
    const ok = r.status === 200 && selfTests.has(nonce);
    selfTests.delete(nonce);
    return ok;
  } catch { return false; }
}

// Mode switch. Entering polling: deleteWebhook first, the getUpdates loop opens only after it succeeded (drop_pending_updates
// false, so queued updates are read by getUpdates). Leaving polling: close the loop first, then setWebhook.
async function enterPolling() {
  try { const j = await botA.api('deleteWebhook', { drop_pending_updates: false }, 15000); pollEnabled = !!j.ok; if (!j.ok) failover.reason = `deleteWebhook failed: ${j.description || 'not ok'}`; }
  catch (e) { pollEnabled = false; failover.reason = `deleteWebhook failed: ${String(e.message || e).split(botA.token).join('***')}`; }
}
async function leavePolling() {
  pollEnabled = false;
  try { const j = await botA.setWebhook({ url: WEBHOOK_URL, secret_token: WEBHOOK_SECRET }); if (!j.ok) { failover.actionFailed('setWebhook', j.description || 'not ok'); await enterPolling(); } }
  catch (e) { failover.actionFailed('setWebhook', String(e.message || e).split(botA.token).join('***')); await enterPolling(); }
}

// One health tick. In webhook mode: idempotent setWebhook if unregistered, getWebhookInfo (error / last_error), self-test of
// the public route when the chat has been silent. In polling mode: self-test the public route and switch back when it
// has been healthy for recoverChecks ticks. Secrets are never logged.
export async function healthTick({ self = selfTest } = {}) {
  if (failover.state === 'degraded') return failover.snapshot();
  if (failover.polling) {
    if (!pollEnabled) await enterPolling(); // a failed deleteWebhook is retried every tick
    const r = failover.evaluate({ selfTestOk: await self() });
    if (r.action === 'setWebhook') await leavePolling();
    return failover.snapshot();
  }
  const sig = {};
  try {
    let j = await botA.getWebhookInfo();
    if (!j.ok) sig.infoError = `${j.error_code || ''} ${j.description || 'not ok'}`.trim();
    else {
      // #2087: a webhook registered before polls existed lacks poll_answer/poll; re-register it with the full list.
      const have = new Set(j.result.allowed_updates || []);
      if (j.result.url !== WEBHOOK_URL || ALLOWED_UPDATES.some((t) => !have.has(t))) {
        const set = await botA.setWebhook({ url: WEBHOOK_URL, secret_token: WEBHOOK_SECRET });
        if (!set.ok) sig.notRegistered = true; else { j = await botA.getWebhookInfo(); }
      }
      if (j.ok && j.result.last_error_date) { sig.lastErrorAt = j.result.last_error_date * 1000; sig.lastErrorMessage = j.result.last_error_message; }
    }
  } catch (e) { sig.infoError = String(e.message || e).split(botA.token).join('***'); }
  let r = failover.evaluate(sig);
  if (r.needSelfTest) r = failover.evaluate({ ...sig, selfTestOk: await self() });
  if (r.action === 'deleteWebhook') await enterPolling();
  return failover.snapshot();
}

export const server = http.createServer(async (req, res) => {
  try {
    const { url, path } = route(req);
    if (req.method === 'GET' && path === '/health') return json(res, 200, health());
    if (req.method === 'POST' && (path === '/telegram/webhook' || path === '/webhook')) return await webhook(req, res);
    // #2087: the Cloud Chat bridge forwards a vote with C3_PUBLISH_TOKEN (the secret it already shares with this relay), accepted on this one route only.
    if (req.method === 'POST' && path === '/cloudchat/poll_answer' && PUBLISH_TOKEN && bearerOf(req.headers.authorization) && eq(bearerOf(req.headers.authorization), PUBLISH_TOKEN)) return await cloudAnswer(req, res);
    const scope = scopeOf(req, url);
    if (!scope) { accessLog(req, path, null, 401); return json(res, 401, { ok: false, error: 'unauthorized' }); }
    if (scope === 'read' || scope === 'feed') {
      const ok = scope === 'read' ? READ_ROUTES.has(`${req.method} ${path}`) : (FEED_ROUTES.has(`${req.method} ${path}`) || isFeedFile(req.method, path));
      if (!ok) { accessLog(req, path, scope, 403); return json(res, 403, { ok: false, error: `${scope}-only token: this route needs the relay token` }); }
      if (!readAllowed()) { accessLog(req, path, scope, 429); res.setHeader('retry-after', '60'); return json(res, 429, { ok: false, error: 'rate limited' }); }
      const waits = path === '/poll' || path === '/events' || path === '/feed';
      if (waits && readLimiter.waiters >= READ_MAX_WAITERS) { accessLog(req, path, scope, 429, { waiters: readLimiter.waiters }); res.setHeader('retry-after', '5'); return json(res, 429, { ok: false, error: 'too many read waiters' }); }
      if (waits) { readLimiter.waiters++; let done = false; const dec = () => { if (!done) { done = true; readLimiter.waiters--; } }; res.on('close', dec); res.on('finish', dec); }
      let logged = false; const log1 = () => { if (!logged) { logged = true; accessLog(req, path, scope, res.statusCode); } };
      res.on('finish', log1); res.on('close', log1);
    }

    // Session lease (#1795): one answering session for non-reply owner messages. Holder names are bearer-only (not in /health).
    if (req.method === 'POST' && path === '/claim') { const b = await readBody(req); return json(res, 200, { ok: true, ...lease.claim(b.session, b.ttl) }); }
    if (req.method === 'POST' && path === '/release') { const b = await readBody(req); return json(res, 200, { ok: true, ...lease.release(b.session) }); }
    if (req.method === 'GET' && path === '/claim') return json(res, 200, { ok: true, ...lease.snapshot() });

    // #2087 polls (relay token only; read scope gets 403 from READ_ROUTES). /polls/register: infra-mcp tells the relay the chat,
    // thread, message id, question and options of the poll it just sent (a Telegram poll update carries neither chat nor message).
    // /cloudchat/poll_answer: the Cloud Chat bridge forwards a vote on its poll as a cloudchat.poll_answer event.
    if (req.method === 'POST' && path === '/polls/register') {
      const p = relay.registerPoll(await readBody(req));
      return p ? json(res, 200, { ok: true, poll: p }) : json(res, 400, { ok: false, error: 'poll_id required' });
    }
    if (req.method === 'POST' && path === '/cloudchat/poll_answer') return await cloudAnswer(req, res);
    // #2092 P2: the C3 Bot feed. Publishing (relay token only) comes from cloud-infra-mcp's third sink and from /send below; reading,
    // voting and writing as the owner are also open to the feed token. Items carry the DM / group / topic / thread ids.
    if (req.method === 'GET' && path === '/feed' && url.searchParams.has('before')) {
      // #2103 P3: history older than `before` (no wait); cursor = the oldest seq returned, so the next page asks before it.
      const before = Math.max(+(url.searchParams.get('before') || 0) || 0, 0);   // NaN -> 0 (empty page)
      const limit = Math.min(Math.max(+(url.searchParams.get('limit') || 100), 1), 500);
      const { items, more } = feed.before(before, limit);
      return json(res, 200, { ok: true, head: feed.cursor, cursor: items.length ? items[0].seq : before, more, items, topics: TOPICS });
    }
    if (req.method === 'GET' && path === '/feed/search') {
      const q = String(url.searchParams.get('q') || '').slice(0, 200);
      if (!q.trim()) return json(res, 400, { ok: false, error: 'q required' });
      const limit = Math.min(Math.max(+(url.searchParams.get('limit') || 50), 1), 200);
      return json(res, 200, { ok: true, head: feed.cursor, q, items: feed.search(q, limit) });
    }
    if (req.method === 'GET' && path === '/feed/read') return json(res, 200, { ok: true, head: feed.cursor, marks: feed.reads });
    if (req.method === 'POST' && path === '/feed/read') {
      const b = await readBody(req);
      return json(res, 200, { ok: true, ...feed.markRead(b.chat_id, b.thread_id, b.seq) });
    }
    if (req.method === 'GET' && path === '/feed') {
      const after = +(url.searchParams.get('after') || 0);
      const wait = Math.min(+(url.searchParams.get('wait') || 0), POLL_MAX_WAIT_S) * 1000;
      const limit = Math.min(Math.max(+(url.searchParams.get('limit') || 100), 1), 500);
      const aborted = new Promise((r) => req.on('close', () => r(null)));
      const items = await Promise.race([feed.waitFor(after, wait, limit), aborted]);
      if (items === null) return;
      return json(res, 200, { ok: true, head: feed.cursor, cursor: items.length ? items[items.length - 1].seq : Math.max(after, 0), items, topics: TOPICS });
    }
    // Feed, FCM (dormant) and ntfy wake state (relay token only; the wake topics are never shown). Kept off /health so that shape stays identical to the Go port's (parity).
    if (req.method === 'GET' && path === '/feed/status') return json(res, 200, { ok: true, feedTokenConfigured: !!FEED_TOKEN, feed: { cursor: feed.cursor, items: feed.items.length, persist: feed.persist }, fcm: { state: fcm.state, sent: fcm.stats.sent, failed: fcm.stats.failed, lastError: fcm.stats.lastError }, wake: wake.status() });
    if (req.method === 'GET' && path.startsWith('/feed/file/')) {
      const id = decodeURIComponent(path.slice('/feed/file/'.length));
      const it = feed.byId.get(id); const bytes = it?.file ? feed.readFile(id) : null;
      if (!bytes) return json(res, 404, { ok: false, error: 'no such file' });
      if (it.deleted && scope === 'feed') return json(res, 410, { ok: false, error: 'deleted' });   // #2103 P6: the bytes stay for the sessions only
      res.writeHead(200, { 'content-type': it.file.mime || 'application/octet-stream', 'content-length': bytes.length, 'content-disposition': `attachment; filename="${it.file.name}"`, 'x-content-type-options': 'nosniff' });
      return res.end(bytes);
    }
    if (req.method === 'POST' && path === '/feed/answer') return json(res, 200, { ok: true, ...(await feedAnswer(await readBody(req))) });
    if (req.method === 'POST' && path === '/feed/react') {
      const b = await readBody(req);
      // #2103 P6: multi-reactor. The feed token is always the owner ('me'); the relay token names its reactor in `by` (default c3-bot).
      const it = feed.react(b.id, b.emoji, b.on !== false, scope === 'feed' ? 'me' : (b.by ?? 'c3-bot'));
      return it ? json(res, 200, { ok: true, seq: it.seq, reactions: it.reactions, reactors: it.reactors }) : json(res, 404, { ok: false, error: 'no such item, bad emoji name or bad reactor' });
    }
    if (req.method === 'POST' && path === '/feed/edit') return json(res, 200, { ok: true, ...feedEdit(await readBody(req), scope) });
    if (req.method === 'POST' && path === '/feed/delete') return json(res, 200, { ok: true, ...feedDelete(await readBody(req), scope) });
    if (req.method === 'POST' && path === '/feed/send/file') return json(res, 200, { ok: true, ...(await feedSendFile(url.searchParams, await readRaw(req, MAX_FILE))) });
    if (req.method === 'POST' && path === '/feed/send') return json(res, 200, { ok: true, ...(await feedSend(await readBody(req))) });
    if (req.method === 'POST' && path === '/feed/publish') {
      const b = await readBody(req);
      const r = feed.add({ ...b, id: b.id ?? b.publish_id });
      return json(res, 200, { ok: true, seq: r.item.seq, id: r.item.id, duplicate: r.duplicate, topic: r.item.topic, surface: r.item.surface });
    }
    if (req.method === 'POST' && path === '/feed/publish/file') {
      const q = url.searchParams;
      const bytes = await readRaw(req, MAX_FILE);
      const r = feed.addFile({ id: q.get('id') || q.get('publish_id'), bytes, name: q.get('filename'), mime: q.get('mime'), chat_id: q.get('chat_id'), thread_id: q.get('thread_id'), caption: q.get('caption') ? Buffer.from(q.get('caption'), 'base64').toString('utf8') : '' });
      return json(res, 200, { ok: true, seq: r.item.seq, id: r.item.id, duplicate: r.duplicate });
    }
    if (req.method === 'POST' && path === '/send') return json(res, 200, { ok: true, ...(await doSend(await readBody(req))) });
    // #2065 live end-to-end probe (relay token only): publishes one relay.test event, never a Telegram message. Routers skip
    // every type but telegram.message, so no session treats it as an owner message. Used by e2e-longpoll.mjs.
    if (req.method === 'POST' && path === '/publish') {
      const b = await readBody(req);
      const nonce = String(b.nonce || '');
      if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(nonce)) return json(res, 400, { ok: false, error: 'nonce (1-64 of [A-Za-z0-9_.:-]) required' });
      const ev = relay.publish('relay.test', { nonce });
      return json(res, 200, { ok: true, seq: ev.seq, ts: ev.ts });
    }

    if (req.method === 'GET' && path === '/poll') { // long-poll fallback: cursor in, events + new cursor out
      const after = +(url.searchParams.get('after') || 0);
      const wait = Math.min(+(url.searchParams.get('wait') || 25), POLL_MAX_WAIT_S) * 1000;
      const aborted = new Promise((r) => req.on('close', () => r(null)));
      const evs = await Promise.race([relay.waitFor(after, wait), aborted]);
      if (evs === null) return;
      return json(res, 200, { ok: true, head: relay.cursor, cursor: evs.length ? evs[evs.length - 1].seq : Math.max(after, 0), events: evs });
    }

    if (req.method === 'GET' && path === '/events') { // SSE, resumable with Last-Event-ID or ?after=
      if (clients >= MAX_CLIENTS) return json(res, 429, { ok: false, error: 'too many clients' });
      clients++;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const after = +(req.headers['last-event-id'] || url.searchParams.get('after') || 0);
      const write = (e) => res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.write(': connected\n\n');
      for (const e of relay.since(after, relay.bufferSize)) write(e);
      const unsub = relay.subscribe(write);
      const ka = setInterval(() => res.write(': keepalive\n\n'), 20000);
      req.on('close', () => { clearInterval(ka); unsub(); clients--; });
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  } catch (e) { json(res, e.status || 500, { ok: false, error: e.message }); }
});

// WebSocket /ws: server pushes events as JSON text; client may send {type:"send",chat_id?,text} or {type:"since",after}.
server.on('upgrade', (req, socket) => {
  const { url, path } = route(req);
  if (path !== '/ws') return socket.destroy();
  // /ws carries send frames: the relay token only (a read-scope token is refused here).
  if (!bearerOk(req, url)) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
  if (clients >= MAX_CLIENTS) { socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
  clients++;
  let unsub = () => {};
  const conn = accept(req, socket, {
    onClose: () => { unsub(); clients--; },
    onMessage: async (text, c) => {
      let m; try { m = JSON.parse(text); } catch { return c.send(JSON.stringify({ type: 'error', error: 'invalid JSON' })); }
      if (m.type === 'send') {
        try { c.send(JSON.stringify({ type: 'send.ok', id: m.id ?? null, ...(await doSend(m)) })); }
        catch (e) { c.send(JSON.stringify({ type: 'error', id: m.id ?? null, error: e.message })); }
      } else if (m.type === 'since') for (const e of relay.since(+m.after || 0, relay.bufferSize)) c.send(JSON.stringify(e));
      else c.send(JSON.stringify({ type: 'error', error: 'unknown type' }));
    },
  });
  if (!conn) { clients--; return; }
  const after = +(url.searchParams.get('after') || 0);
  conn.send(JSON.stringify({ type: 'hello', cursor: relay.cursor, telegram: telegram.state }));
  for (const e of relay.since(after, relay.bufferSize)) conn.send(JSON.stringify(e));
  unsub = relay.subscribe((e) => conn.send(JSON.stringify(e)));
});

if (env.NODE_ENV !== 'test') {
  server.listen(PORT, HOST, () => console.log(`c3bot-relay on ${HOST}:${PORT}${BASE} botA=${botA.configured} webhookSecret=${!!WEBHOOK_SECRET}`));
  botA.loop((u) => relay.ingestUpdate(u, 'P'), { gate: () => pollEnabled && failover.polling });
  const every = +(env.CHECK_INTERVAL_S || 60) * 1000;
  healthTick().catch(() => {});
  const timer = setInterval(() => healthTick().catch(() => {}), every);
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { clearInterval(timer); relay.flush(); feed.flush(); telegram.stop(); server.close(); process.exit(0); });
}
