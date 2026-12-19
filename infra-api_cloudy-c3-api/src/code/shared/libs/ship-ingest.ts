// #2208/#2201 the deploy history (GET /db/deploy/history, Cloud C3 Stores > Deploys) from the Ship runs themselves.
//
// WHY: recordDeploy() (db.ts) was written for the MCP deployment tools of the old c3-infra-api; since the fleet ships through GitHub Actions
// (ship.yml, courier dispatches from the containers repo) nothing calls it, so deploy_log stayed empty while Ships deployed all day.
// The Ship run is the single source of truth every deploy passes through, whoever triggers it, so it is read here: the Ship runs of
// cloudy-t-infra through git-proxy-api (the credentialed read path; mesh, no token), their `Deploy -> <vm>` jobs, and the per-service
// result lines of each deploy job's log ("[svc] FAIL svc (exit N)" / "[svc] [hh:mm:ss] Done."). One row per (service, run), one marker row
// per run (service "ship-run"), written once: rows are keyed by (service, step = "run <id>"). Pure parsing + an injected reader/writer,
// so test-ship-ingest.ts drives it on recorded shapes with `node`.

export interface RunIn { id: number; status?: string; conclusion?: string | null; html_url?: string; display_title?: string; name?: string; created_at?: string; started_at?: string; completed_at?: string; updated_at?: string }
export interface JobIn { id: number; name?: string; status?: string; conclusion?: string | null; started_at?: string | null; completed_at?: string | null; html_url?: string }
export interface DeployEvent { ts: string; service: string; step: string; success: boolean; duration_ms: number | null; output: string }

const ANSI = /\x1b\[[0-9;]*m/g;

/** The vm a `Deploy -> <vm>` / `Deploy → <vm>` job name carries, or null for a job that is not a deploy job. */
export function deployVm(jobName: string | undefined): string | null {
  const m = /^Deploy\s*(?:→|->)\s*([A-Za-z0-9._-]+)\s*$/.exec(jobName ?? "");
  return m ? m[1] : null;
}

/** Per-service results of one deploy job log: a FAIL line wins over a Done line; a service with neither is not listed. */
export function parseServiceResults(log: string): Map<string, { success: boolean; detail: string }> {
  const out = new Map<string, { success: boolean; detail: string }>();
  for (const raw of log.split("\n")) {
    const line = raw.replace(ANSI, "");
    let m = /\[([A-Za-z0-9._-]+)\] FAIL \1 \(exit (\d+)\)/.exec(line);
    if (m) { out.set(m[1], { success: false, detail: `exit ${m[2]}` }); continue; }
    m = /\[([A-Za-z0-9._-]+)\] (?:\[\d\d:\d\d:\d\d\] )?Done\./.exec(line);
    if (m && out.get(m[1])?.success !== false) out.set(m[1], { success: true, detail: "Done" });
  }
  return out;
}

const ms = (a?: string | null, b?: string | null): number | null => {
  const x = a ? Date.parse(a) : NaN, y = b ? Date.parse(b) : NaN;
  return Number.isNaN(x) || Number.isNaN(y) ? null : Math.max(0, y - x);
};
const iso = (s?: string | null): string => {
  const t = s ? Date.parse(s) : NaN;
  return new Date(Number.isNaN(t) ? 0 : t).toISOString().replace(/\.\d{3}Z$/, "Z");
};

/** The deploy events of one finished Ship run. [logs] maps a deploy job id to its log text (absent = the log could not be read). Pure. */
export function eventsOfRun(run: RunIn, jobs: JobIn[], logs: Map<number, string>): DeployEvent[] {
  const step = `run ${run.id}`;
  const out: DeployEvent[] = [];
  const title = (run.display_title ?? run.name ?? "Ship").slice(0, 80);
  for (const j of jobs) {
    const vm = deployVm(j.name);
    if (!vm || j.status !== "completed" || !["success", "failure", "timed_out"].includes(j.conclusion ?? "")) continue;
    const ts = iso(j.completed_at ?? run.completed_at ?? run.updated_at);
    const ok = j.conclusion === "success";
    const base = `${title} | ${j.html_url ?? run.html_url ?? ""}`;
    const log = logs.get(j.id);
    out.push({ ts, service: `ship:${vm}`, step, success: ok, duration_ms: ms(j.started_at, j.completed_at), output: `${base} | job ${j.conclusion}` });
    if (log !== undefined) {
      for (const [svc, r] of parseServiceResults(log)) out.push({ ts, service: svc, step, success: r.success, duration_ms: null, output: `${base} | ${vm} | ${r.detail}` });
    }
  }
  // the run marker: written last, so a run is only marked ingested when its jobs were read
  out.push({ ts: iso(run.completed_at ?? run.updated_at), service: "ship-run", step, success: run.conclusion === "success", duration_ms: ms(run.started_at ?? run.created_at, run.completed_at ?? run.updated_at), output: `${title} | ${run.html_url ?? ""} | ${run.conclusion ?? ""}` });
  return out;
}

export interface IngestDeps {
  /** GET a git-proxy-api path, parsed JSON (throws on a non-2xx) */
  json: (path: string) => Promise<any>;
  /** GET a git-proxy-api path, text */
  text: (path: string) => Promise<string>;
  has: (service: string, step: string) => boolean;
  put: (e: DeployEvent) => void;
}
export const SHIP_REPO = "diegonmarcos/cloudy-t-infra";
export const SHIP_WORKFLOWS = ["ship.yml"];

/** Read the finished Ship runs, write the events of every run not yet recorded. Returns what it did; a failed read stops that run, never the others. */
export async function ingestShipRuns(deps: IngestDeps, opts: { pages?: number; maxRuns?: number } = {}): Promise<{ seen: number; ingested: number; events: number; errors: string[] }> {
  const res = { seen: 0, ingested: 0, events: 0, errors: [] as string[] };
  const pages = opts.pages ?? 2, maxRuns = opts.maxRuns ?? 40;
  for (const wf of SHIP_WORKFLOWS) {
    for (let page = 1; page <= pages; page++) {
      let runs: RunIn[];
      try { runs = (await deps.json(`/repos/${SHIP_REPO}/runs?workflow=${wf}&status=completed&per_page=50&page=${page}`)).runs ?? []; }
      catch (e) { res.errors.push(`runs ${wf} p${page}: ${e instanceof Error ? e.message : String(e)}`); break; }
      for (const run of runs) {
        res.seen++;
        if (res.ingested >= maxRuns || deps.has("ship-run", `run ${run.id}`)) continue;
        try {
          const jobs: JobIn[] = (await deps.json(`/repos/${SHIP_REPO}/runs/${run.id}/jobs`)).jobs ?? [];
          const logs = new Map<number, string>();
          for (const j of jobs) if (deployVm(j.name) && j.status === "completed") {
            try { logs.set(j.id, await deps.text(`/repos/${SHIP_REPO}/jobs/${j.id}/logs`)); } catch (e) { res.errors.push(`log ${j.id}: ${e instanceof Error ? e.message : String(e)}`); }
          }
          for (const ev of eventsOfRun(run, jobs, logs)) { if (!deps.has(ev.service, ev.step)) { deps.put(ev); res.events++; } }
          res.ingested++;
        } catch (e) { res.errors.push(`run ${run.id}: ${e instanceof Error ? e.message : String(e)}`); }
      }
      if (runs.length < 50) break;
    }
  }
  return res;
}
