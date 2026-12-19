// Test (#2141): GET /fleet/resources parses one VM's batched probe into real numbers. Recorded docker / proc output as the fixture.
// Usage: node test-fleet-resources.ts   (exits 0 with PASS)
import assert from "node:assert/strict";
import { PROBE_CMD, block, cpuPct, parseProbe, parseSize, toBytes, unreachable } from "./code/shared/libs/fleet-resources.ts";

// sizes: docker's decimal and binary units, anything else is null (never 0)
assert.equal(toBytes("1.2GB"), 1.2e9);
assert.equal(toBytes("12.3kB"), 12300);
assert.equal(toBytes("7.5MiB"), 7864320);
assert.equal(toBytes("0B"), 0);
assert.equal(toBytes("--"), null);
assert.equal(toBytes(undefined), null);
assert.deepEqual(parseSize("2B (virtual 1.2GB)"), { writable: 2, image: 1.2e9 - 2 });
assert.deepEqual(parseSize("garbage here"), { writable: null, image: null });

// CPU: busy share between two /proc/stat samples (user nice system idle iowait irq softirq steal)
assert.equal(cpuPct("cpu  100 0 100 800 0 0 0 0", "cpu  150 0 150 900 0 0 0 0"), 50);
assert.equal(cpuPct("cpu  100 0 100 800 0 0 0 0", "cpu  100 0 100 800 0 0 0 0"), null, "no elapsed time is unknown, not 0 %");
assert.equal(cpuPct("cpu x", "cpu y"), null);

const probe = [
  "===CPU1===", "cpu  100 0 100 800 0 0 0 0", "===CPU2===", "cpu  150 0 150 900 0 0 0 0", "===NPROC===", "4",
  "===MEM===", "               total        used        free      shared  buff/cache   available",
  "Mem:      8000000000  3000000000  1000000000      1000  4000000000  5000000000", "Swap:              0           0           0",
  "===DISK===", "/dev/vda1 100000000000 40000000000 60000000000 40% /",
  "===PS===",
  "caddy|running|caddy:2|2B (virtual 50MB)|Up 3 days",
  "db|running|postgres:16|1MB (virtual 400MB)|Up 3 days",
  "old-job|exited|alpine:3|0B (virtual 7MB)|Exited (0) 2 days ago",
  "embeddings-api|exited|emb:1|0B (virtual 2GB)|Exited (0) 1 hour ago",
  "===STATS===", "caddy|0.50%|20MiB / 1GiB", "db|12.25%|1.5GiB / 4GiB",
  "===MNT===", "/caddy|", "/db|pgdata,", "/old-job|", "/embeddings-api|",
  "===VOL===", "Local Volumes space usage:", "", "VOLUME NAME   LINKS   SIZE", "pgdata   1   2.5GB", "",
  "===END===",
].join("\n");

const vm = parseProbe("oci-apps", "oci-apps", probe, new Set(["embeddings-api"]), "stopped (on-demand)");
assert.equal(vm.reachable, true);
assert.equal(vm.cpu_pct, 50);
assert.equal(vm.cpu_cores, 4);
assert.equal(vm.mem_total_bytes, 8e9); assert.equal(vm.mem_used_bytes, 3e9);
assert.equal(vm.disk_total_bytes, 1e11); assert.equal(vm.disk_used_bytes, 4e10);
assert.equal(vm.containers.length, 4);
const by = Object.fromEntries(vm.containers.map((c) => [c.name, c]));
assert.equal(by.db.run, "running");
assert.equal(by.db.cpu_pct, 12.25);
assert.equal(by.db.mem_bytes, 1.5 * 1024 ** 3);
assert.equal(by.db.mem_limit_bytes, 4 * 1024 ** 3);
assert.equal(by.db.writable_bytes, 1e6);
assert.equal(by.db.image_bytes, 399e6);
assert.equal(by.db.volume_bytes, 2.5e9, "the named volume's size is the container's data");
assert.equal(by.caddy.volume_bytes, 0, "no volume mounted is 0 bytes of volume, a real zero");
// idle containers: state words, and no memory / CPU invented
assert.equal(by["old-job"].run, "idle");
assert.equal(by["old-job"].state, "exited");
assert.equal(by["old-job"].mem_bytes, null);
assert.equal(by["old-job"].cpu_pct, null);
assert.equal(by["embeddings-api"].state, "stopped (on-demand)");
assert.equal(by["embeddings-api"].run, "idle");

// a probe that lost its blocks yields nulls, never zeros
const bare = parseProbe("x", "x", "===PS===\nweb|running|nginx|1B (virtual 2B)|Up 1s\n===STATS===\n===MNT===\n===VOL===\n===END===", new Set(), "s");
assert.equal(bare.cpu_pct, null); assert.equal(bare.mem_total_bytes, null); assert.equal(bare.disk_total_bytes, null);
assert.equal(bare.containers[0].cpu_pct, null);
assert.equal(bare.containers[0].mem_bytes, null);
assert.match(bare.containers[0].note ?? "", /no row/);
assert.equal(bare.containers[0].volume_bytes, null, "an unmapped mount list is unknown");

const down = unreachable("v", "v", "ssh: timeout");
assert.equal(down.reachable, false); assert.equal(down.error, "ssh: timeout"); assert.deepEqual(down.containers, []);
assert.ok(PROBE_CMD.includes("docker stats --no-stream") && PROBE_CMD.includes("===END==="));
assert.ok(/timeout \d+ docker system df -v/.test(PROBE_CMD), "#2178 the volume sizing is time-bounded: an unbounded docker system df -v outlasts the 25 s probe on oci-mail");
assert.equal(block("===A===\nx\n===B===", "A", "B"), "x");
console.log("PASS fleet-resources");
