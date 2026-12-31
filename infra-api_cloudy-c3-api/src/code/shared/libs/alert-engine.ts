// #2119 the alert channel engine (the I/O half; the decisions are alert-channels.ts, tested on fixtures):
//   - loads the GENERATED catalogue api/alert-channels.json and resolves each channel's ntfy topic with the server-held key;
//   - postToChannel(): every post goes through redact() and the PostGate (de-duplication + rate limit), then ntfy;
//   - runAlertProbes(): the catalogue probes on the poller tick (HTTP status, TLS, latency, app backends, the newest
//     published release, the crash-report rate), the state machine posts down / recovered to the TARGET's own channel on
//     a change of state only, and one consolidated report goes to the Health channel every report_every_min;
//   - channelRows() / channelMessages(): what Cloud C3 > Obsv > Alerts reads (GET /alerts/channels).
// State survives restarts in <PUBLIC_LOGS_DIR>/alert-channels/state.json (the API's own log volume).
import { readFileSync, writeFileSync, mkdirSync, existsSync, openSync, readSync, fstatSync, closeSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import type { Catalogue, Channel, Probe } from "./alert-catalogue.js";
import { alertKey, topicFor, redact, headerSafe, PostGate, nextProbe, buildReport, reportTarget, parseCurlLine, shipWindowLeft, shipServiceOf, releaseVerdict, releaseCacheTtlMs, type ShipEvent, type TargetState, type ProbeOutcome, type ProbeState } from "./alert-channels.js";
import { realProbes } from "../../api/mailLive.js";
import { LOGS_DIR } from "../../api/routes/publicLogs.js";
import { getConfig, resolveVmId } from "./config.js";
import { sshExecAsync } from "./async-ssh.js";
import { crashCountFromLines } from "./crash-rate.js";
import { getDeployHistory } from "./db.js";

let _cat: Catalogue | null = null;
export function catalogue(): Catalogue {
  if (!_cat) _cat = JSON.parse(readFileSync(new URL("../../api/alert-channels.json", import.meta.url), "utf8")) as Catalogue;
  return _cat;
}
const cfg = () => catalogue().config as { topic_prefix: Record<string, string>; health_report_topic: string; info_topic?: string; probe: Record<string, any>; post: Record<string, any> };
const KEY = alertKey(process.env);
export const keyHeld = (): boolean => KEY !== null;
/**
 * The ntfy origin: NTFY_ALERT_BASE when set, else the first that answers /v1/health of: the WireGuard address of ntfy's declared
 * VM (deploy.host -> config vms[].wg_ip, the origin Cloud C3 reads too) and the declared mesh name. Re-chosen every 10 minutes.
 */
let _base: { at: number; url: string; tried: string[] } | null = null;
export function ntfyCandidates(): string[] {
  const c = catalogue();
  const out: string[] = [];
  if (process.env.NTFY_ALERT_BASE) out.push(process.env.NTFY_ALERT_BASE);
  try { const ip = getConfig().vms?.[resolveVmId(c.ntfy_vm)]?.wg_ip; if (ip) out.push(`http://${ip}:${c.ntfy_port}`); } catch { /* no VM declared */ }
  out.push(c.ntfy_base);
  return [...new Set(out.map((u) => u.replace(/\/+$/, "")))];
}
async function chooseBase(nowMs = Date.now()): Promise<string> {
  if (_base && nowMs - _base.at < 600_000) return _base.url;
  const tried: string[] = [];
  for (const u of ntfyCandidates()) {
    try { const r = await fetch(`${u}/v1/health`, { signal: AbortSignal.timeout(5_000) }); tried.push(`${u} ${r.status}`); if (r.ok) { _base = { at: nowMs, url: u, tried }; return u; } }
    catch (e) { tried.push(`${u} ${e instanceof Error ? (e.cause as any)?.code ?? e.message : String(e)}`); }
  }
  _base = { at: nowMs, url: ntfyCandidates()[0], tried };
  return _base.url;
}
export const ntfyBaseInfo = () => _base;
export const ntfyBase = (): string => (_base?.url ?? ntfyCandidates()[0]);
export const channelTopic = (c: Channel): string | null => topicFor(c, KEY, cfg().topic_prefix ?? {});
export const channelById = (id: string): Channel | undefined => catalogue().channels.find((c) => c.id === id);
export function channelForApp(label: string): Channel | undefined { return channelById(`app:${label}`); }
export function channelForContainer(name: string): Channel | undefined {
  return catalogue().channels.find((c) => (c.kind === "website" || c.kind === "web-service") && (c.name === name || (c.containers ?? []).includes(name)));
}

// ── publish ──────────────────────────────────────────────────────────────────────────────────────────────────────
const gate = new PostGate(Number(cfg().post?.dedup_window_s ?? 3600), Number(cfg().post?.rate_per_hour ?? 20));
export interface PostIn { kind: string; title: string; message?: string; priority?: number; tags?: string }

async function publish(topic: string, title: string, body: string, priority: number, tags: string): Promise<boolean> {
  try {
    const r = await fetch(`${await chooseBase()}/${topic}`, {
      method: "POST", body,
      headers: { Title: headerSafe(title), Priority: String(Math.min(5, Math.max(1, priority))), Tags: headerSafe(tags, 200), ...(process.env.NTFY_TOKEN ? { Authorization: `Bearer ${process.env.NTFY_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(10_000),
    });
    return r.ok;
  } catch { return false; }
}

/** One post to a channel: redacted, de-duplicated and rate-limited; returns what happened (never throws). */
export async function postToChannel(c: Channel | undefined, p: PostIn, nowMs = Date.now()): Promise<{ posted: boolean; why: string }> {
  if (!c) return { posted: false, why: "no channel" };
  // errors only: a recovery (priority <= 2) goes to the control topic, which is no channel; an informational event is not posted
  const low = (p.priority ?? 3) <= 2;
  if (low && !/recovered|resolved/.test(p.kind)) return { posted: false, why: "informational: not posted" };
  const topic = (p.priority ?? 3) <= 2 ? (cfg().info_topic || "alert_resolve") : channelTopic(c);
  if (!topic) return { posted: false, why: "no topic key held by this API (ALERT_TOPIC_KEY)" };
  const d = gate.decide(c.id, `${p.kind} ${p.title}`, nowMs);
  if (!d.post) return { posted: false, why: d.why };
  const max = Number(cfg().post?.max_body_chars ?? 2000);
  const body = redact(p.message || p.title, max) + (d.repeats ? `\n\n(${d.repeats} similar post(s) held back since the last one)` : "");
  const ok = await publish(topic, `[${c.label}] ${p.title}`.slice(0, 200), body, p.priority ?? 3, low ? `${p.tags ?? p.kind},from-${c.topic ?? c.id}` : p.tags ?? p.kind);
  if (!ok) gate.forget(c.id, `${p.kind} ${p.title}`, nowMs);
  return { posted: ok, why: ok ? "posted" : "ntfy publish failed" };
}

/** The ingest hook (/apk|containers/:name/logs): crash, alert and error events go to the app's or service's channel. */
export function forwardEvent(route: "apk" | "containers", name: string, ev: { kind?: string; title?: string; message?: string; meta?: Record<string, unknown> }): void {
  const kind = String(ev.kind ?? "");
  if (!["crash", "alert", "error"].includes(kind)) return;
  const c = route === "apk" ? channelForApp(name) : channelForContainer(name);
  const sev = String(ev.meta?.severity ?? "").toLowerCase();
  const priority = kind === "crash" ? 4 : sev === "error" || sev === "critical" ? 4 : sev === "info" ? 2 : 3;
  const version = typeof ev.meta?.version === "string" ? ` (v${ev.meta.version})` : "";
  void postToChannel(c, { kind, title: `${kind}: ${ev.title ?? kind}${version}`, message: ev.message, priority, tags: kind === "crash" ? "boom" : "warning" });
}

// ── state ────────────────────────────────────────────────────────────────────────────────────────────────────────
const STATE_DIR = join(LOGS_DIR, "alert-channels");
// v2 (2026-12-14): the first deploy probed mesh URLs from inside the API container, where they do not answer, and marked 72
// healthy targets down; a fresh state starts every target unknown, so those false downs never post a "recovered".
const STATE_FILE = join(STATE_DIR, "state.v2.json");
interface Persisted { targets: Record<string, TargetState>; outcomes: Record<string, ProbeOutcome>; last_report: number; report_down?: boolean; last_run: number; pending?: Record<string, { state: string; post: PostIn }> }
let _state: Persisted | null = null;
function state(): Persisted {
  if (!_state) {
    try { _state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Persisted; } catch { _state = { targets: {}, outcomes: {}, last_report: 0, last_run: 0 }; }
  }
  return _state;
}
function saveState(): void {
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(state())); } catch (e) {
    process.stderr.write(`[c3-api] alert-channels state write failed: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

/** #2119 synthetic test: a forced failure of one target (expires on its own after 30 min). */
const forced = new Map<string, number>();
export function forceDown(id: string, on: boolean, nowMs = Date.now()): void { if (on) forced.set(id, nowMs + 30 * 60_000); else forced.delete(id); }

// ── probes ───────────────────────────────────────────────────────────────────────────────────────────────────────
interface ProbeResult { ok: boolean | null; reason: string | null; latency_ms?: number; http?: number; tls_days?: number; release_at?: string; crashes?: number }

export function httpProbe(url: string, timeoutMs: number): Promise<{ status: number; ms: number } | { error: string; code: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u: URL;
    try { u = new URL(url); } catch { return resolve({ error: "bad url", code: "EURL" }); }
    const mod = u.protocol === "https:" ? https : http;
    // Certificate validity is the tls probe's job; a mesh https health port with an internal cert still answers here.
    const req = mod.request(u, { method: "GET", timeout: timeoutMs, rejectUnauthorized: false, headers: { "User-Agent": "c3-alert-probe/1 (#2119)" } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ms: Date.now() - t0 });
    });
    req.on("timeout", () => { req.destroy(); resolve({ error: `timeout after ${timeoutMs} ms`, code: "ETIMEDOUT" }); });
    req.on("error", (e: NodeJS.ErrnoException) => resolve({ error: e.message || e.code || (e as any).errors?.map((x: any) => x.code).join(",") || e.name, code: e.code ?? "ERR" }));
    req.end();
  });
}

const releaseCache = new Map<string, { at: number; assets: Map<string, string> | null; err?: string }>();
async function releaseAssets(owner: string, repo: string, tag: string, nowMs: number, want: string): Promise<{ assets: Map<string, string> | null; err?: string }> {
  const k = `${owner}/${repo}@${tag}`;
  const hit = releaseCache.get(k);
  if (hit && nowMs - hit.at < releaseCacheTtlMs(hit.assets?.has(want) ?? true)) return hit;
  try {
    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "c3-alert-probe", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) { const v = { at: nowMs, assets: null, err: `GitHub release ${tag}: HTTP ${r.status}` }; releaseCache.set(k, v); return v; }
    const j = (await r.json()) as { assets?: Array<{ name: string; updated_at: string }> };
    const v = { at: nowMs, assets: new Map((j.assets ?? []).map((a) => [a.name, a.updated_at] as [string, string])) };
    releaseCache.set(k, v);
    return v;
  } catch (e) { return { assets: null, err: `GitHub release ${tag}: ${e instanceof Error ? e.message : String(e)}` }; }
}

/** Crash events of an app in the window, read from the ingest's own events.jsonl (the last 512 KB). */
function crashCount(app: string, windowH: number, nowMs: number): number {
  const f = join(LOGS_DIR, "app", "apk", app, "events.jsonl");
  if (!existsSync(f)) return 0;
  let fd = -1;
  try {
    fd = openSync(f, "r");
    const size = fstatSync(fd).size, len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return crashCountFromLines(buf.toString("utf8").split("\n"), windowH, nowMs);
  } catch { return 0; } finally { if (fd >= 0) closeSync(fd); }
}

export const isMeshUrl = (u: string): boolean => { try { return new URL(u).hostname.includes(".mesh."); } catch { return false; } };

/** Every mesh URL of this run in ONE ssh call on the declared probe VM (curl in parallel), as the existing health engine probes. */
export async function meshProbes(urls: string[], timeoutMs: number): Promise<Map<string, { status: number; ms: number } | { error: string; code: string }>> {
  const out = new Map<string, { status: number; ms: number } | { error: string; code: string }>();
  if (!urls.length) return out;
  const vm = String(cfg().probe?.via_vm ?? catalogue().ntfy_vm);
  const sec = Math.max(2, Math.round(timeoutMs / 1000));
  const list = urls.map((u) => u.replace(/'/g, "")).join("\n");
  const cmd = `printf '%s\\n' '${list}' | xargs -P 16 -I{} sh -c 'curl -sk -o /dev/null -m ${sec} -w "{} %{http_code} %{time_total} %{exitcode}\\n" "{}" || true'`;
  const res = await sshExecAsync(vm, cmd, (sec + 5) * Math.ceil(urls.length / 16) * 1000 + 30_000);
  for (const line of (res.stdout ?? "").split("\n")) { const p = parseCurlLine(line); if (p) out.set(p.url, p.r); }
  for (const u of urls) if (!out.has(u)) out.set(u, { error: `no answer from the probe VM ${vm} (${res.ok ? "curl printed nothing" : (res.stderr ?? "ssh failed").toString().trim().slice(0, 80)})`, code: "NOPROBE" });
  return out;
}

/** The URL a probe really dials: a mesh name with no owned DNS row answers the hub (wildcard), so its service is probed at its VM's wg0 address. */
export function effectiveUrl(p: Probe): string {
  if (p.kind !== "http" || !p.url) return "";
  if (p.owned === false && p.vm) {
    try {
      const ip = getConfig().vms?.[resolveVmId(p.vm)]?.wg_ip;
      if (ip) { const u = new URL(p.url); u.hostname = ip; return u.toString(); }
    } catch { /* VM not declared: dial the name */ }
  }
  return p.url;
}

/** A loopback-only service (via "loopback"): ONE curl of 127.0.0.1 on its own VM over ssh; the VM not answering is unknown, never down. */
async function loopbackProbe(vm: string | undefined, url: string, timeoutMs: number): Promise<{ status: number; ms: number } | { error: string; code: string }> {
  const host = vm ?? String(cfg().probe?.via_vm ?? catalogue().ntfy_vm);
  const sec = Math.max(2, Math.round(timeoutMs / 1000));
  const res = await sshExecAsync(host, `curl -sk -o /dev/null -m ${sec} -w "${url.replace(/["'$`\\]/g, "")} %{http_code} %{time_total} %{exitcode}\n" "${url.replace(/["'$`\\]/g, "")}" || true`, (sec + 5) * 1000 + 15_000);
  for (const line of (res.stdout ?? "").split("\n")) { const p = parseCurlLine(line); if (p) return p.r; }
  return { error: `no answer from ${host} (${res.ok ? "curl printed nothing" : (res.stderr ?? "ssh failed").toString().trim().slice(0, 80)})`, code: "NOPROBE" };
}

async function runProbe(p: Probe, nowMs: number, http1: Map<string, Promise<any>>): Promise<ProbeResult> {
  const P = cfg().probe ?? {};
  const timeout = Number(P.timeout_ms ?? 10_000);
  if (p.kind === "http" && p.url && p.held) return { ok: null, reason: `${p.via ? p.via + " " : ""}${p.url}: held on purpose (build.ship_hold), not probed` };
  if (p.kind === "http" && p.url && p.via === "loopback") {
    const k = `loopback|${p.vm ?? ""}|${p.url}`;
    if (!http1.has(k)) http1.set(k, loopbackProbe(p.vm, p.url, timeout));
    const r = await http1.get(k)!;
    const what = `${p.via} ${p.url}`;
    if ("status" in r) return r.status < 500 && r.status > 0 ? { ok: true, reason: null, latency_ms: r.ms, http: r.status } : { ok: false, reason: `${what}: HTTP ${r.status}`, latency_ms: r.ms, http: r.status };
    return r.code === "NOPROBE" ? { ok: null, reason: `${what}: ${r.error}` } : { ok: false, reason: `${what}: ${r.error || r.code}` };
  }
  if (p.kind === "http" && p.url) {
    const dial = effectiveUrl(p);
    if (!http1.has(dial)) http1.set(dial, httpProbe(dial, timeout));
    const r = await http1.get(dial)!;
    const what = p.via ? `${p.via} ${p.url}` : p.url;
    if ("status" in r) return r.status < 500 && r.status > 0 ? { ok: true, reason: null, latency_ms: r.ms, http: r.status } : { ok: false, reason: `${what}: HTTP ${r.status}`, latency_ms: r.ms, http: r.status };
    if (p.via === "derived-mesh-name" && (r.code === "ENOTFOUND" || r.code === "EAI_AGAIN")) return { ok: null, reason: `${what}: no mesh name declared and the derived one does not resolve` };
    // the probe VM itself not answering says nothing about the target
    if (r.code === "NOPROBE") return { ok: null, reason: `${what}: ${r.error}` };
    return { ok: false, reason: `${what}: ${r.error || r.code}` };
  }
  if (p.kind === "tls" && p.host) {
    try {
      const c = await realProbes.cert(p.host, 443);
      const days = Math.floor((Date.parse(c.notAfter) - nowMs) / 86_400_000);
      return days < 0 ? { ok: false, reason: `TLS ${p.host} expired ${-days} d ago`, tls_days: days } : { ok: true, reason: null, tls_days: days };
    } catch (e) { return { ok: false, reason: `TLS ${p.host}: ${e instanceof Error ? e.message : String(e)}` }; }
  }
  if (p.kind === "release" && p.url) {
    const m = p.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/);
    if (!m) return { ok: null, reason: `release url not a GitHub release asset: ${p.url}` };
    const want = decodeURIComponent(m[4]);
    const r = await releaseAssets(m[1], m[2], m[3], nowMs, want);
    if (!r.assets) return { ok: null, reason: r.err ?? "release not readable" };
    const v = releaseVerdict(r.assets, want, nowMs, Number(P.ship_window_max_min ?? 10));
    if (v.ok === null) return { ok: null, reason: `release ${m[3]}: ${want} is being swapped (${v.swapping})` };
    return v.ok ? { ok: true, reason: null, release_at: v.at } : { ok: false, reason: `newest release (${m[3]}) has no ${want}` };
  }
  if (p.kind === "crash_rate" && p.app) {
    const n = crashCount(p.app, Number(P.crash_rate_window_h ?? 24), nowMs);
    const lim = Number(P.crash_rate_down ?? 5);
    return n >= lim ? { ok: false, reason: `${n} crash reports in ${P.crash_rate_window_h ?? 24} h`, crashes: n } : { ok: true, reason: null, crashes: n };
  }
  return { ok: null, reason: `probe ${p.kind} not runnable` };
}

export async function judge(c: Channel, nowMs: number, http1: Map<string, Promise<any>>): Promise<{ ok: boolean | null; reason: string | null; o: ProbeOutcome }> {
  const rs = await Promise.all(c.probes.map((p) => runProbe(p, nowMs, http1)));
  const o: ProbeOutcome = { id: c.id, section: c.section, kind: c.kind, label: c.label, state: "unknown", reason: null, latency_ms: null, http: null, tls_days: null, release_at: null, crashes: null };
  for (const r of rs) {
    if (r.latency_ms !== undefined && o.latency_ms === null) { o.latency_ms = r.latency_ms; o.http = r.http ?? null; }
    if (r.tls_days !== undefined) o.tls_days = r.tls_days;
    if (r.release_at !== undefined) o.release_at = r.release_at;
    if (r.crashes !== undefined) o.crashes = r.crashes;
  }
  const until = forced.get(c.id);
  if (until && until > nowMs) return { ok: false, reason: "synthetic failure (POST /alerts/channels/:id/synthetic)", o };
  const bad = rs.filter((r) => r.ok === false);
  if (bad.length) return { ok: false, reason: bad.map((r) => r.reason).join("; "), o };
  if (rs.some((r) => r.ok === true)) return { ok: true, reason: null, o };
  return { ok: null, reason: rs.map((r) => r.reason).filter(Boolean).join("; ") || "no probe declared", o };
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

/** #2343 the ship-window markers of the last minutes; an unreadable history gives no grace (the probe alerts as usual). */
function shipEvents(nowMs: number): ShipEvent[] {
  try { return getDeployHistory({ since: new Date(nowMs - 11 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"), limit: 500 }); }
  catch (e) { process.stderr.write(`[c3-api] ship windows unreadable, none applied: ${e instanceof Error ? e.message : String(e)}\n`); return []; }
}

/** A failing target inside its service's declared ship window is unknown (no post, no failure counted); a synthetic failure still fails. */
export function inShipWindow<T extends { ok: boolean | null; reason: string | null }>(c: Channel, j: T, events: ShipEvent[], nowMs: number, maxMin: number): T {
  if (j.ok !== false || (forced.get(c.id) ?? 0) > nowMs) return j;
  const service = shipServiceOf(c, events);
  const left = service ? shipWindowLeft(events, service, nowMs, maxMin) : 0;
  return left ? { ...j, ok: null, reason: `ship window of ${service} (${left} min left): ${j.reason}` } : j;
}

let _probing = false;
/**
 * One probe run over the catalogue (or one target, for the synthetic test). Returns the incident observations
 * (#1977: a target that is down is one open incident) and what was posted.
 */
export async function runAlertProbes(opts: { only?: string; nowMs?: number; report?: boolean } = {}): Promise<{ observations: Array<{ kind: string; target: string; failing: boolean; severity: "warning"; title: string; detail?: string; source: string }>; posts: string[] }> {
  if (_probing && !opts.only) return { observations: [], posts: [] };
  if (!opts.only) _probing = true;
  const nowMs = opts.nowMs ?? Date.now();
  const P = cfg().probe ?? {};
  const st = state();
  const posts: string[] = [];
  const observations: Array<{ kind: string; target: string; failing: boolean; severity: "warning"; title: string; detail?: string; source: string }> = [];
  try {
    const targets = catalogue().channels.filter((c) => c.probes.length && (!opts.only || c.id === opts.only));
    const http1 = new Map<string, Promise<any>>();
    // mesh URLs: one batched curl over ssh on the probe VM; public URLs: straight from the API
    const mesh = [...new Set(targets.flatMap((c) => c.probes.filter((p) => p.kind === "http" && p.url && !p.held && isMeshUrl(p.url)).map((p) => effectiveUrl(p))))];
    const meshAll = meshProbes(mesh, Number(P.timeout_ms ?? 10_000));
    for (const u of mesh) http1.set(u, meshAll.then((m) => m.get(u)!));
    const ships = shipEvents(nowMs);
    // a target retired while down: close its alert and drop its state, so the report stops counting it
    if (!opts.only) for (const c of catalogue().channels.filter((x) => x.retired && st.targets[x.id])) {
      if (st.targets[c.id].state === "down") {
        const r = await postToChannel(c, { kind: "recovered", title: `RECOVERED: ${c.label}`, message: `${c.label} is retired and no longer probed.`, priority: 2, tags: "white_check_mark" }, nowMs);
        posts.push(`${c.id} retired: ${r.why}`);
        if (r.why === "ntfy publish failed") continue;
      }
      delete st.targets[c.id]; delete st.outcomes[c.id]; delete st.pending?.[c.id];
    }
    await pool(targets, 16, async (c) => {
      const j = inShipWindow(c, await judge(c, nowMs, http1), ships, nowMs, Number(P.ship_window_max_min ?? 10));
      const { next, post } = nextProbe(st.targets[c.id], j.ok, j.reason, nowMs, { down_after: P.down_after, up_after: P.up_after }, c.probes.length > 0 && c.probes.every((p) => p.kind === "http" && p.held === true));
      st.targets[c.id] = next;
      st.outcomes[c.id] = { ...j.o, state: next.state, reason: next.reason };
      if (next.state !== "unknown") observations.push({ kind: "alert-target", target: c.id, failing: next.state === "down", severity: "warning", title: `DOWN: ${c.label}`, detail: next.reason ?? undefined, source: "alert-probes" });
      // #2117 convention: a change of state whose post ntfy did not take is retried on the next run while the state holds
      const pend = (st.pending ??= {});
      if (pend[c.id] && pend[c.id].state !== next.state) delete pend[c.id];
      let msg: PostIn | null = null;
      if (post === "down") msg = { kind: "down", title: `DOWN: ${c.label}`, message: `${c.label} is down.\n${next.reason ?? ""}\n\nProbes: ${c.probes.map((p) => p.kind + (p.url ? " " + p.url : p.host ? " " + p.host : "")).join(", ")}`, priority: 4, tags: "rotating_light" };
      else if (post === "recovered") msg = { kind: "recovered", title: `RECOVERED: ${c.label}`, message: `${c.label} is back up${j.o.latency_ms !== null ? ` (${j.o.latency_ms} ms)` : ""}.`, priority: 2, tags: "white_check_mark" };
      else if (pend[c.id]) msg = pend[c.id].post;
      if (msg) {
        const r = await postToChannel(c, msg, nowMs);
        posts.push(`${c.id} ${msg.kind}: ${r.why}`);
        if (r.why === "ntfy publish failed") pend[c.id] = { state: next.state, post: msg }; else delete pend[c.id];
      }
    });
    st.last_run = nowMs;
    const every = Number(P.report_every_min ?? 60) * 60_000;
    if (!opts.only && (opts.report || nowMs - st.last_report >= every)) {
      const rep = buildReport(Object.values(st.outcomes).filter((o) => channelById(o.id)), new Date(nowMs).toISOString(), Number(P.tls_warn_days ?? 14));
      const to = reportTarget(rep, cfg().health_report_topic || "health_targets", cfg().info_topic || "alert_resolve", st.report_down);
      if (!to) st.last_report = nowMs;
      else if (await publish(to.topic, rep.title, rep.body, rep.priority, to.tags)) { st.last_report = nowMs; st.report_down = rep.priority >= 3; posts.push("report posted"); }
    }
    saveState();
  } finally { if (!opts.only) _probing = false; }
  return { observations, posts };
}

// ── what Cloud C3 reads ──────────────────────────────────────────────────────────────────────────────────────────
interface NtfyMsg { id: string; time: number; topic: string; title?: string; message?: string; priority?: number; tags?: string[] }
/** ntfy answered 429 (its per-visitor request limit): [retryAfterS] is its Retry-After, or a default when it sent none. */
export class NtfyRateLimited extends Error {
  retryAfterS: number;
  constructor(retryAfterS: number) { super("ntfy HTTP 429"); this.retryAfterS = retryAfterS; }
}
/** Retry-After as seconds: a number, or an HTTP date relative to [nowMs]; 60 s when absent or unreadable, never under 5 s or over an hour. */
export function retryAfterSeconds(header: string | null | undefined, nowMs = Date.now()): number {
  const h = (header ?? "").trim();
  let s = Number.NaN;
  if (/^\d+$/.test(h)) s = Number(h);
  else if (h) { const t = Date.parse(h); if (!Number.isNaN(t)) s = Math.ceil((t - nowMs) / 1000); }
  return Math.min(3600, Math.max(5, Number.isFinite(s) ? s : 60));
}
async function poll(topics: string[], since: string): Promise<NtfyMsg[]> {
  if (!topics.length) return [];
  const r = await fetch(`${await chooseBase()}/${topics.join(",")}/json?poll=1&since=${encodeURIComponent(since)}`, { signal: AbortSignal.timeout(20_000) });
  if (r.status === 429) throw new NtfyRateLimited(retryAfterSeconds(r.headers.get("retry-after")));
  if (!r.ok) throw new Error(`ntfy HTTP ${r.status}`);
  const out: NtfyMsg[] = [];
  for (const line of (await r.text()).split("\n")) {
    if (!line.trim()) continue;
    try { const m = JSON.parse(line); if (m.event === "message") out.push(m); } catch { /* skip */ }
  }
  return out;
}

/** Topics per poll: below ntfy's default visitor-subscription-limit (30), which answered 429 to a 40-topic poll in production. */
const POLL_BATCH = 25;
const WINDOW_S = 7 * 86_400;
/** Floor between two reads of ntfy for the channel rows, and the overlap of the incremental cursor (clock skew, same-second posts). */
const STATS_FLOOR_MS = 90_000;
const CURSOR_OVERLAP_S = 120;
type Stats = { at: number; by: Map<string, NtfyMsg[]>; err: string | null };
let _stats: Stats | null = null;
// what the API has read so far, per topic, and when each topic was last read: the next read asks only for what is newer (since=<unix>), the first for the week
const _acc = new Map<string, NtfyMsg[]>();
const _syncedAt = new Map<string, number>();
let _blockedUntil = 0;
function foldIn(msgs: NtfyMsg[], nowMs: number): void {
  const horizon = nowMs / 1000 - WINDOW_S;
  for (const m of msgs) {
    const have = _acc.get(m.topic) ?? _acc.set(m.topic, []).get(m.topic)!;
    if (!have.some((x) => x.id === m.id)) have.push(m);
  }
  for (const [t, ms] of _acc) _acc.set(t, ms.filter((m) => m.time >= horizon).sort((a, b) => b.time - a.time).slice(0, 300));
}
async function stats(nowMs: number): Promise<{ by: Map<string, NtfyMsg[]>; err: string | null }> {
  if (_stats && nowMs - _stats.at < STATS_FLOOR_MS) return _stats;
  // inside a 429 back-off nothing is sent: the posts read so far are served, with the reason
  if (nowMs < _blockedUntil) return { by: _acc, err: `ntfy read failed: ntfy HTTP 429 (back-off, next read in ${Math.ceil((_blockedUntil - nowMs) / 1000)}s; showing the posts read earlier)` };
  const topics = catalogue().channels.map(channelTopic).filter((t): t is string => !!t);
  let err: string | null = null;
  for (let i = 0; i < topics.length; i += POLL_BATCH) {
    const batch = topics.slice(i, i + POLL_BATCH);
    const seen = batch.map((t) => _syncedAt.get(t));
    const since = seen.some((x) => x === undefined) ? "168h" : String(Math.max(0, Math.floor(Math.min(...(seen as number[])) - CURSOR_OVERLAP_S)));
    try { foldIn(await poll(batch, since), nowMs); for (const t of batch) _syncedAt.set(t, nowMs / 1000); }
    catch (e) {
      if (e instanceof NtfyRateLimited) { _blockedUntil = nowMs + e.retryAfterS * 1000; err = `ntfy read failed: ntfy HTTP 429 (Retry-After ${e.retryAfterS}s; showing the posts read earlier)`; break; }
      err = `ntfy read failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  _stats = { at: nowMs, by: _acc, err };
  return _stats;
}

/** Infra channels have no probe: their status is their newest message (a resolve / low priority = up, priority >= 4 = down). */
export function infraStatus(msgs: Array<{ time: number; priority?: number; tags?: string[] }>): { status: ProbeState; reason: string | null } {
  if (!msgs.length) return { status: "unknown", reason: "no post in 7 days" };
  const last = [...msgs].sort((a, b) => b.time - a.time)[0];
  const resolved = (last.tags ?? []).some((t) => /white_check_mark|heavy_check_mark|resolved|ok/.test(t));
  return (last.priority ?? 3) >= 4 && !resolved ? { status: "down", reason: "newest post is priority " + (last.priority ?? 3) } : { status: "up", reason: null };
}

/** [withPosts] false = the channel list only (the phone reads ntfy itself): no ntfy read here, so the answer never waits on, or adds to, ntfy's rate limit. */
export async function channelRows(nowMs = Date.now(), withPosts = true) {
  const cat = catalogue();
  const { by, err } = withPosts ? await stats(nowMs) : { by: new Map<string, NtfyMsg[]>(), err: null as string | null };
  const st = state();
  const rows = cat.channels.map((c) => {
    const topic = channelTopic(c);
    const msgs = (topic ? by.get(topic) : undefined) ?? [];
    msgs.sort((a, b) => b.time - a.time);
    const t = st.targets[c.id];
    const o = st.outcomes[c.id];
    const s = c.retired ? { status: "unknown" as ProbeState, reason: "retired" } : c.probes.length ? { status: (t?.state ?? "unknown") as ProbeState, reason: t?.reason ?? (t ? null : "not probed yet") } : infraStatus(msgs);
    return {
      id: c.id, section: c.section, kind: c.kind, name: c.name, label: c.label, group: c.group, desc: c.desc, source: c.source,
      topic, rss: topic ? `${cat.rss_base}/c/${topic}.atom` : null, web: topic ? `${cat.web_base}/${topic}` : null,
      // #2243 what mm-provision files the row's Cloud Chat channel by (a website is named by its address) and Channel Info shows
      channel: c.channel ?? null, path: c.path ?? null, chat_project: c.chat_project ?? null, chat_group: c.chat_group ?? null, address: c.address ?? null,
      status: s.status, status_reason: s.reason ?? (topic ? null : "no topic key held by this API"), status_since: t?.since ?? null, last_check: t?.last_check ?? null,
      latency_ms: o?.latency_ms ?? null, http: o?.http ?? null, tls_days: o?.tls_days ?? null, release_at: o?.release_at ?? null, crashes: o?.crashes ?? null,
      probes: c.probes.map((p) => `${p.kind}${p.via ? ` (${p.via})` : ""} ${p.url ?? p.host ?? p.app ?? ""}`.trim()),
      count_7d: msgs.length, last_time: msgs[0]?.time ?? null, last_title: msgs[0] ? headerSafe(msgs[0].title ?? msgs[0].message ?? "", 160) : null, last_priority: msgs[0]?.priority ?? null,
      times: msgs.slice(0, 200).map((m) => m.time),
    };
  });
  return { generated_at: new Date(nowMs).toISOString(), key_held: keyHeld(), posts_included: withPosts, read_error: err, ntfy: ntfyBaseInfo()?.tried ?? null, last_probe_run: st.last_run || null, last_report: st.last_report || null, counts: cat.counts, skipped: cat.skipped, rows };
}

export async function channelMessages(id: string, since = "168h", limit = 200) {
  const c = channelById(id);
  if (!c) return null;
  const topic = channelTopic(c);
  if (!topic) return { id, topic: null, messages: [], error: "no topic key held by this API" };
  const msgs = (await poll([topic], since)).sort((a, b) => b.time - a.time).slice(0, Math.max(1, Math.min(1000, limit)));
  return { id, topic, messages: msgs.map((m) => ({ id: m.id, time: m.time, title: m.title ?? null, message: m.message ?? "", priority: m.priority ?? 3, tags: m.tags ?? [] })) };
}

// ── #2201 GET /alerts/open: the open alerts per Cloud C3 channel (alert-open.ts folds the channels' ntfy topics through the router's errors-only rules) ──
import { openByChannel, ROUTING, type ChannelOpen, type Msg } from "./alert-open.js";
let _open: { at: number; key: string; out: unknown } | null = null;
const OPEN_FLOOR_MS = 60_000;
export async function openAlerts(nowMs = Date.now(), since = "168h", only?: string) {
  const key = `${since}|${only ?? ""}`;
  if (_open && _open.key === key && nowMs - _open.at < OPEN_FLOOR_MS) return _open.out;
  const all = catalogue().channels.filter((c) => c.kind === "c3-channel");
  const chans = all.map((c) => ({ id: c.id, name: c.name, group: c.group, label: c.label, aliases: c.aliases ?? [] }));
  const topics = [...new Set([...chans.flatMap((c) => c.aliases), ROUTING.info_topic])];    // the control topic carries the recoveries
  const msgs: Msg[] = [];
  let reason: string | null = null;
  if (nowMs < _blockedUntil) reason = `ntfy HTTP 429 (back-off, next read in ${Math.ceil((_blockedUntil - nowMs) / 1000)}s)`;
  else for (let i = 0; i < topics.length && !reason; i += POLL_BATCH) {
    try { msgs.push(...(await poll(topics.slice(i, i + POLL_BATCH), since))); }
    catch (e) {
      if (e instanceof NtfyRateLimited) { _blockedUntil = nowMs + e.retryAfterS * 1000; reason = `ntfy HTTP 429 (Retry-After ${e.retryAfterS}s)`; }
      else reason = `ntfy read failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  let rows: ChannelOpen[] = openByChannel(chans, msgs, { readOk: !reason, reason });
  if (only) rows = rows.filter((r) => r.channel === only);
  const out = {
    generated_at: new Date(nowMs).toISOString(), window: since, read_error: reason, topics_read: topics.length, messages_read: msgs.length,
    counts: { channels: rows.length, open: rows.filter((r) => r.status === "open").length, clean: rows.filter((r) => r.status === "clean").length, unread: rows.filter((r) => r.status === "unread").length, open_items: rows.reduce((n, r) => n + r.open_count, 0) },
    channels: rows,
  };
  if (!reason) _open = { at: nowMs, key, out };
  return out;
}
