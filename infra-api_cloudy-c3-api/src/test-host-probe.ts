// #2248 host headroom and path probes: recorded /proc, df, ping and curl output parses into real figures; what a host did not say is null.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { parseHost, hostNow, hostSamples, downsample, parsePaths, pathCmd, PATH_PROBE, type PathTarget } from "./code/shared/libs/host-probe.ts";

const block = (load: string, cpu: string, rx: number) => `${load} 2/600 12345
cores 4
cpu  ${cpu} 0 0
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets
    lo: 999999 1 0 0 0 0 0 0 999999 1 0 0 0 0 0 0
enp0s6: ${rx} 10 0 0 0 0 0 0 ${rx} 10 0 0 0 0 0 0
   wg0: 5000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0
veth12: 7000 10 0 0 0 0 0 0 7000 10 0 0 0 0 0 0
ct 5900 32768
disk /dev/sda1 154000000000 142800000000 11200000000 93% /`;

const a = hostNow(parseHost(block("20.20 9.00 5.00", "100 0 100 700 100 0", 1_000_000)), undefined, "2026-12-23T05:00:00Z");
assert.equal(a.load1, 20.2);
assert.equal(a.cores, 4);
assert.equal(a.cpuPct, null, "no rate without a previous reading");
assert.equal(a.netMbit, null);
assert.equal(a.netBytes, 2_000_000, "lo, wg and veth are not counted");
assert.equal(a.conntrack, 5900);
assert.equal(a.diskUsed, 142800000000);

const b = hostNow(parseHost(block("1.00 1.00 1.00", "200 0 200 900 300 0", 8_500_000)), a, "2026-12-23T05:01:00Z");
// total +600, idle+iowait +400, iowait +200
assert.equal(b.cpuPct, 33.3);
assert.equal(b.iowaitPct, 33.3);
assert.equal(b.netMbit, 2);
const s = Object.fromEntries(hostSamples(b, 15770));
assert.equal(s.disk_free_gb, 11.2);
assert.equal(s.mem_gb, 15.4);
assert.equal(s.conntrack_pct, 18);
const empty = parseHost("");
assert.equal(empty.load1, null);
assert.equal(empty.diskUsed, null);
assert.deepEqual(hostSamples(hostNow(empty, undefined, "2026-12-23T05:00:00Z"), null), []);

const t0 = Date.parse("2026-12-23T00:00:00Z");
const d = downsample([{ ts: "2026-12-23 00:00:10", value: 2 }, { ts: "2026-12-23T00:00:20Z", value: 4 }, { ts: "2026-12-22T00:00:00Z", value: 9 }], t0, t0 + 3600_000, 60);
assert.deepEqual(d, [[t0 / 1000 + 30, 3]]);

const targets: PathTarget[] = [{ to: "oci-mail", family: "v4", ip: "10.0.0.3" }, { to: "oci-mail", family: "v6", ip: "fd0c:1d00::3" }];
const p = parsePaths("oci-apps", "P 10.0.0.3 0 3.2\nP fd0c:1d00::3 100 \nPUB 0.031 200\nDNS 5\nSHIM 85\n", targets);
assert.deepEqual(p.peers, [{ to: "oci-mail", family: "v4", loss_pct: 0, rtt_ms: 3.2 }, { to: "oci-mail", family: "v6", loss_pct: 100, rtt_ms: null }]);
assert.equal(p.public_ms, 31);
assert.equal(p.public_http, 200);
assert.equal(p.dns_ms, 5);
assert.equal(p.shim_listeners, 85);
const blind = parsePaths("x", "P 10.0.0.3  \nDNS \nSHIM \n", targets);
assert.deepEqual(blind.peers, [{ to: "oci-mail", family: "v4", loss_pct: null, rtt_ms: null }]);
assert.equal(blind.dns_ms, null);
assert.ok(!pathCmd([{ to: "x", family: "v4", ip: "$(reboot)" }], "https://e/", "10.0.0.1", "n", "fd0c").includes("reboot"), "a target that is not an address is skipped");
const decl = JSON.parse(readFileSync(new URL("../build.json", import.meta.url), "utf8"));
assert.equal(PATH_PROBE.dnsName, decl.dns);
assert.equal(PATH_PROBE.publicUrl, `https://${decl.domain}${decl.health.path.replace("/c3-infra-api", "")}`);
console.log("host-probe: ok");
