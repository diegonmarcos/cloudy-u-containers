// #2092 / #2103 push wake over the fleet's own ntfy (UnifiedPush style). No Firebase, no Google push dependency: on every new
// owner-visible feed item (an item the owner did not write) the relay publishes one CONTENT-FREE message to each device's own ntfy
// topic; Cloud SI holds a subscription on its topic and, on a wake, runs its ordinary feed fetch over the fleet-bearer route.
// Topics: one per device, an unguessable 64-hex value minted in CI (sops-create) and kept in the vault. The relay reads every
// C3BOT_WAKE_TOPIC_<DEVICE> from .secrets; the same value reaches that device only through its sealed delivery bundle
// (appcred ntfy.wake_topic), so the topic name is the capability and is never logged, never in /feed/status, never in a reply.
// The ntfy base is C3BOT_NTFY_URL (build.json containers.app.ntfy_url, the mesh name). The body is the feed head only (a number,
// no text, no id); ntfy keeps it in its cache so a phone that reconnects catches a missed wake with since=, and never forwards it
// to Firebase (Firebase: no).
// fire() NEVER rejects and is never awaited by a publish: a failing ntfy never blocks a sink or the feed. Wakes coalesce per
// topic: while one publish is in flight, later items mark the topic dirty and exactly one more wake follows.
export const TOPIC_RE = /^[A-Za-z0-9_-]{32,64}$/;

export function wakeConfig(env = process.env) {
  const url = String(env.C3BOT_NTFY_URL || '').trim().replace(/\/+$/, '');
  const topics = Object.keys(env).filter((k) => /^C3BOT_WAKE_TOPIC_[A-Z0-9_]{1,40}$/.test(k)).sort()
    .map((k) => ({ device: k.slice('C3BOT_WAKE_TOPIC_'.length).toLowerCase(), topic: String(env[k] || '').trim() }))
    .filter((t) => TOPIC_RE.test(t.topic));
  if (!/^https?:\/\/[^/?#\s]+$/.test(url) || !topics.length) return { url, topics, configured: false };
  return { url, topics, configured: true };
}

export function createWake({ env = process.env, fetchImpl = fetch, timeoutMs = 8000, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const stats = { sent: 0, failed: 0, skipped: 0, coalesced: 0, lastError: null, lastAt: null };
  const busy = new Map();   // topic -> { dirty, head }
  async function post(cfg, t, head) {
    try {
      const r = await fetchImpl(`${cfg.url}/${t.topic}`, {
        method: 'POST', redirect: 'error', body: String(head),
        headers: { 'content-type': 'text/plain', 'x-priority': '5', 'x-tags': 'c3wake', firebase: 'no' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) { stats.failed++; stats.lastError = `http ${r.status}`; log({ log: 'wake', status: 'failed', device: t.device, http: r.status }); return; }
      stats.sent++; stats.lastError = null; stats.lastAt = Date.now();
    } catch (e) { // reason is a class, never the topic or the URL
      stats.failed++;
      const reason = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'unreachable';
      stats.lastError = reason;
      try { log({ log: 'wake', status: 'failed', device: t.device, reason }); } catch { /* logging never breaks a publish */ }
    }
  }
  async function one(cfg, t, head) {
    const b = busy.get(t.topic);
    if (b) { b.dirty = true; b.head = Math.max(b.head, head); stats.coalesced++; return; }
    const st = { dirty: false, head };
    busy.set(t.topic, st);
    try {
      await post(cfg, t, head);
      while (st.dirty) { st.dirty = false; await post(cfg, t, st.head); }
    } finally { busy.delete(t.topic); }
  }
  async function fire(item) {
    try {
      const cfg = wakeConfig(env);
      if (!cfg.configured) { stats.skipped++; return { status: 'skipped', reason: 'not configured' }; }
      const head = Number(item?.seq) || 0;
      await Promise.all(cfg.topics.map((t) => one(cfg, t, head)));
      return { status: stats.lastError ? 'failed' : 'ok', reason: stats.lastError || '' };
    } catch { stats.failed++; stats.lastError = 'internal'; return { status: 'failed', reason: 'internal' }; }
  }
  // The topics are never reported, only how many devices are subscribed.
  const status = () => {
    const cfg = wakeConfig(env);
    return { state: cfg.configured ? (stats.lastError ? 'error' : 'ready') : 'unconfigured', devices: cfg.topics.length, urlConfigured: !!cfg.url,
      sent: stats.sent, failed: stats.failed, coalesced: stats.coalesced, lastError: stats.lastError };
  };
  return { fire, stats, status, get state() { return status().state; } };
}
