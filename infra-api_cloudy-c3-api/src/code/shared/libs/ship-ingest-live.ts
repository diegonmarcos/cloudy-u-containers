// #2208 the live side of ship-ingest.ts: git-proxy-api over the mesh (the mesh is the gate; the proxy holds the GitHub key) and deploy_log.
import { ingestShipRuns } from "./ship-ingest.ts";
import { hasDeploy, recordDeployAt } from "./db.js";

const BASE = (process.env.GIT_PROXY_BASE ?? "http://cloudy-drive-git-proxy-api.mesh.diegonmarcos.com:8123").replace(/\/+$/, "");
let _running = false;
let _last: { at: string; seen: number; ingested: number; events: number; errors: string[] } | null = null;

async function get(path: string): Promise<Response> {
  const r = await fetch(BASE + path, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`git-proxy ${r.status} ${path.split("?")[0]}`);
  return r;
}

/** One ingest pass (a pass already running answers with the last result). */
export async function runShipIngest(opts: { pages?: number; maxRuns?: number } = {}) {
  if (_running) return { running: true, last: _last };
  _running = true;
  try {
    const r = await ingestShipRuns({
      json: async (p) => (await get(p)).json(),
      text: async (p) => (await get(p)).text(),
      has: hasDeploy,
      put: (e) => recordDeployAt(e.ts, e.service, e.step, e.success, e.duration_ms, e.output),
    }, opts);
    _last = { at: new Date().toISOString(), ...r };
    return { running: false, last: _last };
  } finally { _running = false; }
}
export const lastShipIngest = () => _last;
