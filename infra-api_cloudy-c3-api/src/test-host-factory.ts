// #2149 P6 per-host endpoints: catalog, installed (with memory from docker stats), registry and history, for a VM and for a phone, on recorded-shape
// fixtures, the route wiring read from source (ETag, 404 on an unknown host, four literal routes the hierarchy owns) and mutations. No network, no server.
// Usage: node test-host-factory.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseProbe } from "./code/shared/libs/fleet-resources.ts";
import { phoneCatalog, phoneHistory, phoneInstalled, phoneRegistry, vmCatalog, vmHistory, vmInstalled, vmRegistry, withWaker, type DeclaredService } from "./code/shared/libs/host-factory.ts";
import { resolveHostName, hostKeys } from "./code/shared/libs/host-resolve.ts";
import { parsePhoneReport } from "./code/shared/libs/phone-store.ts";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };

const probe = [
  "===CPU1===", "cpu  100 0 100 800 0 0 0 0", "===CPU2===", "cpu  150 0 150 900 0 0 0 0", "===NPROC===", "4",
  "===MEM===", "               total        used        free      shared  buff/cache   available", "Mem:      8000000000  3000000000  1000000000      1000  4000000000  5000000000",
  "===DISK===", "/dev/vda1 100000000000 40000000000 60000000000 40% /",
  "===PS===", "caddy|running|caddy:2|2B (virtual 50MB)|Up 3 days", "db|running|postgres:16|1MB (virtual 400MB)|Up 3 days (unhealthy)", "old-job|exited|alpine:3|0B (virtual 7MB)|Exited (0) 2 days ago", "stray|running|busybox|0B (virtual 1MB)|Up 1 hour",
  "===STATS===", "caddy|0.5%|30MiB / 1GiB", "db|12.0%|512MiB / 2GiB", "stray|0.0%|1MiB / 1GiB",
  "===MNT===", "/caddy|", "/db|", "/old-job|", "/stray|", "===VOL===", "===END===",
].join("\n");
const res = parseProbe("oci-apps", "oci-apps", probe, new Set(), "stopped (on-demand)");
const services: DeclaredService[] = [
  { name: "caddy", containers: ["caddy"], category: "sec", domain: "x.example", ports: ["443"], image: "ghcr.io/o/caddy" },
  { name: "db", containers: ["db"], category: "data" },
  { name: "missing-svc", containers: ["missing-ctr"], category: "app" },
];
const D1 = "sha256:" + "1".repeat(64), D2 = "sha256:" + "2".repeat(64);
const store: any = { schema: 1, host: "oci-apps", arch: "aarch64", daemon_version: "0.1.0", generated_at: 100, poll_interval_s: 600, cycle: 1, health: {}, items: [
  { id: "caddy", name: "caddy", kind: "container", image: "ghcr.io/o/caddy:latest", state: "behind", running: D1, latest: D2, fetch: { state: "ok", at: 90 }, download: { state: "none", percent: 0, bytes_done: 0, bytes_total: 0 }, install_ready: true, install_note: "", verify_ok: false, extra: { service: "caddy" } },
] };

t("catalog: one row per declared service with its containers, desired latest", () => {
  const c = vmCatalog("oci-apps", services);
  assert.equal(c.count, 3); assert.deepEqual(c.items[0].containers, ["caddy"]); assert.equal(c.items[0].desired, "latest"); assert.equal(c.items[1].image, null, "an image nobody declared is null, not guessed");
});

t("installed: declared first, then undeclared running; memory from docker stats; absent and stopped say why", () => {
  const i = vmInstalled("oci-apps", services, res, store);
  const by = (n: string) => i.items.find((r: any) => r.name === n) as any;
  assert.equal(i.read, true); assert.equal(i.host_mem_total_bytes, 8_000_000_000);
  assert.equal(by("caddy").mem_bytes, 30 * 1024 ** 2); assert.equal(by("caddy").mem_limit_bytes, 1024 ** 3); assert.equal(by("caddy").mem_pct, 2.9);
  assert.equal(by("db").mem_bytes, 512 * 1024 ** 2); assert.equal(by("db").mem_pct, 25);
  assert.equal(by("missing-ctr").state, "declared, not present"); assert.equal(by("missing-ctr").mem_bytes, null, "no row, no memory: null, never 0");
  assert.equal(by("stray").declared, false); assert.equal(by("stray").state, "running");
  assert.equal(by("caddy").running_digest, D1); assert.equal(by("caddy").latest_digest, D2); assert.equal(by("caddy").store_state, "behind");
  assert.equal(i.containers_mem_bytes, (30 + 512 + 1) * 1024 ** 2);
  assert.equal(i.items[0].name, "caddy", "declared containers come first");
  assert.ok(i.items.findIndex((r: any) => r.name === "stray") > i.items.findIndex((r: any) => r.name === "missing-ctr"));
});

t("installed: a host that was not read claims nothing (no memory, state 'not read', the reason)", () => {
  const i = vmInstalled("oci-mail", services, null, null, "ssh probe failed");
  assert.equal(i.read, false); assert.equal(i.error, "ssh probe failed");
  assert.ok(i.items.every((r: any) => r.state === "not read" && r.mem_bytes === null));
  assert.equal(i.containers_mem_bytes, null);
});

t("registry: image, newest digest, whether the host took it, and the honest gap", () => {
  const r = vmRegistry("oci-apps", services, store);
  const c = r.items.find((x) => x.name === "caddy")!;
  assert.equal(c.latest_digest, D2); assert.equal(c.taken, false); assert.equal(c.fetch_state, "ok");
  assert.equal(r.items.find((x) => x.name === "db")!.taken, null); assert.ok(r.items.find((x) => x.name === "db")!.note);
  assert.equal(vmRegistry("oci-apps", services, null).source, "declared only (no c3-stored report)");
});

t("history: deploys of the host's services and its store feed, newest first, other services excluded", () => {
  const h = vmHistory("oci-apps", services,
    [{ ts: "2026-12-10T10:00:00Z", service: "caddy", step: "deploy", success: 1, duration_ms: 5000, output: "ok" }, { ts: "2026-12-11T10:00:00Z", service: "elsewhere", step: "deploy", success: 1 }, { ts: "2026-12-12T10:00:00Z", service: "db", step: "pull", success: 0 }],
    [{ ts: Date.parse("2026-12-11T00:00:00Z") / 1000, item: "caddy", from: "current", to: "behind", detail: "a -> b" }]);
  assert.equal(h.count, 3); assert.equal(h.items[0].item, "db"); assert.equal(h.items[0].ok, false);
  assert.equal(h.items[1].source, "store"); assert.equal(h.items[2].item, "caddy");
  assert.ok(!h.items.some((x) => x.item === "elsewhere"));
});

const phoneRep = (): any => { const p = parsePhoneReport({ schema: 1, host: "samsung-a37", reporter: "cloud-store", reporter_version: "1", model: "SM-A376B", generated_at: 1000, heartbeat_s: 600, check: { state: "ok", at: 900, detail: null, apps_checked: 2 }, apps: [
  { id: "cloud-chat", name: "Cloud Chat", pkg: "com.diegonmarcos.cloudchat", built: { version_code: 12, version_name: "1.2", size_bytes: 5000000 }, installed: { version_code: 11, version_name: "1.1" }, fetch: { state: "ok", at: 900 }, download: { state: "cached", percent: 100, bytes_done: 5000000, bytes_total: 5000000, at: 910 }, install: { state: "failed", at: 920, result: "INSTALL_FAILED_VERSION_DOWNGRADE", result_code: 7 }, verify: { state: "mismatch" } },
  { id: "cloud-mail", name: "Cloud Mail", pkg: "com.diegonmarcos.cloudmail", built: { version_code: 3 }, installed: { version_code: 3 }, fetch: { state: "ok", at: 900 }, download: { state: "none", percent: 0, bytes_done: 0, bytes_total: 0 }, install: { state: "installed", at: 800 }, verify: { state: "ok" } },
] }); assert.ok(p.ok, JSON.stringify(p)); return (p as any).report; };
const apks = [{ label: "cloud-chat", package: "com.diegonmarcos.cloudchat", release_url: "https://x/chat.apk" }, { label: "cloud-mail", package: "com.diegonmarcos.cloudmail" }, { label: "cloud-calc", package: "com.diegonmarcos.cloudcalc" }];

t("phone: catalog = declared APKs; installed = Cloud Store's report with stages; not reported says so", () => {
  assert.equal(phoneCatalog("samsung-a37", apks).count, 3);
  const i: any = phoneInstalled("samsung-a37", phoneRep(), 1010, false);
  assert.equal(i.read, true); assert.equal(i.items[0].verify, "mismatch"); assert.equal(i.items[0].stages.install.result_code, 7); assert.equal(i.items[1].verify, "ok");
  const none: any = phoneInstalled("samsung-a37", null, null, true);
  assert.equal(none.read, false); assert.match(none.error, /not reported/);
  assert.match((phoneInstalled("samsung-a37", phoneRep(), 1, true) as any).error, /stale/);
});

t("phone registry and history", () => {
  const r = phoneRegistry("samsung-a37", apks, phoneRep());
  assert.equal(r.items[0].taken, false); assert.equal(r.items[1].taken, true); assert.equal(r.items[2].taken, null); assert.ok(r.items[2].note);
  const h = phoneHistory("samsung-a37", phoneRep());
  assert.equal(h.items[0].what, "install failed"); assert.equal(h.items[0].ok, false); assert.equal(h.items[0].detail, "INSTALL_FAILED_VERSION_DOWNGRADE");
  assert.match(phoneHistory("samsung-a37", null).note!, /not reported/);
});


// #2201 the declared alias and the declared id are ONE host
const VM_IDS = ["oci-E2-f_0", "oci-E2-f_1", "local", "all"];
const A2V: Record<string, string> = { "oci-mail": "oci-E2-f_0", "oci-apps": "oci-E2-f_1" };
const V2A: Record<string, string> = { "oci-E2-f_0": "oci-mail", "oci-E2-f_1": "oci-apps" };
t("alias: a declared alias and its declared id resolve to the same host; an unknown name resolves to nothing (404)", () => {
  assert.equal(resolveHostName("oci-mail", VM_IDS, A2V), "oci-E2-f_0");
  assert.equal(resolveHostName("oci-E2-f_0", VM_IDS, A2V), "oci-E2-f_0");
  assert.equal(resolveHostName("oci-mail", VM_IDS, A2V), resolveHostName("oci-E2-f_0", VM_IDS, A2V));
  assert.equal(resolveHostName("nope", VM_IDS, A2V), null);
  assert.equal(resolveHostName("constructor", VM_IDS, A2V), null, "an Object.prototype name is not an alias");
  assert.equal(resolveHostName("ghost", VM_IDS, { ghost: "not-declared" }), null, "an alias of an undeclared VM is not a host");
});
t("alias: per-host tables are looked up under the asked spelling, the declared id and the alias", () => {
  assert.deepEqual(hostKeys("oci-mail", VM_IDS, A2V, V2A), ["oci-mail", "oci-E2-f_0"]);
  assert.deepEqual(hostKeys("oci-E2-f_0", VM_IDS, A2V, V2A), ["oci-E2-f_0", "oci-mail"]);
  assert.deepEqual(hostKeys("nope", VM_IDS, A2V, V2A), ["nope"]);
});
t("alias: the routes resolve through tryResolveVmId / hostKeysOf and an unknown host still answers 404", () => {
  const hf = readFileSync(join(here, "code/api/routes/hostFactory.ts"), "utf8");
  const st = readFileSync(join(here, "code/api/routes/stores.ts"), "utf8");
  const cfg = readFileSync(join(here, "code/shared/libs/config.ts"), "utf8");
  assert.match(hf, /tryResolveVmId\(host\)/); assert.match(hf, /reply\.code\(404\)/);
  assert.match(st, /hostKeysOf\(req\.params\.host\)/); assert.match(st, /no report from/);
  assert.match(cfg, /export function resolveVmId[\s\S]*tryResolveVmId\(nameOrAlias\)/, "resolveVmId is built on the tolerant resolver");
});

// ---- the route, read from source ----
const route = readFileSync(join(here, "code/api/routes/hostFactory.ts"), "utf8");
const checkRoute = (src: string) => {
  for (const v of ["catalog", "installed", "registry", "history"]) assert.match(src, new RegExp(`app\\.get<Q>\\("/hosts/:host/${v}"`));
  assert.match(src, /if-none-match[\s\S]{0,80}304/);
  assert.match(src, /unknown host[\s\S]{0,40}/); assert.match(src, /reply\.code\(404\)/);
  assert.match(src, /PROBE_TTL_MS = 30_000/);
  assert.doesNotMatch(src, /app\.(post|put|delete|patch)/, "read-only");
};
t("route: four literal read-only routes, ETag / 304, 404 for an unknown host, 30 s probe cache", () => checkRoute(route));
function mutant(name: string, mutate: (s: string) => string) {
  const src = mutate(route); assert.notEqual(src, route, name);
  let red = false; try { checkRoute(src); } catch { red = true; }
  assert.ok(red, `mutant ${name} survived`); n++; console.log(`ok - mutant red: ${name}`);
}
mutant("ETag dropped", (s) => s.replace(/if-none-match/g, "x"));
mutant("a route removed", (s) => s.replace('"/hosts/:host/history"', '"/hosts/:host/hist"'));
mutant("unknown host answers 200", (s) => s.replace("reply.code(404)", "reply.code(200)"));
mutant("a write route added", (s) => s + '\napp.post("/hosts/:host/x", async () => ({}));');
mutant("no probe cache", (s) => s.replace("PROBE_TTL_MS = 30_000", "PROBE_TTL_MS = 0"));
// #2460 the waker's state and last request reach the items it manages, and only those
{
  const rows = withWaker([{ name: "a" }, { name: "b" }], { targets: { x: { state: "idle", containers: ["a"], last_request_at: 7 } } });
  assert.deepEqual(rows, [{ name: "a", waker_state: "idle", last_request_at: 7 }, { name: "b" }]);
  assert.deepEqual(withWaker([{ name: "a" }], null), [{ name: "a" }]);
  n++; console.log("ok - waker fields merged");
}
console.log(`PASS ${n} checks`);
