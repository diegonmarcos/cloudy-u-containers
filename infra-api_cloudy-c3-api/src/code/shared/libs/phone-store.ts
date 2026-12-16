// #2149 P4 phone hosts: what Cloud Store REPORTS about its per-app install state (the phone-side counterpart of the VM c3-stored report in stores.ts).
// Cloud Store posts one report per phone (mesh first with no bearer, or the public route with the fleet bearer: callerOf decides); this module validates
// it, keeps the last one per phone in memory (the phone re-reports on every change and as a heartbeat, so a restart heals itself) and derives the SAME
// four stages the factory floor draws: Fetch (Cloud Store's own update check), Download (progress and size), Install (the real installer result) and
// Verify (installed versionCode == built). Pure, no fastify import, so `node` tests it (test-phone-store.ts).
import { createHash } from "node:crypto";
import { validate, str, bool, int, obj, type Schema } from "./stores-schema.ts";
import type { Caller } from "./stores.ts";

export const FETCH_STATES = ["unknown", "checking", "ok", "error"] as const;
export const DOWNLOAD_STATES = ["none", "waiting", "queued", "downloading", "cached", "failed"] as const;
export const INSTALL_STATES = ["none", "ready", "installing", "handed_off", "installed", "failed"] as const;
export const VERIFY_STATES = ["unknown", "ok", "mismatch"] as const;
/** a phone that has not reported for this long is stale (the phone heartbeats every 10 minutes at most) */
export const PHONE_STALE_S = 1800;

const num = (min = 0, max = 1e15): Schema => ({ type: "number", minimum: min, maximum: max });
const nstr = (max: number): Schema => ({ type: "string", maxLength: max, nullable: true });
const nnum: Schema = { type: "number", nullable: true };

const Fetch = obj({ state: str({ enum: FETCH_STATES }), at: nnum, detail: nstr(500) }, ["state"]);
const Download = obj({ state: str({ enum: DOWNLOAD_STATES }), percent: num(0, 100), bytes_done: num(), bytes_total: num(), size_bytes: nnum, at: nnum, detail: nstr(500) }, ["state", "percent", "bytes_done", "bytes_total"]);
const Install = obj({ state: str({ enum: INSTALL_STATES }), at: nnum, detail: nstr(500), result_code: nnum, result: nstr(300) }, ["state"]);
const Verify = obj({ state: str({ enum: VERIFY_STATES }), installed_version_code: nnum, built_version_code: nnum, at: nnum }, ["state"]);
const App = obj({
  id: str({ pattern: "^[A-Za-z0-9._-]{1,120}$" }), name: str({ maxLength: 200 }), pkg: str({ pattern: "^[A-Za-z0-9._]{1,200}$" }),
  built: obj({ version_code: nnum, version_name: nstr(80), sha12: nstr(40), size_bytes: nnum }, []),
  installed: obj({ version_code: nnum, version_name: nstr(80) }, []),
  fetch: Fetch, download: Download, install: Install, verify: Verify,
}, ["id", "name", "pkg", "built", "installed", "fetch", "download", "install", "verify"]);

export const PhoneReportSchema: Schema = obj({
  schema: int(1, 1), host: str({ pattern: "^[a-z0-9-]{1,40}$" }), reporter: str({ maxLength: 40 }), reporter_version: str({ maxLength: 40 }),
  model: nstr(80), generated_at: num(), heartbeat_s: num(1),
  check: obj({ state: str({ enum: FETCH_STATES }), at: nnum, detail: nstr(500), apps_checked: num() }, ["state", "apps_checked"]),
  apps: { type: "array", items: App, maxItems: 200 },
}, ["schema", "host", "reporter", "reporter_version", "generated_at", "heartbeat_s", "check", "apps"]);

type Opt<T> = { [K in keyof T]?: T[K] | null };
export interface PhoneApp {
  id: string; name: string; pkg: string;
  built: Opt<{ version_code: number; version_name: string; sha12: string; size_bytes: number }>;
  installed: Opt<{ version_code: number; version_name: string }>;
  fetch: { state: (typeof FETCH_STATES)[number]; at?: number | null; detail?: string | null };
  download: { state: (typeof DOWNLOAD_STATES)[number]; percent: number; bytes_done: number; bytes_total: number; size_bytes?: number | null; at?: number | null; detail?: string | null };
  install: { state: (typeof INSTALL_STATES)[number]; at?: number | null; detail?: string | null; result_code?: number | null; result?: string | null };
  verify: { state: (typeof VERIFY_STATES)[number]; installed_version_code?: number | null; built_version_code?: number | null; at?: number | null };
}
export interface PhoneReport {
  schema: 1; host: string; reporter: string; reporter_version: string; model?: string | null; generated_at: number; heartbeat_s: number;
  check: { state: (typeof FETCH_STATES)[number]; at?: number | null; detail?: string | null; apps_checked: number };
  apps: PhoneApp[];
}

export function parsePhoneReport(body: unknown): { ok: true; report: PhoneReport } | { ok: false; errors: string[] } {
  const r = validate(PhoneReportSchema, body, "report");
  return r.ok ? { ok: true, report: r.value as PhoneReport } : { ok: false, errors: r.errors.slice(0, 6) };
}

/** Verify is a COMPARISON, never a claim: installed versionCode == built versionCode (unknown when either is missing). */
export function deriveVerify(a: Pick<PhoneApp, "built" | "installed">): "ok" | "mismatch" | "unknown" {
  const i = a.installed.version_code, b = a.built.version_code;
  if (i === null || i === undefined || b === null || b === undefined) return "unknown";
  return i === b ? "ok" : "mismatch";
}

/** The four stage cells of one app as the factory floor draws them (+ the parity between the phone's own Verify and the comparison). */
export function phoneStages(a: PhoneApp) {
  const derived = deriveVerify(a);
  return {
    fetch: { state: a.fetch.state, at: a.fetch.at ?? null, detail: a.fetch.detail ?? null, via: "Cloud Store update check" },
    download: { ...a.download, size_bytes: a.download.size_bytes ?? a.built.size_bytes ?? null },
    install: { ...a.install, via: "Cloud Store (installer of record), PackageInstaller result" },
    verify: { state: derived, reported: a.verify.state, parity: a.verify.state === derived, installed_version_code: a.installed.version_code ?? null, built_version_code: a.built.version_code ?? null, at: a.verify.at ?? null },
  };
}

export const etagOf = (body: unknown): string => `"${createHash("sha1").update(JSON.stringify(body)).digest("hex").slice(0, 16)}"`;

export class PhoneStores {
  reports = new Map<string, { report: PhoneReport; received_at: number; posts: number }>();
  rate = new Map<string, number[]>();
  now: () => number;
  constructor(now: () => number = () => Math.floor(Date.now() / 1000)) { this.now = now; }

  /** At most 30 reports per phone per minute: a phone that loops cannot flood the API. */
  allow(host: string): boolean {
    const t = this.now();
    const l = (this.rate.get(host) ?? []).filter((x) => t - x < 60);
    if (l.length >= 30) { this.rate.set(host, l); return false; }
    l.push(t); this.rate.set(host, l);
    return true;
  }

  ingest(report: PhoneReport): { apps: number; changed: boolean } {
    const prev = this.reports.get(report.host);
    const strip = (r: PhoneReport) => JSON.stringify({ ...r, generated_at: 0 });
    const changed = !prev || strip(prev.report) !== strip(report);
    this.reports.set(report.host, { report, received_at: this.now(), posts: (prev?.posts ?? 0) + 1 });
    return { apps: report.apps.length, changed };
  }

  staleness(host: string): { age_s: number | null; stale: boolean } {
    const r = this.reports.get(host);
    if (!r) return { age_s: null, stale: true };
    const age = this.now() - r.received_at;
    return { age_s: age, stale: age > Math.max(PHONE_STALE_S, r.report.heartbeat_s * 2 + 60) };
  }

  /** The served state of one phone: the report, its derived stages per app, the age. */
  state(host: string) {
    const e = this.reports.get(host);
    if (!e) return null;
    return { ...e.report, received_at: e.received_at, ...this.staleness(host), apps: e.report.apps.map((a) => ({ ...a, stages: phoneStages(a) })) };
  }

  summary() {
    return [...this.reports.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([host, e]) => {
      const apps = e.report.apps;
      return { host, model: e.report.model ?? null, received_at: e.received_at, ...this.staleness(host), apps: apps.length,
        behind: apps.filter((a) => deriveVerify(a) === "mismatch").length, downloading: apps.filter((a) => a.download.state === "downloading").length,
        installing: apps.filter((a) => a.install.state === "installing").length, failed: apps.filter((a) => a.download.state === "failed" || a.install.state === "failed" || a.fetch.state === "error").length };
    });
  }
}

/** The phone report endpoint accepts the mesh (no bearer) or the public route with the fleet bearer (the edge sets x-auth-user), never anonymous. */
export function phoneWriteAllowed(c: Caller): boolean { return c.kind === "mesh" || c.kind === "bearer"; }
