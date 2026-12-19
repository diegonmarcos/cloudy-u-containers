// #2208 contract test of the deploy history source: Ship runs -> deploy events (ship-ingest.ts), the route wiring, the poller hook. No network.
//  P  parsing: deploy jobs and per-service results of a recorded log shape (FAIL wins, Done = success)
//  E  eventsOfRun: job row + service rows + the run marker (last), timestamps = the finish time, unix-free ISO
//  I  ingestShipRuns: writes once (a second pass writes nothing), skips runs already marked, one failed read never stops the others
//  W  wiring: the route, the poller tick and the live reader exist (recordDeploy had NO caller: the regression this test pins)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { deployVm, parseServiceResults, eventsOfRun, ingestShipRuns, type DeployEvent } from "./code/shared/libs/ship-ingest.ts";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log("ok   " + name); };

const LOG = [
  "2026-12-19T06:17:47.6Z [chat-mattermost]  Container mattermost-bots  Started",
  "2026-12-19T06:17:51.5Z [chat-mattermost] \x1b[0;32m[06:17:51] Done.\x1b[0m",
  "2026-12-19T06:19:27.7Z [chat-mattermost] \x1b[0;31m[06:19:27] ERROR: Step 'health' failed (exit 1)\x1b[0m",
  "2026-12-19T06:19:29.0Z [chat-mattermost] FAIL chat-mattermost (exit 1)",
  "2026-12-19T06:34:19.1Z [cloudy-c3-api] [06:34:19] Done.",
  "2026-12-19T06:34:19.9Z unrelated line [not-a-service] nothing",
].join("\n");
const run = { id: 77, status: "completed", conclusion: "failure", display_title: "containers-push", html_url: "https://gh/run/77", started_at: "2026-12-19T06:10:00Z", completed_at: "2026-12-19T06:20:00Z" };
const jobs = [
  { id: 1, name: "Build → oci-apps", status: "completed", conclusion: "success", started_at: "2026-12-19T06:10:00Z", completed_at: "2026-12-19T06:15:00Z" },
  { id: 2, name: "Deploy → oci-apps", status: "completed", conclusion: "failure", started_at: "2026-12-19T06:16:00Z", completed_at: "2026-12-19T06:19:59Z", html_url: "https://gh/job/2" },
  { id: 3, name: "Deploy gate", status: "completed", conclusion: "failure" },
];

await t("P1 only `Deploy → <vm>` jobs are deploy jobs (the gate, builds and other names are not)", () => {
  assert.equal(deployVm("Deploy → oci-apps"), "oci-apps"); assert.equal(deployVm("Deploy -> oci-mail"), "oci-mail");
  assert.equal(deployVm("Deploy gate"), null); assert.equal(deployVm("Build → oci-apps"), null); assert.equal(deployVm(undefined), null);
});
await t("P2 per-service results: FAIL wins over Done, ANSI colours are ignored, other lines are not services", () => {
  const r = parseServiceResults(LOG);
  assert.deepEqual([...r.keys()].sort(), ["chat-mattermost", "cloudy-c3-api"]);
  assert.equal(r.get("chat-mattermost")!.success, false); assert.equal(r.get("chat-mattermost")!.detail, "exit 1");
  assert.equal(r.get("cloudy-c3-api")!.success, true);
});
await t("E1 a failed Ship run gives a job row, one row per service and the run marker last, finish-time stamped", () => {
  const ev = eventsOfRun(run, jobs, new Map([[2, LOG]]));
  assert.deepEqual(ev.map((e) => e.service), ["ship:oci-apps", "chat-mattermost", "cloudy-c3-api", "ship-run"]);
  assert.ok(ev.every((e) => e.step === "run 77" && e.ts === (e.service === "ship-run" ? "2026-12-19T06:20:00Z" : "2026-12-19T06:19:59Z")));
  assert.equal(ev[0].success, false); assert.equal(ev[0].duration_ms, 3 * 60_000 + 59_000); assert.equal(ev[1].success, false); assert.equal(ev[2].success, true);
  assert.equal(ev[3].success, false); assert.equal(ev[3].duration_ms, 10 * 60_000);
});
await t("E2 a green run with no readable log still records the job row and the marker (no invented services)", () => {
  const ev = eventsOfRun({ ...run, conclusion: "success" }, [{ ...jobs[1], conclusion: "success" }], new Map());
  assert.deepEqual(ev.map((e) => [e.service, e.success]), [["ship:oci-apps", true], ["ship-run", true]]);
});
await t("E3 a run with no deploy job (nothing shipped) records only its marker", () => {
  assert.deepEqual(eventsOfRun({ ...run, conclusion: "success" }, [jobs[0]], new Map()).map((e) => e.service), ["ship-run"]);
});

function fakeDeps(over: { failJobs?: number[] } = {}) {
  const rows: DeployEvent[] = [];
  const calls: string[] = [];
  const deps = {
    json: async (p: string) => {
      calls.push(p);
      if (p.includes("/runs?workflow=ship.yml")) return { runs: [run, { ...run, id: 78, conclusion: "success" }] };
      const m = /runs\/(\d+)\/jobs/.exec(p);
      if (m) { if (over.failJobs?.includes(Number(m[1]))) throw new Error("git-proxy 502"); return { jobs: [{ ...jobs[1], id: Number(m[1]) * 10 }] }; }
      return {};
    },
    text: async (p: string) => { calls.push(p); return LOG; },
    has: (s: string, st: string) => rows.some((r) => r.service === s && r.step === st),
    put: (e: DeployEvent) => { rows.push(e); },
  };
  return { deps, rows, calls };
}
await t("I1 ingest writes the events of every unrecorded finished run, once", async () => {
  const f = fakeDeps();
  const r = await ingestShipRuns(f.deps);
  assert.equal(r.ingested, 2); assert.deepEqual(r.errors, []);
  assert.equal(f.rows.filter((e) => e.service === "ship-run").length, 2);
  assert.ok(f.rows.some((e) => e.service === "chat-mattermost" && e.step === "run 77" && !e.success));
});
await t("I2 a second pass reads no job and writes nothing (the run marker is the dedupe key)", async () => {
  const f = fakeDeps();
  await ingestShipRuns(f.deps); const rows = f.rows.length; f.calls.length = 0;
  const r = await ingestShipRuns(f.deps);
  assert.equal(r.ingested, 0); assert.equal(f.rows.length, rows); assert.ok(f.calls.every((c) => c.includes("/runs?workflow=")), "only the run list is read");
});
await t("I3 a run whose jobs cannot be read is reported, not marked, and does not stop the others", async () => {
  const f = fakeDeps({ failJobs: [77] });
  const r = await ingestShipRuns(f.deps);
  assert.equal(r.ingested, 1); assert.match(r.errors[0], /run 77: git-proxy 502/);
  assert.ok(!f.rows.some((e) => e.service === "ship-run" && e.step === "run 77"), "retried on the next pass");
  assert.ok(f.rows.some((e) => e.service === "ship-run" && e.step === "run 78"));
});
await t("I4 maxRuns bounds one pass", async () => {
  const f = fakeDeps(); const r = await ingestShipRuns(f.deps, { maxRuns: 1 });
  assert.equal(r.ingested, 1);
});
const poller = readFileSync(join(here, "code/shared/libs/poller.ts"), "utf8");
const obs = readFileSync(join(here, "code/api/routes/observability.ts"), "utf8");
const live = readFileSync(join(here, "code/shared/libs/ship-ingest-live.ts"), "utf8");
const db = readFileSync(join(here, "code/shared/libs/db.ts"), "latin1");
await t("W1 the poller tick runs the ingest, GET /db/deploy/history?ingest=1 triggers it (a hierarchy-owned route: c3-hierarchy.json is pinned), /db/deploy/history reads deploy_log", () => {
  assert.match(poller, /runShipIngest\(/); assert.match(poller, /SHIP_INGEST_EVERY_N_TICKS/);
  assert.match(obs, /ingest === "1"[\s\S]{0,80}runShipIngest/); assert.match(obs, /"\/db\/deploy\/history"/);
});
await t("W2 the live reader dials git-proxy-api over the mesh with no credential and writes through recordDeployAt", () => {
  assert.match(live, /cloudy-drive-git-proxy-api\.mesh\.diegonmarcos\.com:8123/); assert.ok(!/authorization|bearer|token/i.test(live), "no credential here: the proxy holds it");
  assert.match(live, /recordDeployAt/); assert.match(db, /export function recordDeployAt/); assert.match(db, /export function hasDeploy/);
});
console.log(`PASS ${n} checks`);
