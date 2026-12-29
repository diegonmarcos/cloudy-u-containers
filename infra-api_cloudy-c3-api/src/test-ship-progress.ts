// #2137 GET /ship/progress: the Ship log parser, the job/run states and the feed, on recorded-shape fixtures. Every state the
// Cloud C3 Stores pages show (queued, building, pushed, pulling, recreating, healthy, failed, refused) comes from a line the engine
// really writes; each rule has a negative case. No network, no server.
// Usage: node test-ship-progress.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { jobKind, jobState, jobView, parseShipLog, parseTs, vmRunState, lastSuccessfulBuilds, lastDeploys } from "./code/shared/libs/ship-progress.ts";
import { isAllowed } from "./code/shared/libs/auth-decision.ts";
import { loadShipProgress, resetFeedCache } from "./code/shared/libs/ship-progress-feed.ts";
import { shipReaders } from "./code/shared/libs/ship-readers.ts";

let n = 0;
const t = (name: string, fn: () => void | Promise<void>) => Promise.resolve(fn()).then(() => { n++; console.log(`ok - ${name}`); });
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

const BUILD_LOG = [
  "2026-12-16T01:00:00.1000000Z Ship → oci-apps (4 services, max 2 parallel)",
  "2026-12-16T01:00:05.0000000Z [svc-a] ── Ship: svc-a (infra-api_svc-a) [ship-build] ──",
  "2026-12-16T01:00:06.0000000Z [svc-b] ── Ship: svc-b (infra-api_svc-b) [ship-build] ──",
  "2026-12-16T01:00:30.0000000Z [svc-a] OK svc-a",
  "2026-12-16T01:00:31.0000000Z [svc-b] error: cannot find module x",
  "2026-12-16T01:00:32.0000000Z [svc-b] FAIL svc-b (exit 1)",
  "2026-12-16T01:00:40.0000000Z [svc-c] ── Ship: svc-c (infra-api_svc-c) [ship-build] ──",
  "2026-12-16T01:00:41.0000000Z [svc-d] SKIP svc-d (unchanged)",
].join("\n");

const DEPLOY_LOG = [
  "2026-12-16T02:00:00.0000000Z Ship → oci-apps (3 services, max 3 parallel)",
  "2026-12-16T02:00:01.0000000Z disk headroom: oci-apps has 41 GB free (>= 5 GB)",
  "2026-12-16T02:00:02.0000000Z [a] ── Ship: a (dir-a) [redeploy] ──",
  "2026-12-16T02:00:03.0000000Z [b] ── Ship: b (dir-b) [redeploy] ──",
  "2026-12-16T02:00:04.0000000Z [c] ── Ship: c (dir-c) [redeploy] ──",
  "2026-12-16T02:00:10.0000000Z [a]  Container a  Pulling",
  "2026-12-16T02:00:12.0000000Z [b]  Container b  Pulling",
  "2026-12-16T02:00:13.0000000Z [b]  Container b  Recreate",
  "2026-12-16T02:00:20.0000000Z [c] Declared containers live: c",
  "2026-12-16T02:00:21.0000000Z [c] OK c",
].join("\n");

const REFUSED_LOG = [
  "2026-12-16T03:00:00.0000000Z Ship → oci-mail (2 services, max 2 parallel)",
  "2026-12-16T03:00:01.0000000Z disk headroom: oci-mail has 3 GB free (< 5 GB) -- pruning dangling images",
  "2026-12-16T03:00:09.0000000Z disk headroom: oci-mail has only 4 GB free after the prune (< 5 GB). Refusing to deploy before touching any container -- free space on oci-mail",
].join("\n");

const CONSENT_LOG = "2026-12-16T04:00:00.0000000Z ##[error]home-manager deploy of oci-analytics REFUSED (#2025): 2 unconsented b_infra commit(s) since the deployed revision abc123. Ship it with workflow_dispatch vm=oci-analytics confirm_fleet_deploy=true";

await t("time and job names", () => {
  assert.equal(parseTs("2026-12-16T01:00:05.0000000Z"), Date.UTC(2026, 11, 16, 1, 0, 5) / 1000);
  assert.equal(parseTs(null), null);
  assert.deepEqual(jobKind("Build → oci-apps"), { kind: "build", vm: "oci-apps" });
  assert.deepEqual(jobKind("Deploy -> oci-mail"), { kind: "deploy", vm: "oci-mail" });
  assert.equal(jobKind("Detect changes"), null);
});

await t("build log: pushed, failed with its error lines, skipped, building, and the services still waiting for a slot", () => {
  const p = parseShipLog(BUILD_LOG);
  assert.deepEqual(p.banner, { vm: "oci-apps", total: 4, parallel: 2 });
  const by = Object.fromEntries(p.services.map((s) => [s.name, s]));
  assert.equal(by["svc-a"].phase, "pushed"); assert.equal(by["svc-a"].runS, 25); assert.equal(by["svc-a"].slotWaitS, 5);
  assert.equal(by["svc-b"].phase, "failed"); assert.equal(by["svc-b"].reason, "exit 1");
  assert.deepEqual(by["svc-b"].errorLines, ["error: cannot find module x"]);
  assert.equal(by["svc-c"].phase, "building"); assert.equal(by["svc-c"].endedAt, null);
  assert.equal(by["svc-d"].phase, "skipped"); assert.equal(by["svc-d"].reason, "unchanged");
  assert.equal(p.pending, 0);
  assert.equal(parseShipLog(BUILD_LOG.split("\n").slice(0, 3).join("\n")).pending, 2, "4 in the banner, 2 started, 2 waiting for a slot");
});

await t("deploy log: pulling, recreating, healthy are what the log shows, the disk gate reading is kept", () => {
  const p = parseShipLog(DEPLOY_LOG);
  const by = Object.fromEntries(p.services.map((s) => [s.name, s]));
  assert.equal(by.a.phase, "pulling"); assert.equal(by.b.phase, "recreating"); assert.equal(by.c.phase, "healthy");
  assert.equal(by.c.runS, 17);
  assert.deepEqual(p.diskGate && { vm: p.diskGate.vm, freeGb: p.diskGate.freeGb, minGb: p.diskGate.minGb, ok: p.diskGate.ok }, { vm: "oci-apps", freeGb: 41, minGb: 5, ok: true });
  assert.equal(p.refusals.length, 0);
});

await t("refusals are states with their reason: disk headroom and the consent gate", () => {
  const d = parseShipLog(REFUSED_LOG);
  assert.equal(d.refusals.length, 1); assert.equal(d.refusals[0].kind, "disk-headroom");
  assert.equal(d.refusals[0].freeGb, 4); assert.equal(d.refusals[0].minGb, 5); assert.equal(d.refusals[0].vm, "oci-mail");
  assert.match(d.refusals[0].reason, /before any container was touched/);
  assert.equal(d.diskGate?.ok, false);
  const c = parseShipLog(CONSENT_LOG);
  assert.equal(c.refusals[0].kind, "consent"); assert.equal(c.refusals[0].vm, "oci-analytics");
  assert.match(c.refusals[0].reason, /^consent gate: 2 unconsented/);
  assert.equal(parseShipLog("2026-12-16T05:00:00Z ##[warning]auth plane held out of this Ship (#1886): a b -- ships only by dispatch").refusals[0].kind, "auth-held");
});

await t("a refusal stops the services that had not finished: refused, never pending or healthy", () => {
  const p = parseShipLog([DEPLOY_LOG.split("\n").slice(0, 6).join("\n"), REFUSED_LOG.split("\n")[2]].join("\n"));
  assert.ok(p.refusals.some((r) => r.kind === "disk-headroom"));
  assert.equal(p.services.find((s) => s.name === "a")?.phase, "refused");
});

await t("job state is GitHub's own status and conclusion; queued and run time are measured separately", () => {
  assert.equal(jobState({ status: "queued", conclusion: null }), "queued");
  assert.equal(jobState({ status: "in_progress", conclusion: null }), "running");
  assert.equal(jobState({ status: "completed", conclusion: "success" }), "success");
  assert.equal(jobState({ status: "completed", conclusion: "failure" }), "failure");
  assert.equal(jobState({ status: "completed", conclusion: "skipped" }), "skipped");
  const now = Date.UTC(2026, 11, 16, 1, 10, 0) / 1000;
  const v = jobView({ id: 1, name: "Build → oci-apps", status: "completed", conclusion: "success", created_at: "2026-12-16T01:00:00Z", started_at: "2026-12-16T01:01:30Z", completed_at: "2026-12-16T01:06:30Z", steps: [] }, null, now)!;
  assert.equal(v.queuedS, 90); assert.equal(v.runS, 300); assert.equal(v.runner, "", "no runner reported is empty, never a guess");
  assert.equal(jobView({ id: 4, name: "Deploy → oci-apps", status: "in_progress", conclusion: null, runner_name: "oci-apps-selfhost", steps: [] }, null, now)!.runner, "oci-apps-selfhost");
  const q = jobView({ id: 2, name: "Build → oci-mail", status: "queued", conclusion: null, created_at: "2026-12-16T01:09:00Z", steps: [] }, null, now)!;
  assert.equal(q.state, "queued"); assert.equal(q.queuedS, 60, "a job still waiting reports its wait so far");
  const r = jobView({ id: 3, name: "Deploy → oci-mail", status: "in_progress", conclusion: null, created_at: "2026-12-16T01:00:00Z", started_at: "2026-12-16T01:05:00Z",
    steps: [{ number: 1, name: "Set up", status: "completed", conclusion: "success" }, { number: 2, name: "Ship via cloud-builder", status: "in_progress", conclusion: null }] }, null, now)!;
  assert.equal(r.stepNow, "step 2/2 - Ship via cloud-builder"); assert.equal(r.runS, 300);
});

await t("per-VM verdict: refused and waiting-for-build are states of their own", () => {
  const J = (kind: "build" | "deploy", state: string, log: any = null) => ({ kind, state, log }) as any;
  assert.equal(vmRunState(J("build", "queued"), undefined), "queued");
  assert.equal(vmRunState(J("build", "running"), undefined), "building");
  assert.equal(vmRunState(J("build", "success"), J("deploy", "running")), "deploying");
  assert.equal(vmRunState(J("build", "success"), J("deploy", "success")), "deployed");
  assert.equal(vmRunState(J("build", "failure"), J("deploy", "skipped")), "failed");
  assert.equal(vmRunState(J("build", "success"), J("deploy", "failure", parseShipLog(REFUSED_LOG))), "refused");
  assert.equal(vmRunState(undefined, undefined), "not-targeted");
});

await t("the feed: last successful build per service, deployed sha vs main, disk gate, completed logs read once", async () => {
  resetFeedCache();
  let logReads = 0;
  const run = { id: 77, run_number: 40, display_title: "ship it", status: "completed", conclusion: "success", event: "push", head_sha: "aaa", created_at: "2026-12-16T00:59:00Z", run_started_at: "2026-12-16T01:00:00Z", updated_at: "2026-12-16T02:10:00Z", html_url: "https://github.com/x/y/actions/runs/77" };
  const jobs = [
    { id: 11, name: "Detect changes", status: "completed", conclusion: "success", steps: [] },
    { id: 12, name: "Build → oci-apps", status: "completed", conclusion: "success", created_at: "2026-12-16T01:00:00Z", started_at: "2026-12-16T01:00:02Z", completed_at: "2026-12-16T01:02:00Z", steps: [] },
    { id: 13, name: "Deploy → oci-apps", status: "completed", conclusion: "success", created_at: "2026-12-16T02:00:00Z", started_at: "2026-12-16T02:00:00Z", completed_at: "2026-12-16T02:01:00Z", steps: [] },
  ];
  const rd = {
    json: async (p: string) => {
      if (p.includes("/runs?per_page")) return { workflow_runs: [run] };
      if (p.endsWith("/commits/main")) return { sha: "bbb" };
      if (p.includes("/runs/77/jobs")) return { jobs };
      if (p.includes("/compare/aaa...bbb")) return { ahead_by: 3 };
      throw new Error("unexpected " + p);
    },
    text: async (p: string) => { logReads++; return p.includes("/jobs/12/") ? BUILD_LOG : DEPLOY_LOG; },
  };
  const o = { repo: "x/y", workflow: "ship.yml", limit: 3, nowS: 2_000_000_000, diskByVm: { "oci-apps": "61%" } };
  const a: any = await loadShipProgress(rd, o);
  assert.equal(a.lastBuilds["svc-a"].runNumber, 40); assert.equal(a.lastBuilds["svc-a"].runS, 25);
  assert.equal(a.lastBuilds["svc-b"], undefined, "a failed build is never a last SUCCESSFUL build");
  assert.equal(a.vms["oci-apps"].behindMain, 3); assert.equal(a.vms["oci-apps"].deployedSha, "aaa");
  assert.equal(a.vms["oci-apps"].gate.freeGb, 41); assert.equal(a.vms["oci-apps"].diskPercent, "61%");
  assert.equal(a.runs[0].vms["oci-apps"], "deployed");
  assert.equal(a.runs[0].jobs.length, 2, "only Build and Deploy jobs are views");
  await loadShipProgress(rd, o);
  assert.equal(logReads, 2, "a completed job's log is parsed once and kept");
});

await t("wiring read from source: the route is registered and reads ONE allowlisted workflow with the existing token", () => {
  assert.match(src("./code/api/app.ts"), /registerShipProgressRoutes/);
  const r = src("./code/api/routes/shipProgress.ts");
  assert.match(r, /"\/ship\/progress"/); assert.match(r, /process\.env\.GITHUB_TOKEN/);
  assert.doesNotMatch(r, /method:\s*"(POST|PUT|PATCH|DELETE)"/, "read-only");
  assert.doesNotMatch(r, /GITHUB_TOKEN_/, "no new token");
  assert.doesNotMatch(r, /code\(501\)/, "no token is never a refusal: the public repo is read anonymously");
});

await t("#2137 mesh trust: /ship/progress and the routes the C3 app calls answer on the mesh with no bearer; the public route stays gated", () => {
  for (const url of ["/ship/progress", "/ship/progress?limit=6", "/fleet/resources", "/ai/usage"]) {
    for (const ip of ["10.1.0.1", "::ffff:10.1.0.1", "10.0.0.6", "fd0c:1d01::5"]) assert.equal(isAllowed(url, ip, {}), true, `${url} from ${ip}`);
    assert.equal(isAllowed(url, "203.0.113.9", {}), false, `${url} from the public internet without Caddy auth`);
    assert.equal(isAllowed(url, "203.0.113.9", { "x-auth-user": "u" }), true);
  }
});

await t("ghHeaders: bearer only when a token exists (read from source)", () => {
  assert.match(src("./code/api/routes/shipProgress.ts"), /\.\.\.\(token \? \{ authorization: `Bearer \$\{token\}` \} : \{\}\)/);
});


await t("ship readers: git-proxy first, GitHub only for what it lacks or when it fails", async () => {
  const R = "o/r", asked: string[] = [];
  const reply = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  let proxyUp = true;
  const rd = shipReaders(
    async (p) => { asked.push("proxy " + p); if (!proxyUp) throw new Error("unreachable");
      return p.includes("/commits") ? reply({ commits: [{ sha: "abc" }] }) : p.endsWith("/logs") ? reply("LOG") : p.includes("/jobs") ? reply({ jobs: [{ id: 2 }] }) : reply({ runs: [{ id: 1, started_at: "2026-12-22T00:00:00Z" }] }); },
    async (p) => { asked.push("github " + p); return reply({ direct: true }); });
  const runs = await rd.json(`/repos/${R}/actions/workflows/ship.yml/runs?per_page=6`);
  assert.equal(runs.workflow_runs[0].run_started_at, "2026-12-22T00:00:00Z");
  assert.equal((await rd.json(`/repos/${R}/commits/main`)).sha, "abc");
  assert.equal((await rd.json(`/repos/${R}/actions/runs/1/jobs?per_page=100`)).jobs[0].id, 2);
  assert.equal(await rd.text(`/repos/${R}/actions/jobs/2/logs`), "LOG");
  assert.deepEqual(asked, [`proxy /repos/${R}/runs?workflow=ship.yml&per_page=6`, `proxy /repos/${R}/commits?per_page=1`, `proxy /repos/${R}/runs/1/jobs`, `proxy /repos/${R}/jobs/2/logs`]);
  asked.length = 0;
  assert.deepEqual(await rd.json(`/repos/${R}/compare/a...b`), { direct: true });
  proxyUp = false;
  assert.deepEqual(await rd.json(`/repos/${R}/commits/main`), { direct: true });
  assert.deepEqual(asked, [`github /repos/${R}/compare/a...b`, `proxy /repos/${R}/commits?per_page=1`, `github /repos/${R}/commits/main`]);
});
console.log(`PASS ${n} checks`);
