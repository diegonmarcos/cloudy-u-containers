// #1977 C3 API health-history gaps: the poller writes one health_checks row per VM per tick, /db/uptime/report reads `days`
// as days, the /v2/health/{history,uptime,latency,memory,snapshot} routes serve that history, and /security/wireguard adds
// ok / error / interface / handshake_age_s without dropping a field. Pure functions are run; the wiring is read from source.
// No network, no server, no sqlite.
// Usage: node test-health-history.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  handshakeAgeSeconds, healthRecordFor, latencySeries, latestPerVm, memFromStored, parseFreeMem, parseWgShow, uptimeWindowHours,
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
    transfer: "1.20 MiB received, 3.40 MiB sent", handshake_age_s: 63,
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
  assert.match(s, /results\.push\(\{ vm: alias, ok: true, error: null, interface: interfaces\[0\] \?\? null, interfaces, peers \}\)/);
  assert.match(s, /results\.push\(\{ vm: alias, ok: false, error, interface: null, interfaces: \[\], peers: \[\] \}\)/);
});

console.log(`PASS ${n} checks`);
