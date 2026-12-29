// #2137 Ship progress: the pure part of GET /ship/progress (Cloud C3 > Stores > Builds and Installs).
//
// Everything here is computed from what GitHub Actions itself reports about the Ship workflow (cloudy-t-infra ship.yml):
// the run, its jobs ("Build -> <vm>", "Deploy -> <vm>") with their created / started / completed times, and the job log, whose
// lines the engine prefixes per service ("[<name>] ..."). Nothing is estimated and no state stands in for another: a service
// that the log shows pulling is "pulling", a deploy the disk-headroom gate stopped is "refused" with the gate's own reason.
//
// Log shapes this reads (cloud-ship-ci-builder-dispatch.sh ship_one, cloud-ship-disk-headroom.sh, ship.yml):
//   <ISO ts> Ship -> <vm> (<N> services, max <P> parallel)            banner: how many services the job will visit
//   <ISO ts> [<name>] -- Ship: <name> (<dir>) [<verb>] --               a service starts (verb ship-build | redeploy | ship)
//   <ISO ts> [<name>] OK <name> | FAIL <name> (exit N) | SKIP <name> (...)   its end
//   <ISO ts> disk headroom: <vm> has <n> GB free (>= <m> GB)            the disk gate's reading and verdict
//   <ISO ts> ##[error]... / ##[warning]...                              annotations (consent gate, held, no build trace)
// A log line without its timestamp (a hand-fed fixture) still parses; only the times are then absent.

export type SvcPhase =
  | "pending" | "building" | "pushed" | "pulling" | "recreating" | "healthy" | "failed" | "skipped" | "refused";

export interface SvcProgress {
  name: string;
  dir: string;
  verb: "build" | "deploy" | "ship" | "";
  phase: SvcPhase;
  startedAt: number | null;      // epoch seconds of the service header line
  endedAt: number | null;        // epoch seconds of its OK / FAIL / SKIP line
  runS: number | null;           // endedAt - startedAt (the build or the deploy of this one service)
  slotWaitS: number | null;      // startedAt - first line of the step: waiting for one of the parallel slots
  stages: { pull: number | null; recreate: number | null; healthy: number | null };
  reason: string;                // the failure or skip text, "" when none
  errorLines: string[];          // the last error lines of a failed service, in log order
}

export type RefusalKind = "disk-headroom" | "consent" | "auth-held" | "no-build-trace" | "build-failed" | "other";

export interface Refusal { kind: RefusalKind; reason: string; vm: string; freeGb: number | null; minGb: number | null }

export interface DiskGate { vm: string; freeGb: number; minGb: number; ok: boolean; pruned: boolean; at: number | null }

export interface ParsedLog {
  banner: { vm: string; total: number; parallel: number } | null;
  stepStartedAt: number | null;
  services: SvcProgress[];
  pending: number;               // banner total minus services seen (still waiting for a slot)
  refusals: Refusal[];
  diskGate: DiskGate | null;
}

const TS = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s?/;
const ERROR_LINE = /##\[error\]|\bFAILURE\b|\bFAILED\b|\bFAIL\b|^e: |\berror:|Exception\b|What went wrong|Execution failed|\bERROR\b|No space left/;
const R_PULL = /\b(Pulling|Pulled)\b|docker compose pull|docker pull\b/i;
const R_RECREATE = /\b(Recreat(?:e|ed|ing)|Running docker compose up)\b|Container \S+\s+(?:Starting|Started|Created|Creating)\b/i;
const R_HEALTHY = /Declared containers live:|Container \S+\s+Healthy\b/;

export function parseTs(s: string | null | undefined): number | null {
  if (!s) return null;
  const t = Date.parse(s.length > 24 ? s.slice(0, 23) + "Z" : s);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** "Build -> oci-apps" (the arrow may be the unicode arrow or "->"): the job's kind and VM, else null. */
export function jobKind(name: string): { kind: "build" | "deploy"; vm: string } | null {
  const m = /^(Build|Deploy)\s*(?:→|->)\s*(\S+)\s*$/.exec(name);
  return m ? { kind: m[1] === "Build" ? "build" : "deploy", vm: m[2] } : null;
}

function verbOf(v: string): SvcProgress["verb"] {
  return v === "ship-build" ? "build" : v === "redeploy" ? "deploy" : v === "ship" ? "ship" : "";
}

/** The phase a service is in right now, from its verb and the markers seen so far. Nothing seen after the header means the first phase. */
function phaseOf(s: SvcProgress): SvcPhase {
  if (s.phase === "failed" || s.phase === "skipped" || s.phase === "refused") return s.phase;
  const done = s.endedAt !== null || s.reason === "ok";
  if (s.verb === "build") return done ? "pushed" : "building";
  if (done) return "healthy";
  if (s.stages.healthy !== null) return "healthy";
  if (s.stages.recreate !== null) return "recreating";
  if (s.stages.pull !== null) return "pulling";
  return s.verb === "ship" ? "building" : "pulling";
}

/** Parse one Ship job's log text. Streams line by line; keeps only what the views need. */
export function parseShipLog(text: string): ParsedLog {
  const out: ParsedLog = { banner: null, stepStartedAt: null, services: [], pending: 0, refusals: [], diskGate: null };
  const by = new Map<string, SvcProgress>();
  const recent = new Map<string, string[]>();
  let lastDiskFree: { vm: string; free: number; min: number; ok: boolean; pruned: boolean; at: number | null } | null = null;
  for (const raw of text.split("\n")) {
    const tm = TS.exec(raw);
    const at = tm ? parseTs(tm[1]) : null;
    const line = (tm ? raw.slice(tm[0].length) : raw).replace(/\r$/, "");
    if (!line) continue;
    if (out.stepStartedAt === null && at !== null && /Ship\s*(?:→|->)\s*\S+\s*\(\d+ services/.test(line)) out.stepStartedAt = at;
    const bn = /Ship\s*(?:→|->)\s*(\S+)\s*\((\d+) services?,\s*max (\d+) parallel/.exec(line);
    if (bn) { out.banner = { vm: bn[1], total: Number(bn[2]), parallel: Number(bn[3]) }; if (at !== null) out.stepStartedAt = at; continue; }

    // disk gate (the engine's own wording)
    const dg = /disk headroom: (\S+) has (\d+) GB free \((?:>=|<) (\d+) GB\)(.*)$/.exec(line);
    if (dg) {
      lastDiskFree = { vm: dg[1], free: Number(dg[2]), min: Number(dg[3]), ok: line.includes(">="), pruned: /pruning/.test(dg[4]), at };
      continue;
    }
    const da = /disk headroom: (\S+) has (?:only )?(\d+) GB free after the prune \((>=|<) (\d+) GB\)/.exec(line);
    if (da) {
      const ok = da[3] === ">=";
      lastDiskFree = { vm: da[1], free: Number(da[2]), min: Number(da[4]), ok, pruned: true, at };
      if (!ok) out.refusals.push({ kind: "disk-headroom", vm: da[1], freeGb: Number(da[2]), minGb: Number(da[4]),
        reason: `${da[1]} has only ${da[2]} GB free after the prune (needs ${da[4]} GB): deploy refused before any container was touched` });
      continue;
    }

    // refusals the workflow raises as annotations
    const ann = /^##\[(?:error|warning)\](.*)$/.exec(line)?.[1] ?? "";
    if (ann) {
      let m: RegExpExecArray | null;
      if ((m = /home-manager deploy of (\S+) REFUSED \(#2025[^)]*\): (.*)$/.exec(ann)))
        out.refusals.push({ kind: "consent", vm: m[1], freeGb: null, minGb: null, reason: `consent gate: ${m[2].slice(0, 300)}` });
      else if ((m = /auth plane held out of this Ship \(#1886\): (.*?) --/.exec(ann)))
        out.refusals.push({ kind: "auth-held", vm: "", freeGb: null, minGb: null, reason: `auth plane held out (needs an approved dispatch): ${m[1]}` });
      else if ((m = /Deploy (?:→|->) (\S+) skipped: (.*)$/.exec(ann)))
        out.refusals.push({ kind: "no-build-trace", vm: m[1], freeGb: null, minGb: null, reason: `skipped: ${m[2]}` });
      else if ((m = /Deploy (?:→|->) (\S+): SKIPPING (\S+) \(its build did not succeed\)/.exec(ann)))
        out.refusals.push({ kind: "build-failed", vm: m[1], freeGb: null, minGb: null, reason: `${m[2]} not deployed: its build did not succeed` });
      if (/Refusing to deploy/.test(ann) && !out.refusals.some((r) => r.kind === "disk-headroom"))
        out.refusals.push({ kind: "disk-headroom", vm: lastDiskFree?.vm ?? "", freeGb: lastDiskFree?.free ?? null, minGb: lastDiskFree?.min ?? null, reason: ann.slice(0, 300) });
    } else if (/Refusing to deploy before touching any container/.test(line) && !out.refusals.some((r) => r.kind === "disk-headroom")) {
      out.refusals.push({ kind: "disk-headroom", vm: lastDiskFree?.vm ?? "", freeGb: lastDiskFree?.free ?? null, minGb: lastDiskFree?.min ?? null, reason: line.replace(/^.*?disk headroom:\s*/, "").slice(0, 300) });
    }

    // per-service lines: "[name] text"
    const sm = /^\[([^\]]+)\] (.*)$/.exec(line);
    if (!sm) continue;
    const [, name, body] = sm;
    let s = by.get(name);
    const hd = /^── Ship: (\S+) \((\S+)\) \[([^\]]*)\] ──/.exec(body) ?? /^-- Ship: (\S+) \((\S+)\) \[([^\]]*)\] --/.exec(body);
    if (hd) {
      s = { name, dir: hd[2], verb: verbOf(hd[3]), phase: "pending", startedAt: at, endedAt: null, runS: null,
        slotWaitS: null, stages: { pull: null, recreate: null, healthy: null }, reason: "", errorLines: [] };
      by.set(name, s); out.services.push(s); continue;
    }
    if (!s) {
      s = { name, dir: "", verb: "", phase: "pending", startedAt: at, endedAt: null, runS: null, slotWaitS: null,
        stages: { pull: null, recreate: null, healthy: null }, reason: "", errorLines: [] };
      by.set(name, s); out.services.push(s);
    }
    let m: RegExpExecArray | null;
    if ((m = /^OK (\S+)/.exec(body))) { s.endedAt = at; s.reason = "ok"; continue; }
    if ((m = /^FAIL (\S+) \(exit (\d+)\)/.exec(body))) {
      s.endedAt = at; s.phase = "failed"; s.reason = `exit ${m[2]}`; s.errorLines = (recent.get(name) ?? []).slice(-8); continue;
    }
    if ((m = /^SKIP (\S+) \((.*)\)/.exec(body))) { s.endedAt = at; s.phase = "skipped"; s.reason = m[2]; continue; }
    if (R_PULL.test(body) && s.stages.pull === null) s.stages.pull = at ?? 0;
    if (R_RECREATE.test(body) && s.stages.recreate === null) s.stages.recreate = at ?? 0;
    if (R_HEALTHY.test(body) && s.stages.healthy === null) s.stages.healthy = at ?? 0;
    if (ERROR_LINE.test(body)) {
      const l = (recent.get(name) ?? []); l.push(body.slice(0, 300)); if (l.length > 12) l.shift(); recent.set(name, l);
    }
  }
  for (const s of out.services) {
    s.phase = phaseOf(s);
    if (s.startedAt !== null && s.endedAt !== null) s.runS = Math.max(0, s.endedAt - s.startedAt);
    if (s.startedAt !== null && out.stepStartedAt !== null) s.slotWaitS = Math.max(0, s.startedAt - out.stepStartedAt);
  }
  // a refusal stops every service of the job that had not started: they are refused, not pending
  const refused = out.refusals.some((r) => r.kind === "disk-headroom" || r.kind === "consent");
  if (refused) for (const s of out.services) if (s.phase === "pulling" || s.phase === "building") { s.phase = "refused"; s.reason = out.refusals[0].reason; }
  if (lastDiskFree) out.diskGate = { vm: lastDiskFree.vm, freeGb: lastDiskFree.free, minGb: lastDiskFree.min, ok: lastDiskFree.ok, pruned: lastDiskFree.pruned, at: lastDiskFree.at };
  out.pending = Math.max(0, (out.banner?.total ?? out.services.length) - out.services.length);
  return out;
}

// ── jobs and runs ────────────────────────────────────────────────────────

export interface GhStep { number: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null }
export interface GhJob { id: number; name: string; status: string; conclusion: string | null; created_at?: string | null; started_at?: string | null; completed_at?: string | null; html_url?: string; steps?: GhStep[]; runner_name?: string | null }
export interface GhRun { id: number; run_number: number; display_title?: string; status: string; conclusion: string | null; event?: string; head_sha: string; created_at?: string | null; run_started_at?: string | null; updated_at?: string | null; html_url?: string }

export type JobState = "queued" | "running" | "success" | "failure" | "skipped" | "cancelled";

/** The job's real state from GitHub's status + conclusion (a completed job is its conclusion; never a guess). */
export function jobState(j: { status: string; conclusion: string | null }): JobState {
  if (j.status === "queued" || j.status === "waiting" || j.status === "pending" || j.status === "requested") return "queued";
  if (j.status !== "completed") return "running";
  if (j.conclusion === "success") return "success";
  if (j.conclusion === "skipped") return "skipped";
  if (j.conclusion === "cancelled") return "cancelled";
  return "failure";
}

export interface JobView {
  id: number; kind: "build" | "deploy"; vm: string; name: string; state: JobState; url: string;
  createdAt: number | null; startedAt: number | null; completedAt: number | null;
  queuedS: number | null;        // started - created (a running job still waiting for a runner reports its wait so far via nowS)
  runS: number | null;           // completed - started (or now - started while it runs)
  steps: { n: number; name: string; state: JobState; startedAt: number | null; completedAt: number | null }[];
  stepNow: string;               // "step 7/12 - Ship via cloud-builder" for a running job, else ""
  runner: string;                // GitHub's runner_name, "" until a runner took the job
  log: ParsedLog | null;
}

export function jobView(j: GhJob, log: ParsedLog | null, nowS: number): JobView | null {
  const k = jobKind(j.name);
  if (!k) return null;
  const createdAt = parseTs(j.created_at), startedAt = parseTs(j.started_at), completedAt = parseTs(j.completed_at);
  const state = jobState(j);
  const steps = (j.steps ?? []).map((s) => ({ n: s.number, name: s.name, state: jobState(s), startedAt: parseTs(s.started_at), completedAt: parseTs(s.completed_at) }));
  const done = steps.filter((s) => s.state !== "running" && s.state !== "queued").length;
  const cur = steps.find((s) => s.state === "running");
  return {
    id: j.id, kind: k.kind, vm: k.vm, name: j.name, state, url: j.html_url ?? "", createdAt, startedAt, completedAt,
    queuedS: createdAt !== null ? (startedAt !== null ? Math.max(0, startedAt - createdAt) : state === "queued" ? Math.max(0, nowS - createdAt) : null) : null,
    runS: startedAt !== null ? Math.max(0, (completedAt ?? (state === "running" ? nowS : startedAt)) - startedAt) : null,
    steps, stepNow: cur ? `step ${Math.min(steps.length, done + 1)}/${steps.length} - ${cur.name}` : "", runner: j.runner_name ?? "", log,
  };
}

/** Per VM: the verdict of one run's Build and Deploy jobs, so "refused" and "waiting for build" are states of their own. */
export type VmRunState = "queued" | "building" | "built" | "deploying" | "deployed" | "failed" | "refused" | "skipped" | "cancelled" | "not-targeted";

export function vmRunState(build: JobView | undefined, deploy: JobView | undefined): VmRunState {
  const refusal = deploy?.log?.refusals.some((r) => r.kind === "disk-headroom" || r.kind === "consent");
  if (refusal) return "refused";
  if (deploy) {
    if (deploy.state === "success") return "deployed";
    if (deploy.state === "running") return "deploying";
    if (deploy.state === "failure") return "failed";
    if (deploy.state === "cancelled") return "cancelled";
    if (deploy.state === "skipped") return build?.state === "failure" ? "failed" : "skipped";
  }
  if (build) {
    if (build.state === "queued") return "queued";
    if (build.state === "running") return "building";
    if (build.state === "failure") return "failed";
    if (build.state === "cancelled") return "cancelled";
    if (build.state === "success") return "built";
  }
  return "not-targeted";
}

/** One service's last successful build, folded across the parsed runs (newest run first). */
export interface LastBuild { service: string; vm: string; runId: number; runNumber: number; sha: string; at: number; runS: number | null; queuedS: number | null; slotWaitS: number | null }

export function lastSuccessfulBuilds(runs: { run: GhRun; jobs: JobView[] }[]): Record<string, LastBuild> {
  const out: Record<string, LastBuild> = {};
  for (const { run, jobs } of runs) {
    for (const j of jobs) {
      if (j.kind !== "build" || !j.log) continue;
      for (const s of j.log.services) {
        if (s.phase !== "pushed" || out[s.name]) continue;
        out[s.name] = { service: s.name, vm: j.vm, runId: run.id, runNumber: run.run_number, sha: run.head_sha,
          at: s.endedAt ?? j.completedAt ?? 0, runS: s.runS, queuedS: j.queuedS, slotWaitS: s.slotWaitS };
      }
    }
  }
  return out;
}

/** Per VM: the newest deploy job that ended in success, with the run's commit, for "deployed sha vs main". */
export interface LastDeploy { vm: string; runId: number; runNumber: number; sha: string; at: number }

export function lastDeploys(runs: { run: GhRun; jobs: JobView[] }[]): Record<string, LastDeploy> {
  const out: Record<string, LastDeploy> = {};
  for (const { run, jobs } of runs) for (const j of jobs)
    if (j.kind === "deploy" && j.state === "success" && !out[j.vm])
      out[j.vm] = { vm: j.vm, runId: run.id, runNumber: run.run_number, sha: run.head_sha, at: j.completedAt ?? 0 };
  return out;
}

/** The gate reading of the newest deploy job per VM that logged one (the free GB the gate measured, and whether it passed). */
export function lastDiskGates(runs: { run: GhRun; jobs: JobView[] }[]): Record<string, DiskGate & { runId: number }> {
  const out: Record<string, DiskGate & { runId: number }> = {};
  for (const { run, jobs } of runs) for (const j of jobs) {
    const g = j.kind === "deploy" ? j.log?.diskGate : null;
    if (g && !out[j.vm]) out[j.vm] = { ...g, vm: j.vm, runId: run.id };
  }
  return out;
}
