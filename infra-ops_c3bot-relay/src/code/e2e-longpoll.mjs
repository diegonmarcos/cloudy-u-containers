// #2065 live end-to-end check of instant push: a long-poll is waiting, the relay publishes one relay.test event
// (POST /publish, relay token, no Telegram message), and the long-poll must return it in under 2 s.
// Run inside the container (its own env carries the tokens; nothing on the command line):
//   node /app/e2e-longpoll.mjs
// Env: C3BOT_RELAY_TOKEN (publishes), C3BOT_RELAY_READ_TOKEN (optional: the long-poll then uses the read scope, and
// /send with it must answer 403), E2E_URL (default http://$HTTP_HOST:$PORT$BASE_PATH), E2E_MAX_MS (default 2000).
// Prints one JSON line {ok, ms, scope, readSendRefused, ...}; exit 0 on pass, 1 on fail. Tokens are never printed.
const env = process.env;
const base = (env.E2E_URL || `http://${env.HTTP_HOST || '127.0.0.1'}:${env.PORT || 3119}${env.BASE_PATH || '/c3bot-relay'}`).replace(/\/$/, '');
const full = env.C3BOT_RELAY_TOKEN || '';
const read = env.C3BOT_RELAY_READ_TOKEN || '';
const maxMs = +(env.E2E_MAX_MS || 2000);
const out = (o) => { console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); };
if (!full) out({ ok: false, error: 'C3BOT_RELAY_TOKEN not set' });
const pollTok = read || full;
const scope = read ? 'read' : 'full';
const H = (t) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

try {
  const h = await (await fetch(`${base}/poll?after=0&wait=0`, { headers: H(pollTok), signal: AbortSignal.timeout(10000) })).json();
  const head = Number(h.head ?? h.cursor ?? 0) || 0;
  const nonce = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let tPub = 0;
  const waiting = (async () => {
    let after = head;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) { // a real message may land first: keep polling until our nonce shows up
      const r = await (await fetch(`${base}/poll?after=${after}&wait=25`, { headers: H(pollTok), signal: AbortSignal.timeout(40000) })).json();
      const hit = (r.events || []).find((e) => e.type === 'relay.test' && e.nonce === nonce);
      if (hit) return { at: Date.now(), seq: hit.seq };
      after = Number(r.cursor ?? after) || after;
    }
    return null;
  })();
  await new Promise((r) => setTimeout(r, 300)); // the long-poll is parked on the relay before the publish
  tPub = Date.now();
  const p = await fetch(`${base}/publish`, { method: 'POST', headers: H(full), body: JSON.stringify({ nonce }), signal: AbortSignal.timeout(10000) });
  if (p.status !== 200) out({ ok: false, error: `publish HTTP ${p.status}` });
  const got = await waiting;
  if (!got) out({ ok: false, error: 'long-poll never returned the published event', scope });
  const ms = got.at - tPub;
  let readSendRefused = null;
  if (read) {
    const s = await fetch(`${base}/send`, { method: 'POST', headers: H(read), body: JSON.stringify({ text: 'e2e: must be refused' }), signal: AbortSignal.timeout(10000) });
    readSendRefused = s.status === 403;
  }
  out({ ok: ms < maxMs && readSendRefused !== false, ms, maxMs, scope, seq: got.seq, readSendRefused });
} catch (e) {
  out({ ok: false, error: String(e && e.message || e).split(full).join('***').split(read || '\u0000').join('***') });
}
