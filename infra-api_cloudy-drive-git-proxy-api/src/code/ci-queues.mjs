// ci-queues.mjs — the CI queue view (GET /git/ci/queues, ticket #2201 follow-up for Cloud C3 Stores > Pipeline > Queue).
//
// Pure apart from the injected readers: `deps.gh(url)` returns the parsed GitHub JSON (throws an Error carrying
// `.upstreamStatus` when GitHub refuses), `deps.dagu(url)` the parsed Dagu JSON, `deps.now` is the clock in ms. The Go port
// (gitproxy/queues.go) implements the SAME algorithm; the parity harness drives both with one fake upstream.
//
// Shape (times are unix seconds):
//   {generated_at, read_error, queues:[{id, kind:"github"|"self-hosted"|"dagu", label, repo,
//     runner:{name,status:"online"|"offline",busy,labels[]}|null, running, queued, oldest_wait_s,
//     lanes:[{group,running,queued}], runs:[{id,number,name,title,status:"queued"|"in_progress",created_at,started_at,
//     wait_s,lane,labels[],jobs:[{name,status,runner_name,labels[]}],url}]}]}
// A github queue exists for every declared repo (empty ones too: the UI lists them); a self-hosted queue for every runner
// GitHub reports for a declared repo; one dagu queue. Runs that need a self-hosted label are attributed to the runners that
// carry every label of the job, and a run with a hosted job also stays in the repo's github queue.

const encSeg = (s) => encodeURIComponent(s);
const repoSeg = (r) => r.split('/').map(encSeg).join('/');

export const unix = (iso) => {
  if (iso === null || iso === undefined || iso === '') return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
};

export function runsQueueUrl(apiBase, repo, status, page) {
  return `${apiBase}/repos/${repoSeg(repo)}/actions/runs?status=${status}&per_page=100&page=${page}`;
}
export const runnersUrl = (apiBase, repo) => `${apiBase}/repos/${repoSeg(repo)}/actions/runners?per_page=100`;
export const queueJobsUrl = (apiBase, repo, runId) => `${apiBase}/repos/${repoSeg(repo)}/actions/runs/${runId}/jobs?per_page=100`;
export const workflowFileUrl = (apiBase, repo, path) =>
  `${apiBase}/repos/${repoSeg(repo)}/contents/${path.split('/').map(encSeg).join('/')}`;

/** The concurrency group of a workflow file (workflow-level `concurrency:`), expressions resolved for the common contexts. Pure. */
export function laneOf(yamlText, run) {
  if (typeof yamlText !== 'string') return null;
  let raw = null;
  const block = /^concurrency:[ \t]*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))+)/m.exec(yamlText);
  if (block) {
    const g = /^[ \t]+group:[ \t]*([^\r\n]+?)[ \t]*$/m.exec(block[1]);
    if (g) raw = g[1];
  } else {
    const inline = /^concurrency:[ \t]*(\S[^\r\n]*?)[ \t]*$/m.exec(yamlText);
    if (inline && !inline[1].startsWith('{')) raw = inline[1];
    else if (inline) { const g = /group:[ \t]*([^,}]+)/.exec(inline[1]); if (g) raw = g[1].trim(); }
  }
  if (raw === null) return null;
  raw = raw.replace(/^["']|["']$/g, '');
  const ctx = {
    'github.workflow': run.name ?? '', 'github.ref': run.head_branch ? `refs/heads/${run.head_branch}` : '',
    'github.ref_name': run.head_branch ?? '', 'github.repository': run.repository ?? '', 'github.event_name': run.event ?? '',
  };
  return raw.replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (_m, expr) => (expr in ctx ? ctx[expr] : `\${{ ${expr} }}`));
}

const labelsOf = (job) => (Array.isArray(job.labels) ? job.labels.map(String) : []);
const isSelfHosted = (labels) => labels.includes('self-hosted');

function projectQueueJob(j) {
  return { name: j.name ?? '', status: j.status ?? '', runner_name: j.runner_name ?? '', labels: labelsOf(j) };
}

function projectRun(r, jobs, lane, now) {
  const created = unix(r.created_at);
  const started = unix(r.run_started_at);
  const status = r.status === 'in_progress' ? 'in_progress' : 'queued';
  const wait = created === null ? 0 : Math.max(0, (status === 'queued' ? Math.floor(now / 1000) : (started ?? Math.floor(now / 1000))) - created);
  const labels = [...new Set(jobs.flatMap((j) => j.labels))].sort();
  return {
    id: r.id, number: r.run_number ?? 0, name: r.name ?? '', title: r.display_title ?? r.name ?? '', status,
    created_at: created, started_at: started, wait_s: wait, lane: lane ?? '', labels, jobs, url: r.html_url ?? '',
  };
}

function summarise(id, kind, label, repo, runner, runs) {
  const running = runs.filter((r) => r.status === 'in_progress').length;
  const queued = runs.length - running;
  const lanes = new Map();
  for (const r of runs) {
    const l = lanes.get(r.lane) ?? { group: r.lane, running: 0, queued: 0 };
    if (r.status === 'in_progress') l.running++; else l.queued++;
    lanes.set(r.lane, l);
  }
  const oldest = runs.filter((r) => r.status === 'queued').reduce((m, r) => Math.max(m, r.wait_s), 0);
  const order = (a, b) => (b.created_at ?? 0) - (a.created_at ?? 0);
  return {
    id, kind, label, repo, runner, running, queued, oldest_wait_s: oldest,
    lanes: [...lanes.values()].sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : 0)),
    runs: [...runs].sort(order),
  };
}

export async function collectQueues(deps, cfg) {
  const now = deps.now;
  const errors = [];
  const note = (what, e) => errors.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  const queues = [];
  const wfCache = new Map();
  const perJobCap = cfg.max_runs_with_jobs;

  for (const repo of cfg.repos) {
    // 1. queued + in_progress runs, every page
    const raw = new Map();
    for (const status of ['queued', 'in_progress']) {
      for (let page = 1; page <= cfg.runs_pages_max; page++) {
        let body;
        try { body = await deps.gh(runsQueueUrl(deps.apiBase, repo, status, page)); } catch (e) { note(`${repo} ${status} runs`, e); break; }
        const list = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
        for (const r of list) if (!raw.has(r.id)) raw.set(r.id, { ...r, status, repository: repo });
        if (list.length < 100) break;
      }
    }
    const runs = [...raw.values()].sort((a, b) => b.id - a.id);
    // 2. the jobs of each run (bounded), and the lane of each workflow file
    const full = [];
    let withJobs = 0;
    for (const r of runs) {
      let jobs = [];
      if (withJobs < perJobCap) {
        withJobs++;
        try {
          const jb = await deps.gh(queueJobsUrl(deps.apiBase, repo, r.id));
          jobs = (Array.isArray(jb?.jobs) ? jb.jobs : []).map(projectQueueJob);
        } catch (e) { note(`${repo} run ${r.id} jobs`, e); }
      }
      let lane = null;
      if (r.path) {
        const wf = r.path.split('@')[0];
        if (!wfCache.has(`${repo}:${wf}`)) {
          try {
            const c = await deps.gh(workflowFileUrl(deps.apiBase, repo, wf));
            wfCache.set(`${repo}:${wf}`, c?.encoding === 'base64' ? Buffer.from(c.content ?? '', 'base64').toString('utf8') : null);
          } catch (e) { note(`${repo} workflow ${wf}`, e); wfCache.set(`${repo}:${wf}`, null); }
        }
        lane = laneOf(wfCache.get(`${repo}:${wf}`), r);
      }
      full.push({ run: projectRun(r, jobs, lane ?? '', now), jobs });
    }
    // 3. runners registered for this repo
    let runners = [];
    try {
      const rb = await deps.gh(runnersUrl(deps.apiBase, repo));
      runners = (Array.isArray(rb?.runners) ? rb.runners : []).map((x) => ({
        name: x.name ?? '', status: x.status === 'online' ? 'online' : 'offline', busy: !!x.busy,
        labels: (Array.isArray(x.labels) ? x.labels : []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean).map(String),
      }));
    } catch (e) { note(`${repo} runners`, e); }

    const hosted = full.filter(({ jobs }) => jobs.length === 0 || jobs.some((j) => !isSelfHosted(j.labels)));
    queues.push(summarise(`github:${repo}`, 'github', `${repo} (GitHub-hosted)`, repo, null, hosted.map((f) => f.run)));
    for (const rn of [...runners].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const mine = full.filter(({ run, jobs }) => jobs.some((j) =>
        (j.runner_name !== '' && j.runner_name === rn.name)
        || (j.runner_name === '' && isSelfHosted(j.labels) && j.labels.every((l) => rn.labels.includes(l)))));
      queues.push(summarise(`runner:${repo}:${rn.name}`, 'self-hosted', rn.name, repo, rn, mine.map((f) => f.run)));
    }
  }

  // Dagu: running (1) and queued (5) DAG runs
  if (cfg.dagu) {
    const runs = [];
    for (const [code, status] of [[1, 'in_progress'], [5, 'queued']]) {
      try {
        const body = await deps.dagu(`${cfg.dagu.base}${cfg.dagu.api_path}/dag-runs?status=${code}`);
        for (const d of Array.isArray(body?.dagRuns) ? body.dagRuns : []) {
          const created = unix(d.scheduleTime) ?? unix(d.startedAt);
          const started = status === 'in_progress' ? unix(d.startedAt) : null;
          const wait = created === null ? 0 : Math.max(0, (status === 'queued' ? Math.floor(now / 1000) : (started ?? Math.floor(now / 1000))) - created);
          runs.push({
            id: d.dagRunId, number: 0, name: d.name ?? '', title: d.name ?? '', status, created_at: created, started_at: started,
            wait_s: wait, lane: 'dagu', labels: Array.isArray(d.tags) ? d.tags.map(String) : [], jobs: [],
            url: `${cfg.dagu.public_url}/dag-runs/${encSeg(d.name ?? '')}/${encSeg(d.dagRunId ?? '')}`,
          });
        }
      } catch (e) { note(`dagu ${status}`, e); }
    }
    queues.push(summarise('dagu:oci-apps', 'dagu', 'Dagu (oci-apps)', '', null, runs));
  }
  return { generated_at: Math.floor(now / 1000), read_error: errors.length ? errors.join('; ').slice(0, 600) : null, queues };
}
