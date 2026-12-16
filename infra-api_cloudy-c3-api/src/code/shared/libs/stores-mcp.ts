// #2150 c3-store MCP tools. Pure handlers over Stores + injected effects (dispatch, commit), so the tests drive every tool on
// fixtures and prove by mutation that no write skips a gate. Transport (JSON-RPC over HTTP) is in api/routes/stores.ts.
//
// Access model (same as the fleet): mesh-trusted callers, or the public route with the fleet bearer (the edge sets x-auth-user).
// Reads need any admitted caller; every write needs kind != none, an idempotency key (unless dry_run), and passes the rate limit.
// INSTALL and ROLLBACK only ever dispatch the existing CI workflows: disk headroom, consent, provenance and newest-wins lanes stay in CI.
import { Stores, STATES, short, type Caller, type Report } from "./stores.ts";
import { validate, str, bool, int, obj, type Schema } from "./stores-schema.ts";

export const INFRA_REPO = "diegonmarcos/cloudy-t-infra";
export const SHIP_WORKFLOW = "ship.yml";
export const HM_WORKFLOW = "ship-home-manager.yml";
export const WRITE_LIMIT = { calls: 10, windowS: 60 };

export type Fail = { ok: false; error: { code: string; message: string; cause?: string; gate?: unknown } };
export type Result = ({ ok: true } & Record<string, unknown>) | Fail;
const fail = (code: string, message: string, extra: { cause?: string; gate?: unknown } = {}): Fail => ({ ok: false, error: { code, message, ...extra } });

export interface Deps {
  stores: Stores;
  declaredHosts: () => string[];
  dispatch: (repo: string, workflow: string, inputs: Record<string, string>) => Promise<{ ok: boolean; status: number; detail?: string }>;
  findRun: (repo: string, workflow: string, sinceS: number) => Promise<{ run_id: number | null; url: string }>;
  /** commit a JSON edit to the source of one VM's declaration on main; returns the commit sha */
  commitDeclared: (vm: string, patch: Record<string, unknown>, message: string) => Promise<{ commit: string }>;
  readDeclared: (vm: string) => Record<string, unknown>;
}

const host: Schema = str({ pattern: "^[a-z0-9-]{1,40}$", description: "Host name as declared in the fleet (e.g. oci-apps, oci-analytics)" });
const writeP: Record<string, Schema> = {
  dry_run: bool({ default: false, description: "Validate and return the plan and gate decision without acting" }),
  idempotency_key: str({ minLength: 8, maxLength: 80, description: "Required unless dry_run: the same key within 10 minutes returns the first result instead of acting again" }),
};
const items = (min = 0): Schema => ({ type: "array", items: str({ pattern: "^[A-Za-z0-9._-]+$" }), maxItems: 40, minItems: min, description: "Item ids (container names, 'home-manager', release ids)" });

type Tool = { name: string; access: "read" | "write"; description: string; schema: Schema; run: (a: any, c: Caller, d: Deps) => Promise<Result> | Result };

function item(r: Report | undefined, id: string) { return r?.items.find((i) => i.id === id); }
function needReport(d: Deps, h: string): { r: Report } | Fail {
  const e = d.stores.reports.get(h);
  if (!e) return fail("no_report", `host ${h} has not reported: c3-stored is not running there or cannot reach the API`, { cause: d.declaredHosts().includes(h) ? "declared host, no report yet" : "host is not declared in the fleet" });
  return { r: e.report };
}

/** The stages the factory floor draws, with the real timestamps the daemon knows. Build is CI's: the daemon cannot see it. */
export function stages(i: Report["items"][number]) {
  return {
    build: { state: "not_reported", detail: "builds run in CI; see GET /ship/progress" },
    registry: { state: i.latest ? "present" : "unknown", digest: i.latest, at: i.fetch.at ?? null },
    fetch: { state: i.fetch.state, at: i.fetch.at ?? null, detail: i.fetch.detail ?? null, etag_hit: i.fetch.etag_hit ?? false },
    download: { state: i.download.state, percent: i.download.percent, bytes_done: i.download.bytes_done, bytes_total: i.download.bytes_total, size_bytes: i.download.size_bytes ?? null, at: i.download.at ?? null, detail: i.download.detail ?? null },
    install: { state: i.install_ready ? "ready" : i.state === "current" ? "not_needed" : "blocked", via: "CI-gated deploy (ship.yml / ship-home-manager.yml)", note: i.install_note },
    verify: { state: i.verify_ok === null ? "unknown" : i.verify_ok ? "ok" : "mismatch", running: i.running, built: i.latest },
  };
}

function gateFor(i: Report["items"][number], h: string, consent: boolean | undefined) {
  const hm = i.kind === "home-manager";
  return {
    disk_headroom: "enforced by the Ship engine before any container is touched (refuses below the declared minimum free GB)",
    consent: hm ? { required: true, given: consent === true, how: "ship-home-manager.yml needs confirm_fleet_deploy=true (workflow_dispatch)" } : { required: false },
    provenance: "built by CI from main only; this tool never builds or pushes",
    lane: "newest-wins concurrency group of the workflow",
    target: hm ? { repo: INFRA_REPO, workflow: HM_WORKFLOW, vm: h } : { repo: INFRA_REPO, workflow: SHIP_WORKFLOW, vm: h },
  };
}

async function deploy(kind: "install" | "rollback", a: { host: string; item: string; dry_run: boolean; consent?: boolean; idempotency_key?: string }, c: Caller, d: Deps): Promise<Result> {
  const n = needReport(d, a.host);
  if ("ok" in n) return n;
  const it = item(n.r, a.item);
  if (!it) return fail("unknown_item", `host ${a.host} has no item ${a.item}`, { cause: `known: ${n.r.items.map((x) => x.id).slice(0, 30).join(", ")}` });
  const gate = gateFor(it, a.host, a.consent);
  if (it.kind === "release") return fail("not_dispatchable", "release items are installed by the declared module, not by a deploy workflow", { gate });
  const stale = d.stores.staleness(a.host);
  if (kind === "install") {
    if (it.state !== "behind" && it.state !== "ready") return fail("nothing_to_install", `item is ${it.state}; only behind or ready items can be installed`, { gate });
  } else {
    const hist = d.stores.history.get(`${a.host}/${a.item}`) ?? [];
    const prev = hist.find((h) => h.running !== it.running);
    if (!prev) return fail("no_previous_version", "no earlier running digest was observed for this item", { gate });
    return fail("no_declared_rollback_path", "the Ship workflows cannot pin an earlier digest; roll back by reverting the source commit and shipping it", { cause: `previous running digest ${short(prev.running)} observed at ${prev.at}`, gate });
  }
  let svc: string | undefined;
  if (it.kind === "container") {
    svc = (it.extra as { service?: string } | undefined)?.service;
    if (!svc) return fail("service_unmapped", "the daemon did not report the service directory for this container", { gate });
  }
  if (it.kind === "home-manager" && a.consent !== true) return fail("consent_required", "home-manager deploys need explicit consent (consent: true)", { gate });
  const inputs: Record<string, string> = it.kind === "home-manager" ? { vm: a.host, confirm_fleet_deploy: "true" } : { services: svc!, vm: a.host };
  const wf = it.kind === "home-manager" ? HM_WORKFLOW : SHIP_WORKFLOW;
  const plan = { repo: INFRA_REPO, workflow: wf, inputs, report_age_s: stale.age_s, stale_report: stale.stale };
  if (a.dry_run) return { ok: true, dry_run: true, plan, gate };
  const res = await d.dispatch(INFRA_REPO, wf, inputs);
  if (!res.ok) return fail("dispatch_failed", `GitHub refused the dispatch (${res.status})`, { cause: res.detail, gate });
  const since = Math.floor(Date.now() / 1000) - 5;
  const run = await d.findRun(INFRA_REPO, wf, since).catch(() => ({ run_id: null, url: `https://github.com/${INFRA_REPO}/actions/workflows/${wf}` }));
  return { ok: true, dispatched: plan, run_id: run.run_id, run_url: run.url, gate };
}

const CONFIG_KEYS = { c3_store_poll_interval_s: [60, 86400], c3_store_max_download_mb: [1, 4096], c3_store_min_free_gb: [1, 200] } as const;

export const TOOLS: Tool[] = [
  { name: "store.hosts.list", access: "read", description: "List every declared fleet host with whether its c3-stored daemon is reporting: report age, staleness, daemon version, item counts per state (current, behind, downloading, ready, unknown, error). Start here.",
    schema: obj({}), run: (_a, _c, d) => ({ ok: true, hosts: d.declaredHosts().map((h) => {
      const e = d.stores.reports.get(h); const s = d.stores.staleness(h);
      const counts = Object.fromEntries(STATES.map((st) => [st, e ? e.report.items.filter((i) => i.state === st).length : 0]));
      return { host: h, reporting: !!e, age_s: s.age_s, stale: s.stale, daemon_version: e?.report.daemon_version ?? null, arch: e?.report.arch ?? null, poll_interval_s: e?.report.poll_interval_s ?? null, items: e?.report.items.length ?? 0, counts };
    }) }) },
  { name: "store.host.status", access: "read", description: "Catalog vs installed vs latest for one host: every item with its state and the six factory stages (Build, Registry, Fetch, Download, Install, Verify) with real timestamps. Build is CI's and is reported as not_reported.",
    schema: obj({ host, state: str({ enum: STATES, description: "Only items in this state" }) }, ["host"]), run: (a, _c, d) => {
      const n = needReport(d, a.host); if ("ok" in n) return n;
      const list = n.r.items.filter((i) => !a.state || i.state === a.state);
      const s = d.stores.staleness(a.host);
      return { ok: true, host: a.host, generated_at: n.r.generated_at, cycle: n.r.cycle, stale: s.stale, age_s: s.age_s, items: list.map((i) => ({ id: i.id, name: i.name, kind: i.kind, state: i.state, running: i.running, latest: i.latest, stages: stages(i) })) };
    } },
  { name: "store.item.get", access: "read", description: "One container, release or home-manager generation on a host: digests, state, full stages, image ref, previous running digests (history) and the events that touched it.",
    schema: obj({ host, item: str({ description: "Item id" }) }, ["host", "item"]), run: (a, _c, d) => {
      const n = needReport(d, a.host); if ("ok" in n) return n;
      const i = item(n.r, a.item); if (!i) return fail("unknown_item", `host ${a.host} has no item ${a.item}`);
      return { ok: true, host: a.host, item: i, stages: stages(i), history: d.stores.history.get(`${a.host}/${a.item}`) ?? [], events: d.stores.feed.filter((e) => e.host === a.host && e.item === a.item).slice(-20) };
    } },
  { name: "store.fetch.now", access: "write", description: "Force a registry check now (FETCH) on a host, optionally for some items only. Queued for the host daemon, which picks it up within its command poll (about 15 s) and reports. Never downloads or installs.",
    schema: obj({ host, items: items(), ...writeP }, ["host"]), run: (a, c, d) => queue("fetch.now", a, c, d) },
  { name: "store.download.prefetch", access: "write", description: "Pre-pull the newest build of the named items on a host by digest (DOWNLOAD). The size cap and the disk headroom gate apply and cannot be bypassed; the :latest tag is not moved, nothing is recreated. Progress shows in store.item.get.",
    schema: obj({ host, items: items(1), ...writeP }, ["host", "items"]), run: (a, c, d) => queue("download.prefetch", a, c, d) },
  { name: "store.install.request", access: "write", description: "Request INSTALL of a behind or ready item through the existing CI-gated deploy path: containers dispatch ship.yml for the service on the host, home-manager dispatches ship-home-manager.yml and needs consent=true. Returns the gate decision and the run. Disk headroom, consent, provenance and newest-wins lanes are enforced by CI; this tool cannot skip them.",
    schema: obj({ host, item: str(), consent: bool({ description: "Explicit consent for a home-manager fleet deploy" }), ...writeP }, ["host", "item"]), run: (a, c, d) => guarded("install", a, c, d) },
  { name: "store.rollback.request", access: "write", description: "Roll back an item to its previous running version. The Ship workflows cannot pin an earlier digest, so this returns the previous digest and the declared path (revert the source commit, then ship) as a structured error; it never acts around the gates.",
    schema: obj({ host, item: str(), ...writeP }, ["host", "item"]), run: (a, c, d) => guarded("rollback", a, c, d) },
  { name: "store.generations.list", access: "read", description: "Home-manager generations on a host (number, store path, date), newest first, from the daemon's last report; the current one is marked.",
    schema: obj({ host }, ["host"]), run: (a, _c, d) => {
      const n = needReport(d, a.host); if ("ok" in n) return n;
      const hm = item(n.r, "home-manager"); const cur = (hm?.extra as { generation?: number } | undefined)?.generation ?? null;
      return { ok: true, host: a.host, current: cur, generations: [...(n.r.generations ?? [])].sort((x, y) => y.n - x.n).map((g) => ({ ...g, current: g.n === cur })) };
    } },
  { name: "store.generation.diff", access: "read", description: "Compare two home-manager generations on a host by store path and date. A closure-level diff needs nix, which never runs on VMs, so this reports whether the generations differ and by how much time.",
    schema: obj({ host, from: int(1, 1e9), to: int(1, 1e9) }, ["host", "from", "to"]), run: (a, _c, d) => {
      const n = needReport(d, a.host); if ("ok" in n) return n;
      const g = n.r.generations ?? []; const f = g.find((x) => x.n === a.from); const t = g.find((x) => x.n === a.to);
      if (!f || !t) return fail("unknown_generation", `generation ${!f ? a.from : a.to} is not in the host's report`, { cause: `known: ${g.map((x) => x.n).join(", ")}` });
      return { ok: true, host: a.host, from: f, to: t, same_store_path: f.target === t.target, seconds_apart: t.mtime - f.mtime, note: "closure diff is not run on VMs" };
    } },
  { name: "store.logs.tail", access: "read", description: "The last lines of the daemon log from its latest report (bounded, at most 100). Each line starts with a unix timestamp.",
    schema: obj({ host, lines: int(1, 100, { default: 40 }) }, ["host"]), run: (a, _c, d) => {
      const n = needReport(d, a.host); if ("ok" in n) return n;
      return { ok: true, host: a.host, lines: n.r.health.log_tail.slice(-a.lines) };
    } },
  { name: "store.events.since", access: "read", description: "Cursor-based change feed of item state transitions across hosts. Call with cursor 0, keep the returned cursor, call again later: cheap polling for changes.",
    schema: obj({ cursor: int(0, 1e12, { default: 0 }), host, limit: int(1, 500, { default: 200 }) }), run: (a, _c, d) => ({ ok: true, ...d.stores.eventsSince(a.cursor, a.limit, a.host) }) },
  { name: "store.config.get", access: "read", description: "The daemon's effective settings on a host (poll interval, predownload, size cap, minimum free disk) as it reported them, plus the declared overrides in the VM's build.json protection block.",
    schema: obj({ host }, ["host"]), run: (a, _c, d) => {
      const n = needReport(d, a.host);
      return { ok: true, host: a.host, effective: "ok" in n ? null : n.r.config ?? null, declared: d.readDeclared(a.host), keys: Object.fromEntries(Object.entries(CONFIG_KEYS).map(([k, v]) => [k, { min: v[0], max: v[1] }])), booleans: ["c3_store_enabled", "c3_store_predownload"] };
    } },
  { name: "store.config.set_declared", access: "write", description: "Propose a change to the declared c3-store settings of a VM as a normal source commit on main (nixhm-sudo-<vm>/src/build.json, protection block). Never edits a live host; the change takes effect through the usual home-manager deploy. Keys: c3_store_enabled, c3_store_predownload (bool), c3_store_install_policy ('manual' default | 'auto-when-gates-pass': reported only in phase 1, the daemon never installs), c3_store_poll_interval_s, c3_store_max_download_mb, c3_store_min_free_gb.",
    schema: obj({ host, changes: { type: "object", additionalProperties: { oneOf: [{ type: "boolean" }, { type: "number" }, { type: "string" }] }, description: "Keys to set in the protection block" }, ...writeP }, ["host", "changes"]), run: async (a, c, d) => {
      const bad = validateChanges(a.changes); if (bad) return fail("invalid_change", bad);
      if (!d.declaredHosts().includes(a.host)) return fail("unknown_host", `${a.host} is not a declared host`);
      const before = d.readDeclared(a.host);
      const diff = Object.fromEntries(Object.entries(a.changes).map(([k, v]) => [k, { from: before[k] ?? null, to: v }]));
      if (a.dry_run) return { ok: true, dry_run: true, file: `b_infra/nixhm-sudo-${a.host}/src/build.json`, protection_changes: diff };
      const r = await d.commitDeclared(a.host, a.changes, `c3-store: declared settings for ${a.host} (${Object.keys(a.changes).join(", ")}) via MCP by ${c.who}`);
      return { ok: true, committed: r.commit, protection_changes: diff, note: "takes effect with the next home-manager deploy of this VM (consent-gated)" };
    } },
  { name: "store.health", access: "read", description: "Daemon self-health per host: report age, staleness, resident memory, uptime, cycle duration, etag hits, plus the API's queue and audit sizes. Use it to spot a silent or oversized daemon.",
    schema: obj({ host }), run: (a, _c, d) => {
      const hs = a.host ? [a.host] : d.declaredHosts();
      return { ok: true, hosts: hs.map((h) => { const e = d.stores.reports.get(h); const s = d.stores.staleness(h);
        return { host: h, reporting: !!e, stale: s.stale, age_s: s.age_s, rss_kb: e?.report.health.rss_kb ?? null, uptime_s: e?.report.health.uptime_s ?? null, cycle_ms: e?.report.health.cycle_ms ?? null, etag_hits: e?.report.health.etag_hits ?? null, pending_commands: (d.stores.commands.get(h) ?? []).filter((c) => c.status !== "done" && c.status !== "failed").length }; }),
        audit_entries: d.stores.audit.length };
    } },
];

export function validateChanges(ch: Record<string, unknown>): string | null {
  if (!Object.keys(ch).length) return "no changes given";
  for (const [k, v] of Object.entries(ch)) {
    if (k === "c3_store_install_policy") { if (v !== "manual" && v !== "auto-when-gates-pass") return `${k} must be "manual" or "auto-when-gates-pass"`; continue; }
    if (k === "c3_store_enabled" || k === "c3_store_predownload") { if (typeof v !== "boolean") return `${k} must be a boolean`; continue; }
    const r = (CONFIG_KEYS as Record<string, readonly [number, number]>)[k];
    if (!r) return `unknown key ${k}`;
    if (typeof v !== "number" || !Number.isInteger(v) || v < r[0] || v > r[1]) return `${k} must be an integer in [${r[0]}, ${r[1]}]`;
  }
  return null;
}

async function queue(kind: "fetch.now" | "download.prefetch", a: { host: string; items?: string[]; dry_run: boolean; idempotency_key?: string }, c: Caller, d: Deps): Promise<Result> {
  const n = needReport(d, a.host); if ("ok" in n) return n;
  const unknown = (a.items ?? []).filter((id) => !item(n.r, id));
  if (unknown.length) return fail("unknown_item", `host ${a.host} has no item ${unknown.join(", ")}`);
  const plan = { host: a.host, kind, items: a.items ?? [], delivered_by: "daemon command poll (about 15 s)", gates: kind === "download.prefetch" ? "per-item size cap and disk headroom enforced by the daemon" : "none needed (read-only check)" };
  if (a.dry_run) return { ok: true, dry_run: true, plan };
  if (!d.stores.allow(`fetch:${a.host}:${kind}`, 1, 10)) return fail("rate_limited", `${kind} on ${a.host} is limited to one per 10 s`);
  const cmd = d.stores.enqueue(a.host, kind, a.items ?? [], c.who);
  return { ok: true, queued: cmd, plan };
}

/** Thin hop kept separate so the write gates in callTool are the only path in. */
async function guarded(kind: "install" | "rollback", a: any, c: Caller, d: Deps): Promise<Result> {
  return deploy(kind, a, c, d);
}

export type CallOut = { result: Result; tool: string | null };

export async function callTool(name: string, rawArgs: unknown, c: Caller, d: Deps): Promise<Result> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return fail("unknown_tool", `no tool ${name}`, { cause: `tools: ${TOOLS.map((x) => x.name).join(", ")}` });
  const parsed = validate(t.schema, rawArgs ?? {});
  if (!parsed.ok) return fail("invalid_args", parsed.errors.join("; "));
  const args = parsed.value as Record<string, unknown> & { dry_run?: boolean; idempotency_key?: string; host?: string };
  if (t.access === "read") return t.run(args, c, d);
  // ---- write path: every gate here, before the tool body ----
  const dry = args.dry_run === true;
  const audit = (outcome: string) => d.stores.record({ who: c.who, tool: name, host: args.host ?? null, dry_run: dry, outcome, args });
  if (c.kind === "none") { audit("denied: not mesh-trusted and no fleet bearer"); return fail("unauthorized", "write tools need a mesh-trusted caller or the fleet bearer"); }
  if (!dry && !args.idempotency_key) { audit("denied: missing idempotency_key"); return fail("idempotency_key_required", "writes need an idempotency_key (or dry_run: true)"); }
  if (!d.stores.allow(`write:${c.who}`, WRITE_LIMIT.calls, WRITE_LIMIT.windowS)) { audit("denied: rate limited"); return fail("rate_limited", `at most ${WRITE_LIMIT.calls} write calls per ${WRITE_LIMIT.windowS} s per caller`); }
  const run = async () => t.run(args, c, d);
  let out: Result;
  if (dry) out = await run();
  else {
    const key = `${c.who}:${name}:${args.idempotency_key}`;
    const first = d.stores.idempotent(key, () => run());
    out = await first;
  }
  audit(out.ok ? "ok" : `refused: ${out.error.code}`);
  return out;
}

export function toolList() {
  return TOOLS.map((t) => ({ name: t.name, description: `[${t.access}] ${t.description}`, inputSchema: t.schema, annotations: { readOnlyHint: t.access === "read", destructiveHint: false, idempotentHint: t.access === "read" } }));
}

/** Text-level edit of the `protection` block of a build.json: replaces an existing key's value or inserts the key first. Keeps the
 *  rest of the hand-formatted file byte-identical. Throws when the result is not valid JSON or there is no protection block. */
export function patchProtectionText(text: string, changes: Record<string, boolean | number | string>): string {
  const m = /"protection"\s*:\s*\{/.exec(text);
  if (!m) throw new Error("no protection block in build.json");
  let out = text;
  for (const [k, v] of Object.entries(changes)) {
    const lit = JSON.stringify(v);
    const re = new RegExp(`("${k}"\\s*:\\s*)(true|false|-?\\d+(?:\\.\\d+)?|"[^"]*")`);
    if (re.test(out)) out = out.replace(re, `$1${lit}`);
    else {
      const at = /"protection"\s*:\s*\{/.exec(out)!;
      const i = at.index + at[0].length;
      out = `${out.slice(0, i)}\n    "${k}": ${lit},${out.slice(i)}`;
    }
  }
  JSON.parse(out);
  return out;
}
