// #2092 P2: the C3 Bot feed for Cloud SI, served by c3-public-api. The phone holds the FLEET BEARER (Cloud Account delivers it) and
// nothing of the relay: it calls this route mesh first (c3-public-api.mesh.diegonmarcos.com:8087/c3bot/feed, no edge) and, off the
// mesh, https://api.diegonmarcos.com/pub/c3bot/feed behind the edge gate (introspect-proxy validates the bearer and stamps
// X-Auth-User; the mesh check reads the socket address, never the forwarded-for header). This service then talks to the c3bot-relay on the mesh with its own feed token (C3BOT_FEED_TOKEN, .secrets only,
// feed routes only: it can never /send, /ws or /poll). The relay's bearer never reaches the phone and the fleet bearer never
// reaches the relay.
//
// Zero local imports on purpose: test-c3bot-feed.ts loads this module directly under `node` (native TS stripping).

export interface FeedCfg { base: string; token: string }

export function feedCfg(env: Record<string, string | undefined>): FeedCfg | null {
  const token = (env.C3BOT_FEED_TOKEN ?? "").trim();
  const base = (env.C3BOT_RELAY_URL ?? "http://c3bot-relay-http-3119.mesh.diegonmarcos.com").trim().replace(/\/+$/, "");
  return token && base ? { base, token } : null;
}

const MESH = /^(10\.0\.0\.|10\.1\.0\.|172\.(1[6-9]|2\d|3[01])\.|127\.0\.0\.1$|::1$)/;
const hdr = (h: Record<string, string | string[] | undefined>, k: string): string => {
  const v = h[k]; const s = Array.isArray(v) ? v[0] : v; return s ? s.trim() : "";
};

/**
 * Who may read: a request the edge gate stamped (X-Auth-User from the bearer path, Remote-User from the cookie path), or a request
 * from the mesh that carries a bearer (the mesh is the trust boundary: rules/addressing.md mesh first; the bearer is required so a
 * stray mesh client without credentials still reads nothing, and the same app code path works on both routes). null = refuse.
 */
export function feedWho(headers: Record<string, string | string[] | undefined>, ip: string): string | null {
  const u = hdr(headers, "x-auth-user") || hdr(headers, "remote-user");
  if (u) return u;
  if (MESH.test(ip) && /^Bearer\s+\S+/.test(hdr(headers, "authorization"))) return "mesh";
  return null;
}

export const WAIT_MAX_S = 20;

export interface Upstream { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs: number; raw?: boolean }

const ID = /^[A-Za-z0-9_.:-]{1,80}$/;

/** GET /feed: only after, wait (capped), limit pass; everything else is dropped. */
export function feedRead(q: Record<string, unknown>): Upstream {
  const n = (v: unknown, d: number, max: number) => { const x = Math.floor(Number(v)); return Number.isFinite(x) && x >= 0 ? Math.min(x, max) : d; };
  const wait = n(q.wait, 0, WAIT_MAX_S);
  const p = new URLSearchParams({ after: String(n(q.after, 0, Number.MAX_SAFE_INTEGER)), wait: String(wait), limit: String(Math.max(1, n(q.limit, 100, 500))) });
  return { method: "GET", path: `/feed?${p}`, timeoutMs: (wait + 10) * 1000 };
}

export function feedFile(id: unknown): Upstream | null {
  return typeof id === "string" && ID.test(id) ? { method: "GET", path: `/feed/file/${encodeURIComponent(id)}`, timeoutMs: 30_000, raw: true } : null;
}

/** POST /feed/answer {poll_id, option_ids}: nothing else is forwarded. */
export function feedAnswer(b: unknown): Upstream | null {
  const o = (b ?? {}) as { poll_id?: unknown; option_ids?: unknown };
  if (typeof o.poll_id !== "string" || !ID.test(o.poll_id) || !Array.isArray(o.option_ids)) return null;
  const ids = o.option_ids.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x < 10);
  return { method: "POST", path: "/feed/answer", body: { poll_id: o.poll_id, option_ids: ids }, timeoutMs: 10_000 };
}

/** POST /feed/react {id, emoji, on}: an emoji NAME only. */
export function feedReact(b: unknown): Upstream | null {
  const o = (b ?? {}) as { id?: unknown; emoji?: unknown; on?: unknown };
  if (typeof o.id !== "string" || !ID.test(o.id) || typeof o.emoji !== "string" || !/^[a-z0-9_+-]{1,32}$/.test(o.emoji)) return null;
  return { method: "POST", path: "/feed/react", body: { id: o.id, emoji: o.emoji, on: o.on !== false }, timeoutMs: 10_000 };
}

/** POST /feed/send {text, chat_id, thread_id, topic, reply_to, id}: the owner writes; nothing else is forwarded. */
export function feedSend(b: unknown): Upstream | null {
  const o = (b ?? {}) as Record<string, unknown>;
  if (typeof o.text !== "string" || !o.text.trim() || o.text.length > 8000) return null;
  const out: Record<string, unknown> = { text: o.text };
  if (o.chat_id != null && /^-?\d{1,20}$/.test(String(o.chat_id))) out.chat_id = String(o.chat_id);
  if (typeof o.topic === "string" && /^(summary|questions|approvals|running|waiting|done|topic-\d{1,12})$/.test(o.topic)) out.topic = o.topic;
  if (o.thread_id != null && Number.isInteger(Number(o.thread_id))) out.thread_id = Number(o.thread_id);
  if (typeof o.reply_to === "string" && ID.test(o.reply_to)) out.reply_to = o.reply_to;
  if (typeof o.id === "string" && ID.test(o.id)) out.id = o.id;
  return { method: "POST", path: "/feed/send", body: out, timeoutMs: 10_000 };
}

/** The upstream request init: the feed token as the relay's bearer, never anything the caller sent. */
export function upstreamInit(cfg: FeedCfg, u: Upstream): { url: string; init: RequestInit } {
  const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
  if (u.body !== undefined) headers["content-type"] = "application/json";
  return { url: `${cfg.base}${u.path}`, init: { method: u.method, headers, body: u.body === undefined ? undefined : JSON.stringify(u.body), signal: AbortSignal.timeout(u.timeoutMs) } };
}
