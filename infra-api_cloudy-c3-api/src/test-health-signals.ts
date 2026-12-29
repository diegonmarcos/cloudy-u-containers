// #2248 edge status codes, device targets, DAG and runner events: recorded shapes become real figures; an unread source stays unread.
import assert from "node:assert";
import { edgeCmd, parseEdge, deviceTargets, dagEvents, runnerEvents, CADDY_LOG } from "./code/shared/libs/health-signals.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// the real command against a recorded log, with a stand-in for `docker exec caddy`
const dir = mkdtempSync(join(tmpdir(), "edge-"));
const now = Date.now() / 1000;
const line = (ts: number, host: string, status: number) =>
  JSON.stringify({ level: "info", ts, logger: "http.log.access", msg: "handled request", request: { host, headers: { Host: [host] } }, duration: 0.1, status });
writeFileSync(join(dir, "log"), [line(now - 5000, "old.example", 500), line(now - 10, "a.example", 200), line(now - 9, "a.example", 502), line(now - 8, "b.example", 404), line(now - 7, "b.example", 0)].join("\n") + "\n");
writeFileSync(join(dir, "docker"), `#!/bin/sh\nshift 2\nfor a; do shift; case "$a" in ${CADDY_LOG}) a="${join(dir, "log")}";; esac; set -- "$@" "$a"; done\nexec "$@"\n`);
chmodSync(join(dir, "docker"), 0o755);
const out = execFileSync("bash", ["-c", edgeCmd()], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).toString();
const e = parseEdge(out)!;
assert.deepEqual([e.total, e.s2xx, e.s4xx, e.s5xx], [3, 1, 1, 1], "only the window, and status 0 is no status");
assert.equal(e.hosts[0].host, "a.example", "the failing host first");
assert.equal(parseEdge("C a.example 2 4\n"), null, "a cut read is unread, not a quiet edge");
assert.equal(parseEdge("END\n")!.total, 0);

const mp = { peers: [
  { id: "phone", class: "device", status: "active", meshes: { wg0: { ip4: "10.0.0.10" } } },
  { id: "old", class: "device", status: "retired", meshes: { wg0: { ip4: "10.0.0.99" } } },
  { id: "vm", class: "vm", status: "active", meshes: { wg0: { ip4: "10.0.0.6" } } },
  { id: "public", class: "device", status: "active", meshes: { "wg-public": { ip4: "10.1.0.11" } } },
] };
assert.deepEqual(deviceTargets(mp).map((d) => d.to + " " + d.ip), ["phone 10.0.0.10", "public 10.1.0.11"]);
assert.deepEqual(deviceTargets(undefined), []);

const dags = dagEvents({ dagRuns: [
  { name: "quick", statusLabel: "succeeded", startedAt: "2026-12-29T10:00:00Z", finishedAt: "2026-12-29T10:00:02Z" },
  { name: "slow", statusLabel: "succeeded", startedAt: "2026-12-29T10:00:00Z", finishedAt: "2026-12-29T10:05:00Z" },
  { name: "red", statusLabel: "failed", startedAt: "2026-12-29T10:00:00Z", finishedAt: "2026-12-29T10:00:01Z" },
  { name: "never", statusLabel: "queued" },
] });
assert.deepEqual(dags.map((d) => d.detail.target), ["slow", "red"]);

const runs = runnerEvents({ runs: [{ number: 7, jobs: [
  { kind: "build", vm: "oci-mail", name: "Build → oci-mail", runner: "GitHub Actions 1", state: "success", startedAt: 1798573093, runS: 30, url: "u" },
  { kind: "deploy", vm: "oci-apps", name: "Deploy → oci-apps", runner: "oci-apps-selfhost", state: "running", startedAt: 1798573200, runS: null, url: "u" },
  { kind: "deploy", vm: "oci-apps", name: "Deploy → oci-apps", runner: "", state: "queued", startedAt: null },
] }] });
assert.deepEqual(runs.map((r) => r.detail.vm), ["github", "oci-apps"]);
console.log("health-signals: ok");
