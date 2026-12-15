// #2119 the probe system behind Cloud C3 > Obsv > Health > Probes: ping by URL, by IP, per service, and API calls.
//   probeRun({kind:"url",target})                      HTTP status, latency, TLS days of a fleet URL
//   probeRun({kind:"ip",target,port})                  TCP connect (reachability + latency) of a mesh or fleet address
//   probeRun({kind:"service",target:"<channel id>"})   every catalogue probe of one app / website / web service
//   probeRun({kind:"api",target,method,expect_status,expect_json:{path,equals}})  one API call and its checks
// Targets are bounded: a URL host is the fleet's own domain or a declared VM wg address, an IP is a mesh/private address or a
// declared VM, a service is a catalogue channel. Nothing else is dialled (no open relay, no SSRF into the platform).
// Mesh names are dialled through the declared probe VM exactly as the alert engine does (meshProbes).
import net from "node:net";
import { catalogue, channelById, httpProbe, meshProbes, judge, isMeshUrl } from "./alert-engine.js";
import { realProbes } from "../../api/mailLive.js";
import { getConfig } from "./config.js";
import { refuse as refuseRule, jsonAt, type ProbeKind, type ProbeReq } from "./probe-rules.js";
import http from "node:http";
import https from "node:https";

export type { ProbeKind, ProbeReq };
export interface ProbeCheck { name: string; ok: boolean | null; value: string }
export interface ProbeRes { kind: ProbeKind; target: string; ok: boolean | null; state: "up" | "down" | "unknown"; reason: string | null; http: number | null; latency_ms: number | null; tls_days: number | null; checks: ProbeCheck[]; checked_at: number }

const fleetIps = (): string[] => Object.values(getConfig().vms ?? {}).map((v: any) => String(v.wg_ip ?? "")).filter(Boolean);

const base = (req: ProbeReq): ProbeRes => ({ kind: req.kind, target: req.target, ok: null, state: "unknown", reason: null, http: null, latency_ms: null, tls_days: null, checks: [], checked_at: Date.now() });
function finish(r: ProbeRes): ProbeRes {
  r.state = r.ok === null ? "unknown" : r.ok ? "up" : "down";
  if (r.ok === false && !r.reason) r.reason = r.checks.filter((c) => c.ok === false).map((c) => `${c.name}: ${c.value}`).join("; ") || "failed";
  return r;
}

function tcp(host: string, port: number, ms: number): Promise<{ ok: boolean; ms: number; err?: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now(); const s = net.connect({ host, port });
    const done = (ok: boolean, err?: string) => { s.destroy(); resolve({ ok, ms: Date.now() - t0, err }); };
    s.setTimeout(ms, () => done(false, `timeout after ${ms} ms`));
    s.on("connect", () => done(true));
    s.on("error", (e: NodeJS.ErrnoException) => done(false, e.code === "ECONNREFUSED" ? "connection refused" : e.message || e.code));
  });
}

async function tlsDays(u: URL, nowMs: number): Promise<number | null> {
  if (u.protocol !== "https:") return null;
  try { const c = await realProbes.cert(u.hostname, Number(u.port || 443)); return Math.floor((Date.parse(c.notAfter) - nowMs) / 86_400_000); } catch { return null; }
}

async function callApi(req: ProbeReq, timeout: number): Promise<{ status: number; ms: number; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now(); const u = new URL(req.target);
    const m = u.protocol === "https:" ? https : http;
    const r = m.request(u, { method: (req.method ?? "GET").toUpperCase(), timeout, rejectUnauthorized: false, headers: { "User-Agent": "c3-probe/1 (#2119)", Accept: "application/json" } }, (res) => {
      const chunks: Buffer[] = []; let n = 0;
      res.on("data", (c: Buffer) => { n += c.length; if (n <= 262_144) chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, ms: Date.now() - t0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("timeout", () => { r.destroy(); resolve({ error: `timeout after ${timeout} ms` }); });
    r.on("error", (e) => resolve({ error: e.message || "request failed" }));
    r.end();
  });
}

export async function probeRun(req: ProbeReq, nowMs = Date.now()): Promise<ProbeRes> {
  const res = base(req);
  res.checked_at = nowMs;
  const timeout = Math.min(30_000, Math.max(1_000, Number(req.timeout_ms ?? 10_000)));
  const bad = refuseRule(req, fleetIps(), (id) => !!channelById(id));
  if (bad) { res.reason = bad; res.checks.push({ name: "target", ok: false, value: bad }); res.ok = false; return finish(res); }
  if (req.kind === "ip") {
    const port = Number(req.port ?? 22);
    const t = await tcp(req.target, port, timeout);
    res.latency_ms = t.ms; res.ok = t.ok;
    res.checks.push({ name: `tcp ${req.target}:${port}`, ok: t.ok, value: t.ok ? `connected in ${t.ms} ms` : t.err ?? "failed" });
    if (!t.ok) res.reason = `${req.target}:${port} ${t.err}`;
    return finish(res);
  }
  if (req.kind === "service") {
    const c = channelById(req.target)!;
    const j = await judge(c, nowMs, new Map());
    res.ok = j.ok; res.reason = j.reason; res.http = j.o.http; res.latency_ms = j.o.latency_ms; res.tls_days = j.o.tls_days;
    for (const p of c.probes) res.checks.push({ name: p.kind, ok: null, value: p.url ?? p.host ?? p.app ?? "" });
    res.checks.push({ name: "verdict", ok: j.ok, value: j.ok === null ? (j.reason ?? "not judged") : j.ok ? "all probes pass" : (j.reason ?? "failed") });
    return finish(res);
  }
  const u = new URL(req.target);
  if (req.kind === "url") {
    const r = isMeshUrl(req.target) ? (await meshProbes([req.target], timeout)).get(req.target)! : await httpProbe(req.target, timeout);
    if ("status" in r) {
      res.http = r.status; res.latency_ms = r.ms; res.ok = r.status > 0 && r.status < 500;
      res.checks.push({ name: "http", ok: res.ok, value: `HTTP ${r.status} in ${r.ms} ms` });
    } else { res.ok = r.code === "NOPROBE" ? null : false; res.reason = r.error; res.checks.push({ name: "http", ok: res.ok, value: r.error }); }
    res.tls_days = await tlsDays(u, nowMs);
    if (res.tls_days !== null) res.checks.push({ name: "tls", ok: res.tls_days >= 0, value: `${res.tls_days} days left` });
    if (res.tls_days !== null && res.tls_days < 0) res.ok = false;
    return finish(res);
  }
  // api
  const r = await callApi(req, timeout);
  if ("error" in r) { res.ok = false; res.reason = r.error; res.checks.push({ name: "call", ok: false, value: r.error }); return finish(res); }
  res.http = r.status; res.latency_ms = r.ms;
  const want = req.expect_status;
  const statusOk = want ? r.status === want : r.status >= 200 && r.status < 400;
  res.checks.push({ name: "status", ok: statusOk, value: `HTTP ${r.status}${want ? ` (expected ${want})` : ""}` });
  let allOk = statusOk;
  if (req.expect_json?.path) {
    let parsed: unknown; let parsedOk = true;
    try { parsed = JSON.parse(r.body); } catch { parsedOk = false; }
    const got = parsedOk ? jsonAt(parsed, req.expect_json.path) : undefined;
    const ok = parsedOk && got !== undefined && ("equals" in req.expect_json ? JSON.stringify(got) === JSON.stringify(req.expect_json.equals) : true);
    res.checks.push({ name: `json ${req.expect_json.path}`, ok, value: !parsedOk ? "body is not JSON" : got === undefined ? "field missing" : JSON.stringify(got).slice(0, 120) });
    allOk = allOk && ok;
  }
  res.ok = allOk;
  res.tls_days = await tlsDays(u, nowMs);
  return finish(res);
}

/** What the Probes pages offer: the catalogue's own URLs and services, and the declared VM addresses. */
export function probeTargets() {
  const cat = catalogue();
  const urls: Array<{ id: string; label: string; url: string }> = [];
  const services: Array<{ id: string; label: string; section: string; kind: string; probes: number }> = [];
  for (const c of cat.channels) {
    if (c.section === "infra") continue;
    services.push({ id: c.id, label: c.label, section: c.section, kind: c.kind, probes: c.probes.length });
    for (const p of c.probes) if (p.kind === "http" && p.url && !urls.some((x) => x.url === p.url)) urls.push({ id: c.id, label: c.label, url: p.url });
  }
  const ips = Object.entries(getConfig().vms ?? {}).map(([id, v]: [string, any]) => ({ id, label: id, ip: String(v.wg_ip ?? ""), port: 22 })).filter((x) => x.ip);
  return { urls, ips, services };
}
