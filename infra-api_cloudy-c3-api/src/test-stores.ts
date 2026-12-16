// #2150 c3-store: report schema, the mesh-only write rule, the change feed, every MCP tool on fixtures, and MUTATION proofs that a write
// can never skip a gate (auth, idempotency key, rate limit, consent, state check, disk/consent left to CI) and that the agents' endpoint
// stays mesh-only. No network, no server. Usage: node test-stores.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const libs = join(here, "code/shared/libs");
let n = 0;

const D1 = "sha256:" + "1".repeat(64), D2 = "sha256:" + "2".repeat(64);
const item = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, kind: "container", image: `ghcr.io/o/${id}:latest`, state, running: D1, latest: state === "current" ? D1 : D2,
  fetch: { state: "ok", at: 100, detail: null, etag_hit: false }, download: { state: "none", percent: 0, bytes_done: 0, bytes_total: 0, size_bytes: null, at: null, detail: null },
  install_ready: state === "behind" || state === "ready", install_note: "ci", verify_ok: state === "current", extra: { service: `infra-api_${id}` }, ...extra,
});
const report = (host: string, items: any[], extra: Record<string, unknown> = {}) => ({
  schema: 1, host, arch: "aarch64", daemon_version: "0.1.0", generated_at: 100, poll_interval_s: 600, cycle: 1, items,
  health: { rss_kb: 4000, uptime_s: 5, cycle_ms: 90, requests: 3, etag_hits: 1, log_tail: ["1 a", "2 b", "3 c"] }, events: [],
  generations: [{ n: 4, target: "/nix/store/a-hm", mtime: 10 }, { n: 5, target: "/nix/store/b-hm", mtime: 90 }], ...extra,
});
const MESH = { kind: "mesh", who: "mesh:10.0.0.6" } as const;
const BEARER = { kind: "bearer", who: "bearer:agent" } as const;
const NONE = { kind: "none", who: "anonymous" } as const;

async function suite(tag: string, mcpPath: string, storesPath: string) {
  const M: any = await import(mcpPath + "?" + tag);
  const S: any = await import(storesPath + "?" + tag);
  const t = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; if (tag === "real") console.log(`ok - ${name}`); };
  let clock = 1000;
  const mk = () => {
    const stores = new S.Stores(() => clock);
    const dispatched: any[] = [];
    const commits: any[] = [];
    const d = {
      stores, declaredHosts: () => ["oci-apps", "oci-analytics", "oci-mail"], readDeclared: () => ({ c3_store_predownload: false }),
      dispatch: async (repo: string, wf: string, inputs: any) => { dispatched.push({ repo, wf, inputs }); return { ok: true, status: 204 }; },
      findRun: async () => ({ run_id: 42, url: "https://github.com/x/actions/runs/42" }),
      commitDeclared: async (vm: string, patch: any, msg: string) => { commits.push({ vm, patch, msg }); return { commit: "abc" }; },
    };
    stores.ingest(report("oci-apps", [item("cloudy-c3-api", "behind"), item("redis", "current"), item("home-manager", "behind", { kind: "home-manager", extra: { generation: 5 } })]));
    return { d, stores, dispatched, commits };
  };
  const call = (c: any, name: string, args: any, who: any = MESH) => M.callTool(name, args, who, c.d);

  await t("report schema accepts the daemon's shape and rejects bad fields", () => {
    assert.equal(S.parseReport(report("oci-apps", [item("a", "current")])).ok, true);
    assert.equal(S.parseReport({ ...report("oci-apps", []), host: "Bad Host" }).ok, false);
    assert.equal(S.parseReport({ ...report("oci-apps", []), schema: 2 }).ok, false);
    assert.equal(S.parseReport(report("h", [item("a", "weird")])).ok, false);
    assert.equal(S.parseReport(report("h", [{ ...item("a", "current"), id: "bad id" }])).ok, false);
    assert.equal(S.parseReport({ ...report("h", []), health: undefined }).ok, false);
  });

  await t("only an unproxied mesh caller may write agent endpoints; bearer and public never", () => {
    assert.equal(S.isMeshWrite("10.0.0.6", {}), true);
    assert.equal(S.isMeshWrite("::ffff:10.1.0.4", {}), true);
    assert.equal(S.isMeshWrite("203.0.113.9", {}), false);
    assert.equal(S.isMeshWrite("172.18.0.2", { "x-forwarded-for": "203.0.113.9" }), false);
    assert.equal(S.isMeshWrite("10.0.0.6", { "x-auth-user": "u" }), false);
    assert.equal(S.callerOf("10.0.0.6", { "x-auth-user": "u" }).kind, "bearer");
    assert.equal(S.callerOf("8.8.8.8", {}).kind, "none");
  });

  await t("change feed: cursor, transitions only, per host filter", () => {
    const c = mk();
    const first = c.stores.eventsSince(0);
    assert.equal(first.events.length, 3);
    assert.equal(c.stores.eventsSince(first.cursor).events.length, 0);
    c.stores.ingest(report("oci-apps", [item("cloudy-c3-api", "behind"), item("redis", "behind"), item("home-manager", "behind", { kind: "home-manager" })]));
    const next = c.stores.eventsSince(first.cursor);
    assert.deepEqual(next.events.map((e: any) => [e.item, e.from, e.to]), [["redis", "current", "behind"]]);
    assert.equal(c.stores.eventsSince(0, 200, "oci-mail").events.length, 0);
    assert.equal(c.stores.history.get("oci-apps/redis")[0].running, D1);
  });

  await t("read tools: hosts, status stages, item, generations, diff, logs, events, config, health", async () => {
    const c = mk();
    const h = await call(c, "store.hosts.list", {});
    assert.equal(h.hosts.length, 3);
    const apps = h.hosts.find((x: any) => x.host === "oci-apps");
    assert.deepEqual([apps.reporting, apps.counts.behind, apps.counts.current], [true, 2, 1]);
    assert.equal(h.hosts.find((x: any) => x.host === "oci-mail").reporting, false);
    const st = await call(c, "store.host.status", { host: "oci-apps", state: "behind" });
    assert.equal(st.items.length, 2);
    assert.deepEqual(Object.keys(st.items[0].stages), ["build", "registry", "fetch", "download", "install", "verify"]);
    assert.equal(st.items[0].stages.install.state, "ready");
    assert.equal(st.items[0].stages.verify.state, "mismatch");
    assert.equal((await call(c, "store.host.status", { host: "oci-mail" })).error.code, "no_report");
    assert.equal((await call(c, "store.item.get", { host: "oci-apps", item: "redis" })).item.id, "redis");
    assert.equal((await call(c, "store.item.get", { host: "oci-apps", item: "nope" })).error.code, "unknown_item");
    const g = await call(c, "store.generations.list", { host: "oci-apps" });
    assert.deepEqual(g.generations.map((x: any) => [x.n, x.current]), [[5, true], [4, false]]);
    const df = await call(c, "store.generation.diff", { host: "oci-apps", from: 4, to: 5 });
    assert.deepEqual([df.same_store_path, df.seconds_apart], [false, 80]);
    assert.equal((await call(c, "store.generation.diff", { host: "oci-apps", from: 4, to: 9 })).error.code, "unknown_generation");
    assert.deepEqual((await call(c, "store.logs.tail", { host: "oci-apps", lines: 2 })).lines, ["2 b", "3 c"]);
    assert.equal((await call(c, "store.events.since", { cursor: 0 })).events.length, 3);
    assert.equal((await call(c, "store.config.get", { host: "oci-apps" })).declared.c3_store_predownload, false);
    const hl = await call(c, "store.health", {});
    assert.equal(hl.hosts.find((x: any) => x.host === "oci-apps").rss_kb, 4000);
  });

  await t("argument validation: unknown tool, bad args, unknown properties", async () => {
    const c = mk();
    assert.equal((await call(c, "store.nope", {})).error.code, "unknown_tool");
    assert.equal((await call(c, "store.host.status", {})).error.code, "invalid_args");
    assert.equal((await call(c, "store.host.status", { host: "BAD HOST" })).error.code, "invalid_args");
    assert.equal((await call(c, "store.host.status", { host: "oci-apps", extra: 1 })).error.code, "invalid_args");
    assert.equal((await call(c, "store.logs.tail", { host: "oci-apps", lines: 1000 })).error.code, "invalid_args");
    const list = M.toolList();
    assert.equal(list.length, 14);
    for (const x of list) { assert.equal(x.inputSchema.type, "object"); assert.ok(x.description.startsWith("[read]") || x.description.startsWith("[write]")); }
    assert.equal(list.filter((x: any) => x.description.startsWith("[write]")).length, 5);
  });

  await t("fetch.now: dry run queues nothing; real queues once; daemon takes it once; result recorded", async () => {
    const c = mk();
    const dry = await call(c, "store.fetch.now", { host: "oci-apps", dry_run: true });
    assert.equal(dry.dry_run, true);
    assert.equal(c.stores.takeCommands("oci-apps").length, 0);
    const r = await call(c, "store.fetch.now", { host: "oci-apps", items: ["redis"], idempotency_key: "key-0000001" });
    assert.equal(r.ok, true);
    assert.equal((await call(c, "store.fetch.now", { host: "oci-apps", items: ["redis"], idempotency_key: "key-0000001" })).queued.id, r.queued.id);
    const got = c.stores.takeCommands("oci-apps");
    assert.deepEqual(got.map((x: any) => [x.kind, x.items, x.requested_by]), [["fetch.now", ["redis"], "mesh:10.0.0.6"]]);
    assert.equal(c.stores.takeCommands("oci-apps").length, 0);
    assert.equal(c.stores.finishCommand("oci-apps", r.queued.id, true, "done"), true);
    assert.equal((await call(c, "store.fetch.now", { host: "oci-apps", items: ["zzz"], dry_run: true })).error.code, "unknown_item");
    assert.equal((await call(c, "store.fetch.now", { host: "oci-mail", dry_run: true })).error.code, "no_report");
    clock += 1;
    assert.equal((await call(c, "store.fetch.now", { host: "oci-apps", idempotency_key: "key-0000002" })).error.code, "rate_limited");
  });

  await t("download.prefetch needs items and names its gates", async () => {
    const c = mk();
    assert.equal((await call(c, "store.download.prefetch", { host: "oci-apps", dry_run: true })).error.code, "invalid_args");
    const r = await call(c, "store.download.prefetch", { host: "oci-apps", items: ["cloudy-c3-api"], idempotency_key: "key-0000003" });
    assert.match(r.plan.gates, /size cap and disk headroom/);
    assert.equal(c.stores.takeCommands("oci-apps")[0].kind, "download.prefetch");
  });

  await t("install.request: gates, plan, dispatch through ship.yml / ship-home-manager.yml only", async () => {
    const c = mk();
    const dry = await call(c, "store.install.request", { host: "oci-apps", item: "cloudy-c3-api", dry_run: true });
    assert.deepEqual([dry.dry_run, dry.plan.workflow, dry.plan.inputs], [true, "ship.yml", { services: "infra-api_cloudy-c3-api", vm: "oci-apps" }]);
    assert.equal(c.dispatched.length, 0);
    assert.equal((await call(c, "store.install.request", { host: "oci-apps", item: "redis", dry_run: true })).error.code, "nothing_to_install");
    const real = await call(c, "store.install.request", { host: "oci-apps", item: "cloudy-c3-api", idempotency_key: "inst-0000001" });
    assert.deepEqual([real.ok, real.run_id], [true, 42]);
    assert.deepEqual(c.dispatched, [{ repo: "diegonmarcos/cloudy-t-infra", wf: "ship.yml", inputs: { services: "infra-api_cloudy-c3-api", vm: "oci-apps" } }]);
    await call(c, "store.install.request", { host: "oci-apps", item: "cloudy-c3-api", idempotency_key: "inst-0000001" });
    assert.equal(c.dispatched.length, 1, "same idempotency key must not dispatch twice");
    const hm = await call(c, "store.install.request", { host: "oci-apps", item: "home-manager", idempotency_key: "inst-0000002" });
    assert.equal(hm.error.code, "consent_required");
    assert.equal(hm.error.gate.consent.required, true);
    assert.equal(c.dispatched.length, 1, "no consent, no dispatch");
    const hm2 = await call(c, "store.install.request", { host: "oci-apps", item: "home-manager", consent: true, idempotency_key: "inst-0000003" });
    assert.deepEqual([hm2.ok, c.dispatched[1].wf, c.dispatched[1].inputs], [true, "ship-home-manager.yml", { vm: "oci-apps", confirm_fleet_deploy: "true" }]);
  });

  await t("a refused GitHub dispatch is a structured error with the real cause", async () => {
    const c = mk();
    c.d.dispatch = async () => ({ ok: false, status: 422, detail: "Workflow does not have workflow_dispatch" });
    const r = await call(c, "store.install.request", { host: "oci-apps", item: "cloudy-c3-api", idempotency_key: "inst-0000009" });
    assert.deepEqual([r.ok, r.error.code, r.error.cause], [false, "dispatch_failed", "Workflow does not have workflow_dispatch"]);
  });

  await t("rollback: never acts, names the previous digest and the declared path", async () => {
    const c = mk();
    c.stores.ingest(report("oci-apps", [item("cloudy-c3-api", "behind", { running: D2, latest: "sha256:" + "3".repeat(64) }), item("redis", "current"), item("home-manager", "behind", { kind: "home-manager" })]));
    const r = await call(c, "store.rollback.request", { host: "oci-apps", item: "cloudy-c3-api", idempotency_key: "roll-0000001" });
    assert.equal(r.error.code, "no_declared_rollback_path");
    assert.match(r.error.cause, /previous running digest 111111111111/);
    assert.equal((await call(c, "store.rollback.request", { host: "oci-apps", item: "redis", dry_run: true })).error.code, "no_previous_version");
    assert.equal(c.dispatched.length, 0);
  });

  await t("config.set_declared: validated, dry-run shows the diff, real commits through the source path", async () => {
    const c = mk();
    assert.equal((await call(c, "store.config.set_declared", { host: "oci-apps", changes: { c3_store_poll_interval_s: 5 }, dry_run: true })).error.code, "invalid_change");
    assert.equal((await call(c, "store.config.set_declared", { host: "oci-apps", changes: { bogus: 1 }, dry_run: true })).error.code, "invalid_change");
    assert.equal((await call(c, "store.config.set_declared", { host: "oci-apps", changes: { c3_store_predownload: 1 }, dry_run: true })).error.code, "invalid_change");
    assert.equal((await call(c, "store.config.set_declared", { host: "oci-apps", changes: { c3_store_install_policy: "yolo" }, dry_run: true })).error.code, "invalid_change");
    assert.equal((await call(c, "store.config.set_declared", { host: "oci-apps", changes: { c3_store_install_policy: "auto-when-gates-pass" }, dry_run: true })).ok, true);
    assert.equal((await call(c, "store.config.set_declared", { host: "nowhere", changes: { c3_store_predownload: true }, dry_run: true })).error.code, "unknown_host");
    const dry = await call(c, "store.config.set_declared", { host: "oci-apps", changes: { c3_store_predownload: true }, dry_run: true });
    assert.deepEqual(dry.protection_changes, { c3_store_predownload: { from: false, to: true } });
    assert.equal(c.commits.length, 0);
    const r = await call(c, "store.config.set_declared", { host: "oci-apps", changes: { c3_store_predownload: true }, idempotency_key: "cfg-0000001" });
    assert.equal(r.committed, "abc");
    assert.equal(c.commits.length, 1);
    assert.match(c.commits[0].msg, /mesh:10\.0\.0\.6/);
    const text = '{\n  "name": "x",\n  "protection": {\n    "tier1_services": ["a"],\n    "c3_store_predownload": false\n  }\n}\n';
    assert.match(M.patchProtectionText(text, { c3_store_predownload: true, c3_store_min_free_gb: 9 }), /"c3_store_predownload": true/);
    assert.equal(JSON.parse(M.patchProtectionText(text, { c3_store_min_free_gb: 9 })).protection.c3_store_min_free_gb, 9);
    assert.equal(M.patchProtectionText(text, { c3_store_min_free_gb: 9 }).includes('"tier1_services": ["a"]'), true);
    assert.equal(JSON.parse(M.patchProtectionText('{"protection":{"c3_store_install_policy":"manual"}}', { c3_store_install_policy: "auto-when-gates-pass" })).protection.c3_store_install_policy, "auto-when-gates-pass");
    assert.throws(() => M.patchProtectionText('{"a":1}', { c3_store_enabled: true }));
  });

  await t("WRITE GATES: no caller, no key, rate limit; each audited; reads need none of it", async () => {
    const c = mk();
    const un = await call(c, "store.fetch.now", { host: "oci-apps", idempotency_key: "key-0000009" }, NONE);
    assert.equal(un.error.code, "unauthorized");
    assert.equal((await call(c, "store.fetch.now", { host: "oci-apps" })).error.code, "idempotency_key_required");
    assert.equal(c.stores.takeCommands("oci-apps").length, 0);
    assert.equal((await call(c, "store.fetch.now", { host: "oci-apps", idempotency_key: "key-0000010" }, BEARER)).ok, true, "public bearer caller may write");
    for (let i = 0; i < 12; i++) await call(c, "store.install.request", { host: "oci-apps", item: "redis", dry_run: true });
    assert.equal((await call(c, "store.install.request", { host: "oci-apps", item: "redis", dry_run: true })).error.code, "rate_limited");
    assert.equal((await call(c, "store.host.status", { host: "oci-apps" }, NONE)).ok, true);
    const au = c.stores.audit;
    assert.ok(au.some((a: any) => a.outcome.startsWith("denied: not mesh-trusted")));
    assert.ok(au.every((a: any) => typeof a.who === "string" && typeof a.ts === "number"));
    const sec = M.TOOLS.length; assert.equal(sec, 14);
    c.stores.record({ who: "x", tool: "t", host: null, dry_run: false, outcome: "ok", args: { token: "SECRET", nested: { password: "p", a: 1 } } });
    assert.equal(JSON.stringify(c.stores.audit.at(-1).args).includes("SECRET"), false);
  });
}

await suite("real", "./code/shared/libs/stores-mcp.ts", "./code/shared/libs/stores.ts");
console.log(`real suite: ${n} assertions groups passed`);

// ---- mutation proofs: each mutation edits one guard; the suite must then fail ----
const MUTS: { file: string; from: string; to: string; why: string }[] = [
  { file: "stores-mcp.ts", from: 'if (c.kind === "none")', to: 'if (false)', why: "unauthenticated write allowed" },
  { file: "stores-mcp.ts", from: "if (!dry && !args.idempotency_key)", to: "if (false)", why: "write without idempotency key" },
  { file: "stores-mcp.ts", from: "if (!d.stores.allow(`write:${c.who}`", to: "if (false && !d.stores.allow(`write:${c.who}`", why: "write rate limit removed" },
  { file: "stores-mcp.ts", from: 'if (it.kind === "home-manager" && a.consent !== true)', to: "if (false)", why: "home-manager install without consent" },
  { file: "stores-mcp.ts", from: 'if (it.state !== "behind" && it.state !== "ready")', to: "if (false)", why: "install of a current item" },
  { file: "stores-mcp.ts", from: "if (a.dry_run) return { ok: true, dry_run: true, plan, gate };", to: "", why: "dry run still dispatches" },
  { file: "stores-mcp.ts", from: "const first = d.stores.idempotent(key, () => run());", to: "const first = run();", why: "idempotency key ignored" },
  { file: "stores-mcp.ts", from: 'return fail("no_declared_rollback_path"', to: 'return fail("x_rollback"', why: "rollback result changed" },
  { file: "stores-mcp.ts", from: "if (a.dry_run) return { ok: true, dry_run: true, plan };", to: "", why: "dry run still queues a command" },
  { file: "stores.ts", from: 'if (user) return { kind: "bearer"', to: 'if (false) return { kind: "bearer"', why: "bearer no longer recognised" },
  { file: "stores.ts", from: " && !headers[\"x-forwarded-for\"] && !headers[\"x-forwarded-host\"]", to: "", why: "proxied request treated as mesh (agent endpoint open to the public route)" },
  { file: "stores.ts", from: "return callerOf(ip, headers).kind === \"mesh\";", to: "return isMeshIp(ip);", why: "mesh-only write accepts an authenticated public hop" },
  { file: "stores.ts", from: "for (const c of out) c.status = \"delivered\";", to: "", why: "commands delivered twice" },
  { file: "stores.ts", from: "if (!prev || prev.state !== it.state || prev.latest !== it.latest)", to: "if (true)", why: "feed emits non-changes" },
  { file: "stores-schema.ts", from: "additionalProperties === false) e.push", to: "additionalProperties === 'never') e.push", why: "unknown properties accepted" },
];
let proven = 0;
const CHAIN = ["stores-schema.ts", "stores.ts", "stores-mcp.ts"];
for (const [i, m] of MUTS.entries()) {
  // copy the whole chain; imports between the copies are rewritten so the mutated file is what the others really use
  const copies = CHAIN.map((f) => join(libs, `.mut-${i}-${f}`));
  try {
    for (const f of CHAIN) {
      let src = readFileSync(join(libs, f), "utf8");
      for (const g of CHAIN) src = src.split(`"./${g}"`).join(`"./.mut-${i}-${g}"`);
      if (f === m.file) {
        const orig = readFileSync(join(libs, f), "utf8");
        assert.ok(orig.includes(m.from), `mutation ${i} target not found: ${m.from}`);
        src = src.replace(m.from, m.to);
      }
      writeFileSync(join(libs, `.mut-${i}-${f}`), src);
    }
    let failed = false;
    try { await suite(`m${i}`, copies[2], copies[1]); } catch { failed = true; }
    assert.ok(failed, `mutation ${i} survived (${m.why})`);
    proven++;
  } finally { for (const c of copies) { try { unlinkSync(c); } catch { /* */ } } }
}
console.log(`mutations proven red: ${proven}/${MUTS.length}`);

// ---- MCP transport: what the router's client sends (initialize, tools/list, tools/call) ----
{
  const R: any = await import("./code/shared/libs/stores-rpc.ts");
  const M: any = await import("./code/shared/libs/stores-mcp.ts");
  const S: any = await import("./code/shared/libs/stores.ts");
  const stores = new S.Stores(() => 1000);
  stores.ingest(report("oci-apps", [item("redis", "current")]));
  const d: any = { stores, declaredHosts: () => ["oci-apps"], readDeclared: () => ({}), dispatch: async () => ({ ok: true, status: 204 }), findRun: async () => ({ run_id: 1, url: "u" }), commitDeclared: async () => ({ commit: "c" }) };
  const rpc = (m: string, params?: unknown, id: number | undefined = 1) => R.handleRpc({ jsonrpc: "2.0", id, method: m, params }, MESH, d, M.toolList());
  const init: any = await rpc("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.serverInfo.name, "cloudy-c3-stores-mcp");
  assert.equal(await rpc("notifications/initialized", undefined, undefined), null);
  const list: any = await rpc("tools/list");
  assert.equal(list.result.tools.length, 14);
  assert.ok(list.result.tools.every((t: any) => t.name.startsWith("store.")));
  const call: any = await rpc("tools/call", { name: "store.hosts.list", arguments: {} });
  assert.equal(JSON.parse(call.result.content[0].text).hosts[0].host, "oci-apps");
  assert.equal(call.result.isError, false);
  const bad: any = await rpc("tools/call", { name: "store.host.status", arguments: { host: "oci-mail" } });
  assert.equal(bad.result.isError, true);
  assert.equal(JSON.parse(bad.result.content[0].text).error.code, "no_report");
  assert.equal((await rpc("nope") as any).error.code, -32601);
  assert.equal((await R.handleRpc({ method: "x" }, MESH, d, []) as any).error.code, -32600);
  assert.equal((await R.handleRpc([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }], MESH, d, []) as any).length, 1);
  console.log("ok - MCP transport: initialize, tools/list, tools/call, errors, batch");
}
