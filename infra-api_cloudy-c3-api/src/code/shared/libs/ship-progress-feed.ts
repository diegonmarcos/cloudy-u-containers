// #2137 The feed behind GET /ship/progress: reads the Ship workflow's runs, jobs and job logs through two injected readers
// (the route supplies the real GitHub REST ones, the test a recorded fixture) and shapes the answer the Cloud C3 Stores
// pages draw. Completed jobs are immutable, so their parsed log is cached by job id; a job still running is re-read each call.
import {
  jobView, lastDeploys, lastDiskGates, lastSuccessfulBuilds, parseShipLog, vmRunState,
  type GhJob, type GhRun, type JobView, type ParsedLog,
} from "./ship-progress.ts";

export interface Readers {
  json(path: string): Promise<any>;
  text(path: string): Promise<string>;
}

export interface FeedOpts { repo: string; workflow: string; limit: number; nowS: number; diskByVm?: Record<string, string | null>; logJobsMax?: number }

const done = new Map<number, ParsedLog>();   // completed job id -> parsed log (immutable once the job ends)
const DONE_MAX = 400;

export function resetFeedCache() { done.clear(); }

async function logOf(rd: Readers, repo: string, j: GhJob): Promise<ParsedLog | null> {
  const finished = j.status === "completed";
  if (finished && done.has(j.id)) return done.get(j.id)!;
  if (j.status === "queued" || j.status === "waiting") return null;
  try {
    const parsed = parseShipLog(await rd.text(`/repos/${repo}/actions/jobs/${j.id}/logs`));
    if (finished) { if (done.size >= DONE_MAX) done.delete(done.keys().next().value as number); done.set(j.id, parsed); }
    return parsed;
  } catch { return null; }
}

export async function loadShipProgress(rd: Readers, o: FeedOpts) {
  const list = await rd.json(`/repos/${o.repo}/actions/workflows/${o.workflow}/runs?per_page=${o.limit}`);
  const runs: GhRun[] = (list?.workflow_runs ?? []) as GhRun[];
  const main = await rd.json(`/repos/${o.repo}/commits/main`).catch(() => null);
  const mainSha: string = main?.sha ?? "";
  const logBudget = { left: o.logJobsMax ?? 24 };
  const folded: { run: GhRun; jobs: JobView[] }[] = [];
  for (const run of runs) {
    const jl = await rd.json(`/repos/${o.repo}/actions/runs/${run.id}/jobs?per_page=100`).catch(() => ({ jobs: [] }));
    const jobs: JobView[] = [];
    for (const j of (jl.jobs ?? []) as GhJob[]) {
      const kind = /^(Build|Deploy)\s*(?:→|->)/.test(j.name);
      let log: ParsedLog | null = null;
      if (kind && (j.status !== "completed" || done.has(j.id) || logBudget.left > 0)) {
        if (!(j.status === "completed" && done.has(j.id))) logBudget.left--;
        log = await logOf(rd, o.repo, j);
      }
      const v = jobView(j, log, o.nowS);
      if (v) jobs.push(v);
    }
    folded.push({ run, jobs });
  }
  const deploys = lastDeploys(folded);
  const gates = lastDiskGates(folded);
  const vmIds = [...new Set(folded.flatMap((f) => f.jobs.map((j) => j.vm)))].sort();
  const vms: Record<string, unknown> = {};
  for (const vm of vmIds) {
    const d = deploys[vm];
    let behind: number | null = null, behindKnown = false;
    if (d && mainSha) {
      if (d.sha === mainSha) { behind = 0; behindKnown = true; }
      else {
        const cmp = await rd.json(`/repos/${o.repo}/compare/${d.sha}...${mainSha}`).catch(() => null);
        if (cmp && typeof cmp.ahead_by === "number") { behind = cmp.ahead_by; behindKnown = true; }
      }
    }
    vms[vm] = {
      lastDeploy: d ?? null, deployedSha: d?.sha ?? "", mainSha, behindMain: behindKnown ? behind : null,
      gate: gates[vm] ?? null, diskPercent: o.diskByVm?.[vm] ?? null,
    };
  }
  return {
    repo: o.repo, workflow: o.workflow, fetchedAt: o.nowS, mainSha,
    runs: folded.map(({ run, jobs }) => ({
      id: run.id, number: run.run_number, title: run.display_title ?? "", status: run.status, conclusion: run.conclusion,
      event: run.event ?? "", sha: run.head_sha, url: run.html_url ?? "",
      createdAt: run.created_at ?? null, startedAt: run.run_started_at ?? null, updatedAt: run.updated_at ?? null,
      vms: Object.fromEntries([...new Set(jobs.map((j) => j.vm))].map((vm) => [vm, vmRunState(jobs.find((j) => j.vm === vm && j.kind === "build"), jobs.find((j) => j.vm === vm && j.kind === "deploy"))])),
      jobs,
    })),
    vms, lastBuilds: lastSuccessfulBuilds(folded),
  };
}
