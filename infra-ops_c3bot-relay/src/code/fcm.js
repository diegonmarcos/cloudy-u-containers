// #2092 P3: Google FCM data-message wake for Cloud SI on every new C3 Bot feed item, so the app updates without polling.
// FCM HTTP v1 (the legacy server key API is shut down): a Google service account JSON in the secret FCM_SERVICE_ACCOUNT_JSON
// (declared in build.json secrets.optional; .secrets only, never logged) signs an RS256 JWT, which is exchanged for a short-lived
// OAuth token (scope firebase.messaging); the message goes to the topic FCM_TOPIC (default c3bot-feed) as a DATA message with
// ids only (never message text), so the phone then pulls the feed over its fleet-bearer route. Not configured = off, reported
// by /health as fcm.state "unconfigured"; the secret is not in the vault yet, so this stays dormant until the owner files it.
// fire() NEVER rejects and is never awaited by a publish: a failing FCM never blocks a sink or the feed.
import { createSign } from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');

export function fcmConfig(env = process.env) {
  const raw = String(env.FCM_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (!j.client_email || !j.private_key || !j.project_id) return null;
    return { email: j.client_email, key: j.private_key, project: j.project_id, tokenUri: j.token_uri || 'https://oauth2.googleapis.com/token', topic: String(env.FCM_TOPIC || 'c3bot-feed') };
  } catch { return null; }
}

export function signJwt(cfg, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: cfg.email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: cfg.tokenUri, iat, exp: iat + 3600 }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(cfg.key);
  return `${head}.${body}.${b64u(sig)}`;
}

// The wake carries ids only: seq to pull from, the item's kind/surface/topic so the app can badge before it pulls.
export function wakeMessage(cfg, item) {
  return { message: { topic: cfg.topic, data: { type: 'c3bot_feed', seq: String(item.seq), id: item.id, kind: item.kind, surface: item.surface, topic_key: item.topic || '' }, android: { priority: 'high' } } };
}

export function createFcm({ env = process.env, fetchImpl = fetch, timeoutMs = 8000, now = () => Date.now(), log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const stats = { sent: 0, failed: 0, skipped: 0, lastError: null };
  let tok = { value: '', exp: 0 };
  async function token(cfg) {
    if (tok.value && now() < tok.exp - 60000) return tok.value;
    const r = await fetchImpl(cfg.tokenUri, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signJwt(cfg, now()) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw Object.assign(new Error(`token http ${r.status}`), { reason: `oauth http ${r.status}` });
    const j = await r.json();
    if (!j.access_token) throw Object.assign(new Error('no access_token'), { reason: 'oauth: no token' });
    tok = { value: j.access_token, exp: now() + (+j.expires_in || 3600) * 1000 };
    return tok.value;
  }
  async function fire(item) {
    try {
      const cfg = fcmConfig(env);
      if (!cfg) { stats.skipped++; return { status: 'skipped', reason: 'not configured' }; }
      const t = await token(cfg);
      const r = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.project)}/messages:send`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify(wakeMessage(cfg, item)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.status === 401) tok = { value: '', exp: 0 };
      if (!r.ok) { stats.failed++; stats.lastError = `http ${r.status}`; log({ log: 'fcm', status: 'failed', http: r.status }); return { status: 'failed', reason: `http ${r.status}` }; }
      stats.sent++; stats.lastError = null;
      return { status: 'ok', reason: '' };
    } catch (e) { // reason is a class, never a URL, a key or a token
      stats.failed++;
      const reason = e && e.reason ? e.reason : e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'unreachable';
      stats.lastError = reason;
      try { log({ log: 'fcm', status: 'failed', reason }); } catch { /* logging never breaks a publish */ }
      return { status: 'failed', reason };
    }
  }
  return { fire, stats, get state() { return fcmConfig(env) ? (stats.failed && stats.lastError ? 'error' : 'ready') : 'unconfigured'; } };
}
