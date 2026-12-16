// #2150 c3-store: per-host state the VM pull agents (c3-stored) report, the command queue they poll, the change feed and the audit
// trail. Pure and in-memory (the daemons re-report every poll, so a restart heals within one interval); no fastify import so `node`
// can test it. The agents POST over the mesh only (isMeshWrite); every read goes through the normal auth plugin.
import { isMeshIp } from "./auth-decision.ts";
import { validate, str, bool, int, obj, type Schema } from "./stores-schema.ts";

export const STATES = ["current", "behind", "downloading", "ready", "unknown", "error"] as const;
export type ItemState = (typeof STATES)[number];

const num = (min = 0, max = 1e15): Schema => ({ type: "number", minimum: min, maximum: max });
const nstr = (max: number): Schema => ({ type: "string", maxLength: max, nullable: true });
const nnum: Schema = { type: "number", nullable: true };
const opt = (s: Schema): Schema => ({ ...s, nullable: true });
const Stage = obj({ state: str({ maxLength: 40 }), at: nnum, detail: nstr(500), etag_hit: bool() }, ["state"]);
const Download = obj({ state: str({ maxLength: 40 }), percent: num(0, 100), bytes_done: num(), bytes_total: num(), size_bytes: nnum, at: nnum, detail: nstr(500) }, ["state", "percent", "bytes_done", "bytes_total"]);
const ItemSchema: Schema = obj({
  id: str({ pattern: "^[A-Za-z0-9._-]{1,120}$" }), name: str({ maxLength: 200 }), kind: str({ enum: ["container", "home-manager", "release"] }),
  image: nstr(300), state: str({ enum: STATES }), running: nstr(300), latest: nstr(300), fetch: Stage, download: Download,
  install_ready: bool(), install_note: str({ maxLength: 400 }), verify_ok: opt(bool()), extra: { nullable: true },
}, ["id", "name", "kind", "image", "state", "running", "latest", "fetch", "download", "install_ready", "install_note", "verify_ok"]);
const EventSchema = obj({ ts: num(), item: str(), from: opt(str({ enum: STATES })), to: str({ enum: STATES }), detail: str({ maxLength: 400 }) }, ["ts", "item", "to", "detail"]);
export const ReportSchema: Schema = obj({
  schema: int(1, 1), host: str({ pattern: "^[a-z0-9-]{1,40}$" }), arch: str({ maxLength: 20 }), daemon_version: str({ maxLength: 40 }),
  generated_at: num(), poll_interval_s: num(1), cycle: num(), items: { type: "array", items: ItemSchema, maxItems: 400 },
  health: obj({ rss_kb: nnum, uptime_s: num(), cycle_ms: num(), requests: num(), etag_hits: num(), log_tail: { type: "array", items: str({ maxLength: 400 }), maxItems: 100 } }, ["uptime_s", "cycle_ms", "requests", "etag_hits", "log_tail"]),
  events: { type: "array", items: EventSchema, maxItems: 400 },
  generations: { type: "array", items: obj({ n: num(), target: str({ maxLength: 300 }), mtime: num() }, ["n", "target", "mtime"]), maxItems: 60 },
  config: { type: "object", additionalProperties: true },
}, ["schema", "host", "arch", "daemon_version", "generated_at", "poll_interval_s", "cycle", "items", "health"]);

export interface Item {
  id: string; name: string; kind: "container" | "home-manager" | "release"; image: string | null; state: ItemState; running: string | null; latest: string | null;
  fetch: { state: string; at?: number | null; detail?: string | null; etag_hit?: boolean };
  download: { state: string; percent: number; bytes_done: number; bytes_total: number; size_bytes?: number | null; at?: number | null; detail?: string | null };
  install_ready: boolean; install_note: string; verify_ok: boolean | null; extra?: unknown;
}
export interface Report {
  schema: 1; host: string; arch: string; daemon_version: string; generated_at: number; poll_interval_s: number; cycle: number; items: Item[];
  health: { rss_kb?: number | null; uptime_s: number; cycle_ms: number; requests: number; etag_hits: number; log_tail: string[] };
  events?: unknown[]; generations?: { n: number; target: string; mtime: number }[]; config?: Record<string, unknown>;
}
export function parseReport(body: unknown): { ok: true; report: Report } | { ok: false; errors: string[] } {
  const r = validate(ReportSchema, body, "report");
  return r.ok ? { ok: true, report: r.value as Report } : { ok: false, errors: r.errors.slice(0, 6) };
}

export type Caller = { kind: "mesh" | "bearer" | "none"; who: string };

/** Who is calling: a bearer verified by the edge (x-auth-user / remote-user), the mesh, or nobody. A proxied request is never "mesh". */
export function callerOf(ip: string, headers: Record<string, unknown>): Caller {
  const user = headers["x-auth-user"] || headers["remote-user"];
  if (user) return { kind: "bearer", who: `bearer:${String(user).slice(0, 80)}` };
  if (isMeshIp(ip) && !headers["x-forwarded-for"] && !headers["x-forwarded-host"]) return { kind: "mesh", who: `mesh:${ip.replace(/^::ffff:/, "")}` };
  return { kind: "none", who: "anonymous" };
}

/** The daemon report endpoint is mesh-only: the public route never carries it (no bearer path, no proxied hop). */
export function isMeshWrite(ip: string, headers: Record<string, unknown>): boolean {
  return callerOf(ip, headers).kind === "mesh";
}

export type Command = { id: string; kind: "fetch.now" | "download.prefetch"; items: string[]; requested_by: string; at: number; status: "queued" | "delivered" | "done" | "failed"; detail?: string };
export type Audit = { ts: number; who: string; tool: string; host: string | null; dry_run: boolean; outcome: string; args: unknown };
export type FeedEvent = { seq: number; ts: number; host: string; item: string; from: ItemState | null; to: ItemState; detail: string };

const SECRETISH = /(token|secret|password|bearer|authorization|key)/i;
export function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRETISH.test(k) ? "[redacted]" : redact(x)]));
  return typeof v === "string" && v.length > 300 ? v.slice(0, 300) + "..." : v;
}

export class Stores {
  reports = new Map<string, { report: Report; received_at: number }>();
  /** per host, per item: last distinct running digests, newest first */
  history = new Map<string, { running: string; at: number }[]>();
  commands = new Map<string, Command[]>();
  feed: FeedEvent[] = [];
  audit: Audit[] = [];
  seq = 0;
  cmdSeq = 0;
  idem = new Map<string, { at: number; result: unknown }>();
  rate = new Map<string, number[]>();
  now: () => number;

  constructor(now: () => number = () => Math.floor(Date.now() / 1000)) { this.now = now; }

  ingest(report: Report): { events: number } {
    const t = this.now();
    const before = this.reports.get(report.host)?.report;
    this.reports.set(report.host, { report, received_at: t });
    let n = 0;
    for (const it of report.items) {
      const prev = before?.items.find((x) => x.id === it.id);
      if (it.running) {
        const k = `${report.host}/${it.id}`;
        const h = this.history.get(k) ?? [];
        if (h[0]?.running !== it.running) { h.unshift({ running: it.running, at: t }); this.history.set(k, h.slice(0, 20)); }
      }
      if (!prev || prev.state !== it.state || prev.latest !== it.latest) {
        this.feed.push({ seq: ++this.seq, ts: t, host: report.host, item: it.id, from: prev?.state ?? null, to: it.state, detail: `${short(it.running)} -> ${short(it.latest)}` });
        n++;
      }
    }
    if (this.feed.length > 2000) this.feed = this.feed.slice(-2000);
    return { events: n };
  }

  eventsSince(cursor: number, limit = 200, host?: string): { cursor: number; events: FeedEvent[] } {
    const ev = this.feed.filter((e) => e.seq > cursor && (!host || e.host === host)).slice(0, Math.min(500, Math.max(1, limit)));
    return { cursor: ev.length ? ev[ev.length - 1].seq : Math.max(cursor, this.seq), events: ev };
  }

  enqueue(host: string, kind: Command["kind"], items: string[], who: string): Command {
    const c: Command = { id: `c${this.now().toString(36)}${(++this.cmdSeq).toString(36)}`, kind, items, requested_by: who, at: this.now(), status: "queued" };
    const q = this.commands.get(host) ?? [];
    q.push(c);
    this.commands.set(host, q.slice(-50));
    return c;
  }

  /** The daemon's poll: queued commands become delivered (at most once). */
  takeCommands(host: string): Command[] {
    const out = (this.commands.get(host) ?? []).filter((c) => c.status === "queued");
    for (const c of out) c.status = "delivered";
    return out;
  }

  finishCommand(host: string, id: string, ok: boolean, detail: string): boolean {
    const c = (this.commands.get(host) ?? []).find((x) => x.id === id);
    if (!c) return false;
    c.status = ok ? "done" : "failed";
    c.detail = detail.slice(0, 300);
    return true;
  }

  record(a: Omit<Audit, "ts">): void {
    this.audit.push({ ts: this.now(), ...a, args: redact(a.args) });
    if (this.audit.length > 500) this.audit = this.audit.slice(-500);
  }

  /** Same key twice within 10 min returns the first result instead of acting again. */
  idempotent<T>(key: string | undefined, run: () => T): T {
    if (!key) return run();
    const t = this.now();
    for (const [k, v] of this.idem) if (t - v.at > 600) this.idem.delete(k);
    const hit = this.idem.get(key);
    if (hit) return hit.result as T;
    const r = run();
    this.idem.set(key, { at: t, result: r });
    return r;
  }

  /** Sliding window: `limit` calls per `windowS` per key. */
  allow(key: string, limit: number, windowS: number): boolean {
    const t = this.now();
    const l = (this.rate.get(key) ?? []).filter((x) => t - x < windowS);
    if (l.length >= limit) { this.rate.set(key, l); return false; }
    l.push(t);
    this.rate.set(key, l);
    return true;
  }

  staleness(host: string): { age_s: number | null; stale: boolean } {
    const r = this.reports.get(host);
    if (!r) return { age_s: null, stale: true };
    const age = this.now() - r.received_at;
    return { age_s: age, stale: age > r.report.poll_interval_s * 2 + 60 };
  }
}

export function short(d: string | null | undefined): string {
  if (!d) return "?";
  const h = d.replace(/^sha256:/, "");
  return h.slice(0, 12);
}
