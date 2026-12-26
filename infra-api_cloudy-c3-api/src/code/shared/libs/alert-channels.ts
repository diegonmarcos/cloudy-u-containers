// #2119 the pure core of the per-app / per-site alert channels (tested by src/test-alert-channels.ts, no network):
//   topicFor()     the unguessable ntfy topic of a channel: <prefix>-<slug>-<20 hex of HMAC-SHA256(key, channel id)>
//   alertKey()     the server-held key: ALERT_TOPIC_KEY, else HMAC of the API's own OIDC client secret (one-way)
//   redact()       what a post may carry: no secrets, no personal data
//   PostGate       per-channel de-duplication and rate limit (same convention as dagu lib/alert-state.sh, #2117:
//                  a repeat is counted and the count rides on the next post)
//   nextProbe()    the probe state machine: a post happens ONLY on a change of state (down / recovered)
//   buildReport()  the one consolidated report for the Health channel
import { createHmac } from "node:crypto";
import type { Channel } from "./alert-catalogue.js";

/** Same as alert-catalogue.ts slug() (kept import-free so node runs this file as it is; the tester proves they agree). */
export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/g, "") || "x";
}

export function alertKey(env: Record<string, string | undefined>): Buffer | null {
  if (env.ALERT_TOPIC_KEY && env.ALERT_TOPIC_KEY.length >= 16) return Buffer.from(env.ALERT_TOPIC_KEY, "utf8");
  const base = env.AUTHELIA_OIDC_CLIENT_SECRET;
  if (!base || base.length < 16) return null;
  return createHmac("sha256", base).update("c3-alert-topics/v1").digest();
}

/** The channel's ntfy topic: the registry topic for infra, else the keyed one; null when keyed and no key is held. */
export function topicFor(c: Pick<Channel, "kind" | "name" | "topic" | "topic_key">, key: Buffer | null, prefixes: Record<string, string>): string | null {
  if (c.topic) return c.topic;
  if (!key || !c.topic_key) return null;
  const prefix = prefixes[c.kind] ?? "al-x";
  const mac = createHmac("sha256", key).update(c.topic_key).digest("hex").slice(0, 20);
  return `${prefix}-${slug(c.name)}-${mac}`;
}

// ── redaction ────────────────────────────────────────────────────────────────────────────────────────────────────
const RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<private-key>"],
  [/\b(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, "$1: <redacted>"],
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<jwt>"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|tk_[A-Za-z0-9]{16,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, "<secret>"],
  [/\b([A-Za-z0-9_]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|apikey|auth|session|sid|cred(?:ential)?s?|private[_-]?key)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, "$1$2<redacted>"],
  [/([?&](?:access_token|token|key|sig|signature|password|code|auth|session)=)[^&\s"']+/gi, "$1<redacted>"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>"],
  [/(?<![\w.])\+?\d[\d\s().-]{8,}\d(?![\w.])/g, (m: string) => (m.replace(/\D/g, "").length >= 9 ? "<phone>" : m)] as unknown as [RegExp, string],
  [/\b(?!10\.)(?!127\.)(?!192\.168\.)(?!172\.(?:1[6-9]|2\d|3[01])\.)(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>"],
  [/\b[0-9a-f]{2}(?::[0-9a-f]{2}){5}\b/gi, "<mac>"],
  [/\b[A-Fa-f0-9]{40,}\b/g, "<hex>"],
  [/\b[A-Za-z0-9+/]{48,}={0,2}/g, "<blob>"],
  [/(\/(?:home|Users)\/)[^/\s]+/g, "$1<user>"],
  [/(content:\/\/[^\s/]+\/)[^\s]+/g, "$1<uri>"],
];

/** Secrets and personal data out, then capped; idempotent (redact(redact(x)) === redact(x)). */
export function redact(text: string | undefined | null, max = 2000): string {
  let s = String(text ?? "");
  for (const [re, to] of RULES) s = s.replace(re, to as any);
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  return s.length > max ? s.slice(0, max - 15) + "\n...(truncated)" : s;
}

/** A header value (Title, Tags): redacted, one line, ntfy-safe length. */
export function headerSafe(text: string | undefined | null, max = 120): string {
  return redact(text, 4000).replace(/[\r\n\t]+/g, " ").replace(/[^\x20-\x7e]/g, "?").slice(0, max).trim();
}

// ── de-duplication and rate limit ───────────────────────────────────────────────────────────────────────────────
export interface GateDecision { post: boolean; repeats: number; why: "new" | "dedup" | "rate" }
/** The gate's identity of a post: channel + kind/title with digits folded (counters do not defeat the de-duplication). */
export function gateKey(channel: string, fingerprint: string): string {
  return `${channel}\u0000${fingerprint.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim()}`;
}
export class PostGate {
  private last = new Map<string, { at: number; repeats: number }>();
  private window = new Map<string, number[]>();
  private dedupWindowS: number;
  private ratePerHour: number;
  constructor(dedupWindowS = 3600, ratePerHour = 20) { this.dedupWindowS = dedupWindowS; this.ratePerHour = ratePerHour; }
  /** A post the gate let through but ntfy did not take: forget it, so the retry is not held back as a repeat (#2117: a failed publish retries). */
  forget(channel: string, fingerprint: string, nowMs: number): void {
    const fp = gateKey(channel, fingerprint);
    const e = this.last.get(fp);
    if (e && e.at === nowMs) this.last.delete(fp);
    const t = this.window.get(channel) ?? [];
    const i = t.lastIndexOf(nowMs);
    if (i >= 0) t.splice(i, 1);
  }
  /** One decision per candidate post; `fingerprint` = kind + normalised title (numbers folded so counters do not defeat it). */
  decide(channel: string, fingerprint: string, nowMs: number): GateDecision {
    const fp = gateKey(channel, fingerprint);
    const prev = this.last.get(fp);
    if (prev && nowMs - prev.at < this.dedupWindowS * 1000) { prev.repeats++; return { post: false, repeats: prev.repeats, why: "dedup" }; }
    const times = (this.window.get(channel) ?? []).filter((t) => nowMs - t < 3_600_000);
    if (times.length >= this.ratePerHour) { this.window.set(channel, times); if (prev) prev.repeats++; else this.last.set(fp, { at: 0, repeats: 1 }); return { post: false, repeats: prev?.repeats ?? 1, why: "rate" }; }
    times.push(nowMs);
    this.window.set(channel, times);
    const repeats = prev?.repeats ?? 0;
    this.last.set(fp, { at: nowMs, repeats: 0 });
    return { post: true, repeats, why: "new" };
  }
}

// ── probe state machine ─────────────────────────────────────────────────────────────────────────────────────────
export type ProbeState = "up" | "down" | "unknown";
export interface TargetState { state: ProbeState; since: number; fails: number; oks: number; reason: string | null; last_check: number }
/** ok: true = good, false = failing, null = could not be judged (unknown: never a post). */
export function nextProbe(prev: TargetState | undefined, ok: boolean | null, reason: string | null, nowMs: number, cfg: { down_after?: number; up_after?: number } = {}, held = false):
  { next: TargetState; post: "down" | "recovered" | null } {
  const downAfter = Math.max(1, cfg.down_after ?? 2), upAfter = Math.max(1, cfg.up_after ?? 1);
  const p: TargetState = prev ?? { state: "unknown", since: nowMs, fails: 0, oks: 0, reason: null, last_check: 0 };
  // #2178: a channel held on purpose (build.ship_hold) is never probed. A down carried over from before the hold must not outlive it:
  // the hold resets the target to unknown (no post), because a held service is neither up nor down.
  if (held) return { next: { state: "unknown", since: p.state === "unknown" ? p.since : nowMs, fails: 0, oks: 0, reason, last_check: nowMs }, post: null };
  if (ok === null) {
    // Unknown never posts and never resets a down: a target that is down stays down until it is seen good.
    return { next: { ...p, reason: p.state === "down" ? p.reason : reason, last_check: nowMs, state: p.state === "down" ? "down" : "unknown", since: p.state === "down" || p.state === "unknown" ? p.since : nowMs }, post: null };
  }
  if (ok) {
    const oks = p.oks + 1;
    if (p.state === "down") {
      if (oks >= upAfter) return { next: { state: "up", since: nowMs, fails: 0, oks, reason: null, last_check: nowMs }, post: "recovered" };
      return { next: { ...p, oks, last_check: nowMs }, post: null };
    }
    return { next: { state: "up", since: p.state === "up" ? p.since : nowMs, fails: 0, oks, reason: null, last_check: nowMs }, post: null };
  }
  const fails = p.fails + 1;
  if (p.state !== "down" && fails >= downAfter) return { next: { state: "down", since: nowMs, fails, oks: 0, reason, last_check: nowMs }, post: "down" };
  return { next: { ...p, fails, oks: p.state === "down" ? 0 : p.oks, reason: p.state === "down" ? reason ?? p.reason : p.reason, last_check: nowMs }, post: null };
}

// ── #2343 ship windows and release swaps ────────────────────────────────────────────────────────────────────────
/** The hard cap of any ship grace, whatever is declared. */
export const SHIP_WINDOW_CAP_MIN = 10;
export interface ShipEvent { service: string; step: string; ts: string }
/** The ship pipeline writes ship-window-start / ship-window-end into the deploy history. A service is inside its window from the newest
 *  start until its end, for at most min(maxMin, 10) minutes: overdue, ended or never declared means no grace. Returns the minutes left. */
export function shipWindowLeft(events: ShipEvent[], service: string, nowMs: number, maxMin = SHIP_WINDOW_CAP_MIN): number {
  const mine = (step: string) => Math.max(...events.filter((e) => e.service === service && e.step === step).map((e) => Date.parse(e.ts)).filter((t) => !Number.isNaN(t)), -Infinity);
  const start = mine("ship-window-start");
  if (start === -Infinity || mine("ship-window-end") >= start) return 0;
  const left = start + Math.min(maxMin, SHIP_WINDOW_CAP_MIN) * 60_000 - nowMs;
  return left > 0 ? Math.ceil(left / 60_000) : 0;
}
/** The declared ship (its service directory) a channel belongs to, among those the events name: by the build.json the channel was generated from, or by name. */
export function shipServiceOf(c: { name: string; source?: string }, events: ShipEvent[]): string | null {
  return events.find((e) => e.service === c.name || (c.source ?? "").includes(` ${e.service}/build.json`))?.service ?? null;
}
/** A release asset that is absent while the publisher's <name>.swap-N / .old-N twin is at most maxMin old is mid-swap (unknown), else missing. */
export function releaseVerdict(assets: Map<string, string>, name: string, nowMs: number, maxMin = SHIP_WINDOW_CAP_MIN): { ok: boolean | null; at?: string; swapping?: string } {
  const at = assets.get(name);
  if (at) return { ok: true, at };
  for (const [n, updated] of assets) {
    if (!(n.startsWith(`${name}.swap-`) || n.startsWith(`${name}.old-`)) || !/-\d+$/.test(n)) continue;
    // the .old twin keeps the previous publish's time: the .swap upload of the same run is the fresh one
    if (nowMs - Date.parse(updated) <= Math.min(maxMin, SHIP_WINDOW_CAP_MIN) * 60_000) return { ok: null, swapping: n };
  }
  return { ok: false };
}
/** How long a release listing is reused: 15 min while it holds the asset asked for, 60 s when it does not, so a gap seen once is read
 *  again instead of being counted twice from one cached answer (the Wallet DOWN of 2026-12-24 lasted exactly that cache). */
export function releaseCacheTtlMs(holdsAsset: boolean): number { return holdsAsset ? 15 * 60_000 : 60_000; }

/** curl's exit codes that mean "the name does not resolve" (6) vs. every other failure. */
export function parseCurlLine(line: string): { url: string; r: { status: number; ms: number } | { error: string; code: string } } | null {
  const m = line.trim().match(/^(\S+) (\d{3}) ([\d.]+) (\d+)$/);
  if (!m) return null;
  const status = Number(m[2]), ms = Math.round(Number(m[3]) * 1000), exit = Number(m[4]);
  if (status > 0) return { url: m[1], r: { status, ms } };
  return { url: m[1], r: { error: exit === 6 ? "name does not resolve" : exit === 28 ? "timeout" : exit === 7 ? "connection refused" : `curl exit ${exit}`, code: exit === 6 ? "ENOTFOUND" : `CURL${exit}` } };
}

// ── consolidated report ─────────────────────────────────────────────────────────────────────────────────────────
export interface ProbeOutcome { id: string; section: string; kind: string; label: string; state: ProbeState; reason: string | null; latency_ms: number | null; http: number | null; tls_days: number | null; release_at: string | null; crashes: number | null }
/** Errors only: the consolidated report posts to the health topic when something is down. An all-up report is posted only while a
 *  down report is open ([downOpen]): to the info topic, tagged from-<health topic>, so Cloud Chat resolves it. Else null (dropped). */
export function reportTarget(rep: { priority: number; tags: string }, healthTopic: string, infoTopic: string, downOpen = false): { topic: string; tags: string } | null {
  if (rep.priority >= 3) return { topic: healthTopic, tags: rep.tags };
  return downOpen ? { topic: infoTopic, tags: `${rep.tags},from-${healthTopic}` } : null;
}

export function buildReport(rows: ProbeOutcome[], nowIso: string, tlsWarnDays = 14): { title: string; body: string; priority: number; tags: string } {
  const by = (s: ProbeState) => rows.filter((r) => r.state === s);
  const down = by("down"), unknown = by("unknown"), up = by("up");
  const sec = (name: string) => {
    const r = rows.filter((x) => x.section === name);
    return `${name}: ${r.filter((x) => x.state === "up").length} up, ${r.filter((x) => x.state === "down").length} down, ${r.filter((x) => x.state === "unknown").length} unknown`;
  };
  const lines = [`Probe report ${nowIso}`, sec("apps"), sec("websites"), ""];
  if (down.length) lines.push(`DOWN (${down.length}):`, ...down.map((r) => `- ${r.label} [${r.kind}]: ${r.reason ?? "failing"}`), "");
  const tls = rows.filter((r) => r.tls_days !== null && r.tls_days <= tlsWarnDays).sort((a, b) => (a.tls_days ?? 0) - (b.tls_days ?? 0));
  if (tls.length) lines.push(`TLS expiring within ${tlsWarnDays} d:`, ...tls.map((r) => `- ${r.label}: ${r.tls_days} d`), "");
  const slow = rows.filter((r) => r.latency_ms !== null).sort((a, b) => (b.latency_ms ?? 0) - (a.latency_ms ?? 0)).slice(0, 5);
  if (slow.length) lines.push("Slowest:", ...slow.map((r) => `- ${r.label}: ${r.latency_ms} ms`), "");
  const crashy = rows.filter((r) => (r.crashes ?? 0) > 0).sort((a, b) => (b.crashes ?? 0) - (a.crashes ?? 0));
  if (crashy.length) lines.push("Crash reports (window):", ...crashy.map((r) => `- ${r.label}: ${r.crashes}`), "");
  if (unknown.length) lines.push(`Unknown (${unknown.length}): ${unknown.map((r) => r.label).join(", ")}`);
  return {
    title: down.length ? `Health: ${down.length} down, ${up.length} up` : `Health: all ${up.length} judged targets up`,
    body: redact(lines.join("\n"), 3900),
    priority: down.length ? 4 : 2,
    tags: down.length ? "warning" : "white_check_mark",
  };
}
