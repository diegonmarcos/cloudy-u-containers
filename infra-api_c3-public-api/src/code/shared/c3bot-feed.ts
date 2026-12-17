// #2092 P2: the C3 Bot feed for Cloud SI, served by c3-public-api. The phone holds the FLEET BEARER (Cloud Account delivers it) and
// nothing of the relay: it calls this route mesh first (c3-public-api.mesh.diegonmarcos.com:8087/c3bot/feed, no edge) and, off the
// mesh, https://c3-pvt.diegonmarcos.com/c3-public-api/c3bot/feed (#2103; https://api.diegonmarcos.com/pub/c3bot/feed still answers) behind the edge gate (introspect-proxy validates the bearer and stamps
// X-Auth-User; the mesh check reads the socket address, never the forwarded-for header). This service then talks to the c3bot-relay on the mesh with its own feed token (C3BOT_FEED_TOKEN, .secrets only,
// feed routes only: it can never /send, /ws or /poll). The relay's bearer never reaches the phone and the fleet bearer never
// reaches the relay.
//
// Zero local imports on purpose: test-c3bot-feed.ts loads this module directly under `node` (native TS stripping).

export interface FeedCfg { base: string; token: string }

/**
 * #2103 P1a the relay's default address: the OWNED mesh record c3bot-relay (infra-net_hickory-dns, 10.0.0.6) with its port, so no hub
 * hop and no redirect. The former default `http://c3bot-relay-http-3119.mesh.diegonmarcos.com` (no port, no owned record) resolved to
 * the hub, which answers port 80 only with a 308 to https; fetch followed it cross-origin and dropped the Authorization header, so the
 * relay answered every feed read 401 (RC1). build.json#c3bot_feed.relay_url declares the same value (compose.nix passes it).
 */
export const RELAY_DEFAULT = "http://c3bot-relay.mesh.diegonmarcos.com:3119";

/** #2103 null when [base] can carry the feed token: an absolute http(s) URL, and an http one names its port (a port-less http name is a hub vhost that only redirects). */
export function relayBaseProblem(base: string): string | null {
  let u: URL;
  try { u = new URL(base); } catch { return "not a URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "not http(s)";
  if (u.protocol === "http:" && !u.port) return "an http relay address without its port reaches the hub, which only redirects";
  if (u.username || u.password || u.search || u.hash) return "credentials, a query or a fragment in the relay address";
  return null;
}

export function feedCfg(env: Record<string, string | undefined>): FeedCfg | null {
  const token = (env.C3BOT_FEED_TOKEN ?? "").trim();
  const base = (env.C3BOT_RELAY_URL ?? RELAY_DEFAULT).trim().replace(/\/+$/, "");
  return token && base && relayBaseProblem(base) === null ? { base, token } : null;
}

const MESH = /^(10\.0\.0\.|10\.1\.0\.|172\.(1[6-9]|2\d|3[01])\.|127\.0\.0\.1$|::1$)/;
const hdr = (h: Record<string, string | string[] | undefined>, k: string): string => {
  const v = h[k]; const s = Array.isArray(v) ? v[0] : v; return s ? s.trim() : "";
};

/**
 * Who may read: a request the edge gate stamped (X-Auth-User from the bearer path, Remote-User from the cookie path), or a request
 * from the mesh that carries a bearer (the mesh is the trust boundary: rules/addressing.md mesh first; #2200 no bearer is required on a direct
 * mesh request, a bearer is still accepted so the same app code path works on both routes). null = refuse.
 */
export function feedWho(headers: Record<string, string | string[] | undefined>, ip: string): string | null {
  const u = hdr(headers, "x-auth-user") || hdr(headers, "remote-user");
  if (u) return u;
  if (MESH.test(ip) && /^Bearer\s+\S+/.test(hdr(headers, "authorization"))) return "mesh";
  // #2200 the private mesh is token-free ("all private, no need token"): a DIRECT mesh client (peer on the mesh, no proxy hop header, so
  // not a request the edge or the hub forwarded) reads with no bearer. Only the public route needs the bearer / edge login.
  if (MESH.test(ip) && !hdr(headers, "x-forwarded-for") && !hdr(headers, "forwarded") && !hdr(headers, "x-real-ip")) return "mesh";
  return null;
}

export const WAIT_MAX_S = 20;

export interface Upstream { method: "GET" | "POST"; path: string; body?: unknown; bytes?: Uint8Array; timeoutMs: number; raw?: boolean }

/** The largest attachment the relay stores (feed.js MAX_FILE); the route lifts the global body limit to this for the upload only. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

const ID = /^[A-Za-z0-9_.:-]{1,80}$/;

const nonNeg = (v: unknown, d: number, max: number) => { const x = Math.floor(Number(v)); return Number.isFinite(x) && x >= 0 ? Math.min(x, max) : d; };

/** GET /feed: only after, wait (capped), limit pass; everything else is dropped. #2103 P3: `before` (older history) switches
 *  to the relay's backwards page: only before and limit pass, no wait. */
export function feedRead(q: Record<string, unknown>): Upstream {
  const n = nonNeg;
  if (q.before !== undefined && q.before !== "") {
    const p = new URLSearchParams({ before: String(n(q.before, 0, Number.MAX_SAFE_INTEGER)), limit: String(Math.max(1, n(q.limit, 100, 500))) });
    return { method: "GET", path: `/feed?${p}`, timeoutMs: 10_000 };
  }
  const wait = n(q.wait, 0, WAIT_MAX_S);
  const p = new URLSearchParams({ after: String(n(q.after, 0, Number.MAX_SAFE_INTEGER)), wait: String(wait), limit: String(Math.max(1, n(q.limit, 100, 500))) });
  return { method: "GET", path: `/feed?${p}`, timeoutMs: (wait + 10) * 1000 };
}

/** #2103 P8 GET /feed/search: q (1..200 chars, trimmed non-empty) and limit only. */
export function feedSearch(q: Record<string, unknown>): Upstream | null {
  if (typeof q.q !== "string" || !q.q.trim() || q.q.length > 200) return null;
  const p = new URLSearchParams({ q: q.q, limit: String(Math.max(1, nonNeg(q.limit, 50, 200))) });
  return { method: "GET", path: `/feed/search?${p}`, timeoutMs: 10_000 };
}

/** #2103 P4 GET /feed/read: every read mark. */
export function feedReadMarks(): Upstream {
  return { method: "GET", path: "/feed/read", timeoutMs: 10_000 };
}

/** #2103 P4 POST /feed/read {chat_id, thread_id, seq}: a numeric chat id, a numeric thread, an integer seq; nothing else. */
export function feedMarkRead(b: unknown): Upstream | null {
  const o = (b ?? {}) as Record<string, unknown>;
  if (!Number.isInteger(o.seq) || (o.seq as number) < 0) return null;
  const out: Record<string, unknown> = { seq: o.seq };
  if (o.chat_id != null && o.chat_id !== "") { if (!/^-?\d{1,20}$/.test(String(o.chat_id))) return null; out.chat_id = String(o.chat_id); }
  if (o.thread_id != null && o.thread_id !== "") { if (!/^\d{1,12}$/.test(String(o.thread_id))) return null; out.thread_id = Number(o.thread_id); }
  return { method: "POST", path: "/feed/read", body: out, timeoutMs: 10_000 };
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

/** POST /feed/react {id, emoji, on}: an emoji NAME only. #2103 P6: reactions are multi-reactor on the relay, and this route always
 *  reacts as the owner (the feed token is "me"): a `by` from the caller is never forwarded. */
export function feedReact(b: unknown): Upstream | null {
  const o = (b ?? {}) as { id?: unknown; emoji?: unknown; on?: unknown };
  if (typeof o.id !== "string" || !ID.test(o.id) || typeof o.emoji !== "string" || !/^[a-z0-9_+-]{1,32}$/.test(o.emoji)) return null;
  return { method: "POST", path: "/feed/react", body: { id: o.id, emoji: o.emoji, on: o.on !== false }, timeoutMs: 10_000 };
}

/** #2103 P6 POST /feed/edit {id, text}: the owner edits its OWN item (the relay checks the author and keeps the earlier text in
 *  versions). An empty text is forwarded only so a file item can drop its caption; the relay refuses an empty text item. */
export function feedEdit(b: unknown): Upstream | null {
  const o = (b ?? {}) as { id?: unknown; text?: unknown };
  if (typeof o.id !== "string" || !ID.test(o.id) || typeof o.text !== "string" || o.text.length > 8000) return null;
  return { method: "POST", path: "/feed/edit", body: { id: o.id, text: o.text }, timeoutMs: 10_000 };
}

/** #2103 P6 POST /feed/delete {id}: the owner deletes its OWN item; the relay keeps a tombstone (nothing is hard-deleted). */
export function feedDelete(b: unknown): Upstream | null {
  const o = (b ?? {}) as { id?: unknown };
  if (typeof o.id !== "string" || !ID.test(o.id)) return null;
  return { method: "POST", path: "/feed/delete", body: { id: o.id }, timeoutMs: 10_000 };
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

/**
 * POST /feed/send/file?id&filename&mime&topic&chat_id&thread_id&reply_to&caption (raw bytes): the owner sends an attachment.
 * Only those query keys are forwarded (each checked); the bytes go through untouched. null = refuse (empty, over the cap, no bytes).
 */
export function feedSendFile(q: Record<string, unknown>, bytes: unknown): Upstream | null {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_FILE_BYTES) return null;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const p = new URLSearchParams();
  const id = str(q.id); if (ID.test(id)) p.set("id", id);
  const name = str(q.filename).replace(/[^\w.\- ]+/g, "_").slice(0, 120); p.set("filename", name || "file");
  const mime = str(q.mime); if (/^[\w.+-]{1,60}\/[\w.+-]{1,100}$/.test(mime)) p.set("mime", mime);
  const topic = str(q.topic); if (/^(summary|questions|approvals|running|waiting|done|topic-\d{1,12})$/.test(topic)) p.set("topic", topic);
  const chat = str(q.chat_id); if (/^-?\d{1,20}$/.test(chat)) p.set("chat_id", chat);
  const th = str(q.thread_id); if (/^\d{1,12}$/.test(th)) p.set("thread_id", th);
  const rt = str(q.reply_to); if (ID.test(rt)) p.set("reply_to", rt);
  const cap = str(q.caption); if (cap && cap.length <= 11000 && /^[A-Za-z0-9+/=]+$/.test(cap)) p.set("caption", cap);
  return { method: "POST", path: `/feed/send/file?${p}`, bytes, timeoutMs: 30_000 };
}

/** The upstream request init: the feed token as the relay's bearer, never anything the caller sent. */
export function upstreamInit(cfg: FeedCfg, u: Upstream): { url: string; init: RequestInit } {
  const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
  if (u.bytes !== undefined) headers["content-type"] = "application/octet-stream";
  else if (u.body !== undefined) headers["content-type"] = "application/json";
  const body = u.bytes !== undefined ? u.bytes : u.body === undefined ? undefined : JSON.stringify(u.body);
  // #2103 redirect: "error": the token is never re-sent to wherever a redirect points, and a redirecting upstream fails loudly (502 relay_unreachable) instead of reading as the relay's 401
  return { url: `${cfg.base}${u.path}`, init: { method: u.method, headers, body: body as BodyInit | undefined, redirect: "error", signal: AbortSignal.timeout(u.timeoutMs) } };
}
