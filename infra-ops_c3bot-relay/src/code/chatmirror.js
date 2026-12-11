// #2082 C6: mirror what /send relays on Telegram into the Cloud Chat group of the same forum topic.
// POST {C3_CHAT_PUBLISH_URL}/c3/publish on the Mattermost bridge, bearer C3_PUBLISH_TOKEN (.secrets only).
// Fire-and-forget: fire() returns a promise that NEVER rejects and is never awaited by /send, so the /send status and latency
// are exactly what they were without the mirror. 5 s timeout. Off (skipped) unless both env vars are set.
import { randomUUID } from 'node:crypto';

export const TIMEOUT_MS = 5000;

export function mirrorConfig(env = process.env) {
  const url = String(env.C3_CHAT_PUBLISH_URL || '').trim().replace(/\/+$/, '');
  const token = String(env.C3_PUBLISH_TOKEN || '').trim();
  return url && token ? { url, token } : null;
}

export function createMirror({ env = process.env, fetchImpl = fetch, timeoutMs = TIMEOUT_MS, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const stats = { ok: 0, skipped: 0, failed: 0 };
  async function fire({ chat_id, thread_id, text }) {
    try {
      const cfg = mirrorConfig(env);
      if (!cfg) { stats.skipped++; return { status: 'skipped', reason: 'not configured' }; }
      const publish_id = randomUUID();
      const r = await fetchImpl(`${cfg.url}/c3/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
        body: JSON.stringify({ publish_id, chat_id: String(chat_id), thread_id: thread_id ?? null, text }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) { stats.failed++; log({ log: 'chat-mirror', status: 'failed', http: r.status, publish_id }); return { status: 'failed', reason: `http ${r.status}` }; }
      const j = await r.json().catch(() => ({}));
      if (j.mirrored === false) { stats.skipped++; return { status: 'skipped', reason: j.reason || 'not mirrored' }; }
      stats.ok++;
      return { status: 'ok', reason: '' };
    } catch (e) { // never throws: the reason is the error class only (no URL, no token)
      stats.failed++;
      const reason = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'unreachable';
      try { log({ log: 'chat-mirror', status: 'failed', reason }); } catch { /* logging never breaks a send */ }
      return { status: 'failed', reason };
    }
  }
  return { fire, stats };
}
