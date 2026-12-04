// #1977 C3 API health gaps per SERVICE (container): the poller reads `docker inspect` per VM and stores one service_events row per
// CHANGE (first seen, state change, restart, OOM kill, gone); /v2/health/services/{history,uptime,restarts} serve per-service
// history, time-weighted uptime and the restart/OOM history. Pure functions are run; the wiring is read from source.
// No network, no server, no sqlite.
// Usage: node test-service-events.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  INSPECT_CMD, INSPECT_FORMAT, applyEvents, diffServiceStates, keyOf, parseDockerInspect, restartHistory, serviceUptime, stateFromEvent,
  type ServiceEvent, type ServiceState,
} from "./code/shared/libs/service-events.ts";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

const INSPECT = `/c3-api|running|0|false|2026-12-04T05:00:00.1Z|0001-01-01T00:00:00Z|0
/maddy|restarting|7|true|2026-12-04T05:10:00Z|2026-12-04T05:09:58Z|137
/old-job|exited|0|false|2026-12-01T00:00:00Z|2026-12-01T00:05:00Z|1
/fresh|created|0|false|0001-01-01T00:00:00Z|0001-01-01T00:00:00Z|0
garbage line
/six-fields|running|0|false|2026-12-04T05:00:00Z|0001-01-01T00:00:00Z
/bad-count|running|x|false|a|b|0
/bad-oom|running|0|maybe|a|b|0
`;

const st = (name: string, state: string, restartCount = 0, oomKilled = false, startedAt = "2026-12-04T05:00:00Z", vm = "oci-apps"): ServiceState =>
  ({ vm, name, state, restartCount, oomKilled, startedAt, finishedAt: "", exitCode: 0 });
const known = (...s: ServiceState[]) => new Map(s.map((x) => [keyOf(x.vm, x.name), x]));

t("docker inspect lines -> states; the zero time is empty, malformed lines are skipped, never guessed", () => {
  const s = parseDockerInspect("oci-apps", INSPECT);
  assert.deepEqual(s.map((x) => x.name), ["c3-api", "maddy", "old-job", "fresh"]);
  assert.deepEqual([s[3].state, s[3].startedAt, s[3].finishedAt], ["created", "", ""], "a never started container has no start time");
  assert.deepEqual(s[0], { vm: "oci-apps", name: "c3-api", state: "running", restartCount: 0, oomKilled: false, startedAt: "2026-12-04T05:00:00.1Z", finishedAt: "", exitCode: 0 });
  assert.equal(s[1].restartCount, 7); assert.equal(s[1].oomKilled, true); assert.equal(s[1].exitCode, 137);
  assert.deepEqual(parseDockerInspect("x", ""), []);
  assert.deepEqual(parseDockerInspect("x", null), []);
});

t("the inspect command asks for exactly the seven fields the parser reads, and never fails the batched probe", () => {
  assert.equal(INSPECT_FORMAT.split("|").length, 7);
  assert.ok(INSPECT_CMD.includes(INSPECT_FORMAT));
  assert.ok(INSPECT_CMD.includes("xargs -r"), "no container must not run a bare docker inspect");
  assert.ok(INSPECT_CMD.trim().endsWith("|| true)"), "a docker failure must not fail the && chain");
});

t("first tick: every container is first seen; an unchanged tick records nothing", () => {
  const cur = [st("c3-api", "running"), st("maddy", "running")];
  const e1 = diffServiceStates(new Map(), "oci-apps", cur, "T1");
  assert.deepEqual(e1.map((e) => `${e.kind}:${e.name}`), ["seen:c3-api", "seen:maddy"]);
  assert.deepEqual(diffServiceStates(known(...cur), "oci-apps", cur, "T2"), []);
});

t("a restart (count up, or a new start time), an OOM kill and a state change are each one event", () => {
  const prev = known(st("c3-api", "running"), st("maddy", "running", 2), st("web", "running"));
  const cur = [st("c3-api", "running", 0, false, "2026-12-04T06:00:00Z"), st("maddy", "restarting", 3, true), st("web", "exited")];
  const e = diffServiceStates(prev, "oci-apps", cur, "T");
  assert.deepEqual(e.map((x) => `${x.kind}:${x.name}`), ["restart:c3-api", "restart:maddy", "oom:maddy", "state:maddy", "state:web"]);
  assert.equal(e.find((x) => x.kind === "restart" && x.name === "maddy")!.detail, "restart count 2 -> 3");
  assert.equal(e.find((x) => x.kind === "state" && x.name === "web")!.detail, "running -> exited");
  assert.equal(e.find((x) => x.kind === "oom")!.oom_killed, true);
});

t("an OOM flag that stays set on the same start is not counted again", () => {
  const p = st("maddy", "running", 3, true);
  assert.deepEqual(diffServiceStates(known(p), "oci-apps", [st("maddy", "running", 3, true)], "T"), []);
});

t("gone: only for the VM of this tick, once, and never from an empty listing", () => {
  const prev = known(st("a", "running"), st("b", "running"), st("z", "running", 0, false, "x", "gcp-proxy"));
  const e = diffServiceStates(prev, "oci-apps", [st("a", "running")], "T");
  assert.deepEqual(e.map((x) => `${x.kind}:${x.vm}/${x.name}:${x.state}`), ["gone:oci-apps/b:gone"]);
  // an empty listing (docker not answering) is not every container gone
  assert.deepEqual(diffServiceStates(prev, "oci-apps", [], "T"), []);
  // after applying, b is known as gone and is not reported again
  const k = new Map(prev); applyEvents(k, [st("a", "running")], e);
  assert.equal(k.get(keyOf("oci-apps", "b"))!.state, "gone");
  assert.deepEqual(diffServiceStates(k, "oci-apps", [st("a", "running")], "T2"), []);
  // a gone container that comes back is a state change, not a new first seen
  assert.deepEqual(diffServiceStates(k, "oci-apps", [st("a", "running"), st("b", "running")], "T3").map((x) => `${x.kind}:${x.name}`), ["state:b"]);
});

t("the poller's memory is seeded from the newest stored event (an API restart is not first seen)", () => {
  const e: ServiceEvent = { ts: "T", vm: "oci-apps", name: "maddy", kind: "restart", state: "running", restart_count: 3, oom_killed: true, started_at: "S", exit_code: 137, detail: "" };
  const s = stateFromEvent(e);
  assert.deepEqual([s.vm, s.name, s.state, s.restartCount, s.oomKilled, s.startedAt], ["oci-apps", "maddy", "running", 3, true, "S"]);
  assert.deepEqual(diffServiceStates(known(s), "oci-apps", [{ ...s }], "T2"), []);
});

const E = (ts: string, name: string, kind: ServiceEvent["kind"], state: string): ServiceEvent =>
  ({ ts, vm: "oci-apps", name, kind, state, restart_count: 0, oom_killed: kind === "oom", started_at: null, exit_code: null, detail: "" });

t("uptime is time-weighted over the observed part of the window, with restarts and OOM kills counted inside it", () => {
  const from = "2026-12-04T00:00:00Z", to = "2026-12-04T10:00:00Z";
  const u = serviceUptime([
    E("2026-12-03T00:00:00Z", "a", "seen", "running"),           // state at the window start: running
    E("2026-12-04T02:00:00Z", "a", "state", "exited"),            // down 02:00 -> 03:00
    E("2026-12-04T03:00:00Z", "a", "restart", "running"),
    E("2026-12-04T03:00:00Z", "a", "state", "running"),
    E("2026-12-04T05:00:00Z", "b", "seen", "running"),             // only observed from 05:00
    E("2026-12-04T09:00:00Z", "b", "oom", "restarting"),           // down 09:00 -> 10:00
  ], from, to);
  assert.deepEqual(u.map((x) => [x.name, x.uptime_pct, x.observed_s, x.running_s, x.restarts, x.ooms, x.state]), [
    ["a", 90, 36000, 32400, 1, 0, "running"],
    ["b", 80, 18000, 14400, 0, 1, "restarting"],
  ]);
  assert.deepEqual(serviceUptime([], from, to), []);
  // an event after the window does not count, an event before it only gives the starting state
  const v = serviceUptime([E("2026-12-01T00:00:00Z", "c", "restart", "running"), E("2026-12-05T00:00:00Z", "c", "oom", "exited")], from, to)[0];
  assert.deepEqual([v.uptime_pct, v.restarts, v.ooms], [100, 0, 0]);
});

t("restart history keeps restart and OOM events only, newest first", () => {
  const h = restartHistory([E("1", "a", "restart", "running"), E("3", "a", "state", "exited"), E("2", "b", "oom", "exited"), E("0", "c", "seen", "running")]);
  assert.deepEqual(h.map((x) => `${x.ts}:${x.kind}`), ["2:oom", "1:restart"]);
});

t("wiring: the poller asks for the block, ends the memory block before it, diffs only a reachable VM and never fails the tick", () => {
  const p = src("./code/shared/libs/poller.ts");
  assert.ok(p.includes("`echo '===PS===' && ${INSPECT_CMD}`"));
  assert.ok(p.includes('extractBlock(result.stdout, "===MEM===", "===PS===")'), "the memory block must stop at the service block");
  assert.ok(p.includes('if (result.stdout.includes("===PS===")) safeServiceEvents('));
  const unreachable = p.slice(p.indexOf("if (!result.ok"), p.indexOf("const statsBlock"));
  assert.ok(!unreachable.includes("safeServiceEvents"), "an unreachable VM must not be diffed (every container would read as gone)");
  assert.match(p, /if \(!_servicesSeeded\) \{[\s\S]*?getLatestServiceEvents\(\)[\s\S]*?_servicesSeeded = true;/, "seeded once, not every tick");
  assert.match(p, /function safeServiceEvents[\s\S]*?try \{[\s\S]*?getLatestServiceEvents\(\)[\s\S]*?recordServiceEvents\(events\)[\s\S]*?\} catch/);
});

t("wiring: the table, its prune (newest event per container kept) and the three routes", () => {
  const d = src("./code/shared/libs/db.ts");
  assert.ok(d.includes("CREATE TABLE IF NOT EXISTS service_events ("));
  assert.ok(d.includes("DELETE FROM service_events WHERE ts < ? AND id NOT IN (SELECT MAX(id) FROM service_events GROUP BY vm, name)"));
  assert.ok(d.includes("serviceEventsDeleted: se.changes"));
  const o = src("./code/api/routes/observability.ts");
  for (const r of ["/v2/health/services/history", "/v2/health/services/uptime", "/v2/health/services/restarts"]) assert.ok(o.includes(`app.get("${r}"`), r);
  assert.ok(o.includes("getLatestServiceEvents(from, vm, q.name)"), "uptime needs the state at the window start");
  assert.ok(o.includes('kinds: ["restart", "oom"]'));
  // add-only: the per-VM routes of the first #1977 increment are still there
  for (const r of ["/v2/health/history", "/v2/health/uptime", "/v2/health/latency", "/v2/health/memory", "/v2/health/snapshot"]) assert.ok(o.includes(`app.get("${r}"`), r);
});

console.log(`\n${n} passed`);
