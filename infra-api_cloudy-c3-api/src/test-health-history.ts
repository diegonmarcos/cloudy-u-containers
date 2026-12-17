// #1977 C3 API health-history gaps: the poller writes one health_checks row per VM per tick, /db/uptime/report reads `days`
// as days, the /v2/health/{history,uptime,latency,memory,snapshot} routes serve that history, and /security/wireguard adds
// ok / error / interface / handshake_age_s without dropping a field. Pure functions are run; the wiring is read from source.
// No network, no server, no sqlite.
// Usage: node test-health-history.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  handshakeAgeSeconds, healthRecordFor, shortKeyFp, latencySeries, latestPerVm, memFromStored, parseFreeMem, parseWgShow, uptimeWindowHours, declaredWgPeers, nameWgPeers,
  type HistRow,
} from "./code/shared/libs/health-history.ts";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

const FREE = `               total        used        free      shared  buff/cache   available
Mem:            1987         812         301          12         873        1012
Swap:              0           0           0`;

t("free -m: used/total MB and percent; no Mem line is null", () => {
  assert.deepEqual(parseFreeMem(FREE), { usedMb: 812, totalMb: 1987, percent: 40.9 });
  assert.equal(parseFreeMem("Swap: 0 0 0"), null);
  assert.equal(parseFreeMem(""), null);
});

t("a reachable VM becomes a full health_checks row (latency, memory, disk, containers)", () => {
  const r = healthRecordFor({ vm: "gcp-proxy", ok: true, latencyMs: 812.4, containersUp: 14, containersTotal: 14, diskPercent: 41, memText: FREE });
  assert.deepEqual(r, {
    vm: "gcp-proxy", tier: 1, reachable: true, sshOk: true, latencyMs: 812, diskPercent: "41%", memUsed: "812/1987M",
    containersUp: 14, containersTotal: 14, error: undefined,
  });
  assert.deepEqual(memFromStored(r.memUsed), { usedMb: 812, totalMb: 1987, percent: 40.9 });
});

t("an unreachable VM is recorded down with its error, never as up", () => {
  const r = healthRecordFor({ vm: "oci-apps", ok: false, latencyMs: 15000, containersUp: 0, containersTotal: 0, error: "  [SSH TIMEOUT after 15000ms] oci-apps\n" });
  assert.equal(r.reachable, false);
  assert.equal(r.sshOk, false);
  assert.equal(r.error, "[SSH TIMEOUT after 15000ms] oci-apps");
  assert.equal(r.memUsed, undefined);
  assert.equal(healthRecordFor({ vm: "x", ok: false, latencyMs: 1, containersUp: 0, containersTotal: 0 }).error, "ssh probe failed");
});

t("uptime window: days are days (7 -> 168 h), hours are hours, default 24 h, bounded", () => {
  assert.equal(uptimeWindowHours({ days: 7 }), 168);
  assert.equal(uptimeWindowHours({ hours: 6 }), 6);
  assert.equal(uptimeWindowHours({ days: 2, hours: 6 }), 48);
  assert.equal(uptimeWindowHours({}), 24);
  assert.equal(uptimeWindowHours({ hours: 0 }), 1);
  assert.equal(uptimeWindowHours({ days: 10_000 }), 365 * 24);
});

const row = (ts: string, vm: string, latency: number | null, reachable = true, mem: string | null = null): HistRow => ({
  ts, vm, reachable, latency_ms: latency, mem_used: mem, disk_percent: null, containers_up: null, containers_total: null, error: reachable ? null : "down",
});

t("latency series: oldest first, percentiles over reachable points only", () => {
  const s = latencySeries([
    row("2026-12-02T10:03:00Z", "a", 300), row("2026-12-02T10:01:00Z", "a", 100),
    row("2026-12-02T10:02:00Z", "a", 200), row("2026-12-02T10:04:00Z", "a", 15000, false),
  ]);
  assert.deepEqual(s.points.map((p) => p.ts.slice(14, 16)), ["01", "02", "03", "04"]);
  assert.deepEqual(s.stats, { count: 4, reachable: 3, p50: 200, p95: 300, max: 300 });
  assert.deepEqual(latencySeries([]).stats, { count: 0, reachable: 0, p50: null, p95: null, max: null });
});

t("memory per VM: the newest row of each VM, its age, memory parsed back", () => {
  const now = Date.parse("2026-12-02T10:05:00Z");
  const l = latestPerVm([
    row("2026-12-02T10:01:00Z", "b", 1, true, "100/1000M"), row("2026-12-02T10:04:00Z", "b", 1, true, "500/1000M"),
    row("2026-12-02T10:03:00Z", "a", 1, true, "812/1987M"),
  ], now);
  assert.deepEqual(l.map((r) => [r.vm, r.age_s, r.mem?.usedMb]), [["a", 120, 812], ["b", 60, 500]]);
});

const WG = `interface: wg0
  public key: AAA=
  private key: (hidden)
  listening port: 51820

peer: BBB=
  endpoint: 34.1.2.3:51820
  allowed ips: 10.0.0.1/32
  latest handshake: 1 minute, 3 seconds ago
  transfer: 1.20 MiB received, 3.40 MiB sent

peer: CCC=
  allowed ips: 10.0.0.9/32

interface: wg1
  public key: DDD=

peer: EEE=
  endpoint: [2001:db8::1]:51820
  allowed ips: 10.1.0.2/32
  latest handshake: 2 days, 1 hour ago
  transfer: 1 KiB received, 2 KiB sent`;

t("wg show all: interfaces, every peer with its interface, handshake age in seconds; the old fields stay", () => {
  const w = parseWgShow(WG);
  assert.deepEqual(w.interfaces, ["wg0", "wg1"]);
  assert.equal(w.peers.length, 3);
  assert.deepEqual(w.peers[0], {
    interface: "wg0", endpoint: "34.1.2.3:51820", allowedIps: "10.0.0.1/32", latestHandshake: "1 minute, 3 seconds ago",
    transfer: "1.20 MiB received, 3.40 MiB sent", handshake_age_s: 63, public_key_fp: "",
  });
  assert.equal(w.peers[1].handshake_age_s, null, "a peer that never handshook has no age");
  assert.equal(w.peers[1].endpoint, "");
  assert.deepEqual([w.peers[2].interface, w.peers[2].handshake_age_s], ["wg1", 2 * 86400 + 3600]);
  assert.equal(handshakeAgeSeconds("Now"), 0);
  assert.equal(handshakeAgeSeconds("1 week, 2 seconds ago"), 604802);
});

t("the poller writes one health_checks row per VM per tick, up and down, without failing the tick", () => {
  const p = src("./code/shared/libs/poller.ts");
  assert.match(p, /recordHealthCheck,/);
  assert.equal((p.match(/safeRecord\(healthRecordFor\(/g) ?? []).length, 2, "both the down and the up path record");
  assert.match(p, /ok: false, latencyMs/);
  assert.match(p, /ok: true, latencyMs/);
  assert.match(p, /===MEM===' && \(free -m/);
  assert.match(p, /function safeRecord[\s\S]{0,80}try \{ recordHealthCheck\(rec\); \} catch/);
});

t("/db/uptime/report hands days through uptimeWindowHours (days were read as hours)", () => {
  const o = src("./code/api/routes/observability.ts");
  assert.match(o, /return getUptimeReport\(vm, uptimeWindowHours\(\{ days, hours \}\)\);/);
  assert.doesNotMatch(o, /getUptimeReport\(vm, days\)/);
});

t("the /v2/health history routes are registered and read the history (owned by Ops > Health > Uptime via /v2/*)", () => {
  const o = src("./code/api/routes/observability.ts");
  for (const r of ["history", "uptime", "latency", "memory", "snapshot"]) assert.match(o, new RegExp(`app\\.get\\("/v2/health/${r}"`), r);
  assert.match(o, /latencySeries\(getHealthHistory\(/);
  assert.match(o, /latestPerVm\(getHealthHistory\(/);
  assert.match(o, /getLastFleetHealthSnapshot\(\)/);
  const h = JSON.parse(src("./code/shared/c3-hierarchy.json"));
  assert.ok(JSON.stringify(h).includes('"/v2/*"'), "the /v2/* pattern that owns these routes is still declared");
});

t("/security/wireguard keeps vm + peers and adds ok, error, interface, interfaces (add-only)", () => {
  const s = src("./code/api/routes/security.ts");
  assert.match(s, /parseWgShow\(r\.stdout\)/);
  assert.match(s, /results\.push\(\{ vm: alias, ok: true, error: null, interface: interfaces\[0\] \?\? null, interfaces, peers, interface_keys: interfaceKeys \}\)/);
  assert.match(s, /results\.push\(\{ vm: alias, ok: false, error, interface: null, interfaces: \[\], peers: \[\], interface_keys: \[\] \}\)/);
});

t("#2155 /security/wireguard names every peer from the declaration (key, else address); an undeclared peer has no name and is not declared", () => {
  const K1 = Buffer.alloc(32, 7).toString("base64"), K2 = Buffer.alloc(32, 200).toString("base64"), K3 = Buffer.alloc(32, 90).toString("base64");
  const cfg = { native: { wireguard: { peers: [{ name: "oci-apps", wg_ip: "10.0.0.6", wg_public_key: K1 }], clients: { phone: { wg_ip: "10.0.0.9", wg_public_key: K2, extra_allowed_ips: ["10.0.0.19/32"] } } } },
    wireguard_public: { peers: [], clients: { surface: { wg_ip: "10.1.0.5" } } } };
  const d = declaredWgPeers(cfg);
  assert.deepEqual(d.map((x) => x.name), ["oci-apps", "phone", "surface"]);
  const mk = (fp: string, ips: string) => ({ interface: "wg0", endpoint: "", allowedIps: ips, latestHandshake: "", transfer: "", handshake_age_s: null, public_key_fp: fp });
  const named = nameWgPeers([mk(d[0].fp, "10.9.9.9/32"), mk("", "10.1.0.5/32"), mk(d[1].fp, "10.0.0.19/32"), mk(`${K3.slice(0, 5)}\u2026${K3.slice(-4)}`, "10.7.7.7/32")], d);
  assert.deepEqual(named.map((p) => p.name), ["oci-apps", "surface", "phone", ""]);
  assert.deepEqual(named.map((p) => p.declared), [true, true, true, false]);
  assert.ok(!JSON.stringify(named).includes(K1), "no full key leaves the route");
  const s = src("./code/api/routes/security.ts");
  assert.match(s, /nameWgPeers\(parsed\.peers, declared\)/);
});

t("#2015 wg show all: each peer and each interface carry the public key in the fleet's short form, never the private key", () => {
  // test keys built at run time (32 fixed bytes, base64): the same shape as a WireGuard public key, never a real one
  const K1 = Buffer.alloc(32, 7).toString("base64"), K2 = Buffer.alloc(32, 200).toString("base64");
  const text = `interface: wg0
  public key: ${K1}
  private key: (hidden)
  listening port: 51820

peer: ${K2}
  preshared key: (hidden)
  endpoint: 34.1.2.3:51820
  allowed ips: 10.0.0.1/32
  latest handshake: 5 seconds ago
  transfer: 1 KiB received, 2 KiB sent`;
  const w = parseWgShow(text);
  assert.equal(w.peers[0].public_key_fp, `${K2.slice(0, 5)}\u2026${K2.slice(-4)}`);
  assert.deepEqual(w.interfaceKeys, [{ interface: "wg0", public_key_fp: `${K1.slice(0, 5)}\u2026${K1.slice(-4)}` }]);
  assert.equal(shortKeyFp(K1), `${K1.slice(0, 5)}\u2026${K1.slice(-4)}`);
  // the form data/mesh.json declares (5 characters, an ellipsis, 4 characters ending in =)
  assert.match(w.peers[0].public_key_fp, /^[A-Za-z0-9+/]{5}\u2026[A-Za-z0-9+/]{3}=$/);
  // not a key: nothing is shown, never a guess; a hidden value is never a fingerprint
  for (const bad of ["", "(hidden)", "BBB=", K1 + "x", " ", K1.slice(1)]) assert.equal(shortKeyFp(bad), "", JSON.stringify(bad));
  assert.ok(!JSON.stringify(w).includes("hidden"), "no private or preshared key field reaches the answer");
  assert.ok(!JSON.stringify(w).includes(K1) && !JSON.stringify(w).includes(K2), "only the short form leaves");
  // the old fixture's peers had no real key: an empty fingerprint, the other fields unchanged
  assert.deepEqual(parseWgShow(WG).interfaceKeys.map((k) => k.interface), ["wg0", "wg1"]);
});

console.log(`PASS ${n} checks`);
