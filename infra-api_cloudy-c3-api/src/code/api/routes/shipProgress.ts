// #2137 GET /ship/progress: the Ship workflow's builds per service and deploys per VM, for Cloud C3 > Stores.
//
// The token stays here (GITHUB_TOKEN, the same variable routes/workflows.ts and reports.ts already read; no new secret); the
// app authenticates with the credential it has (Authelia bearer at the edge, or the mesh). Read-only: runs, jobs and job logs of
// ONE allowlisted workflow. The shaping is shared/libs/ship-progress*.ts, tested by src/test-ship-progress.ts.
import { FastifyPluginAsync } from "fastify";
import { loadShipProgress, type Readers } from "../../shared/libs/ship-progress-feed.js";
import { getHealthHistory } from "../../shared/libs/db.js";

const GH_API = "https://api.github.com";
export const SHIP_REPO = "diegonmarcos/cloudy-t-infra";
export const SHIP_WORKFLOW = "ship.yml";

function ghHeaders(token: string): Record<string, string> {
  return { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "c3-infra-api", authorization: `Bearer ${token}` };
}

function readers(token: string): Readers {
  const get = async (path: string) => {
    const res = await fetch(GH_API + path, { headers: ghHeaders(token), redirect: "follow", signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`github ${res.status} ${path.split("?")[0]}`);
    return res;
  };
  return { json: async (p) => (await get(p)).json(), text: async (p) => (await get(p)).text() };
}

let cache: { at: number; limit: number; body: unknown } | null = null;
const TTL_MS = 8000;

export const registerShipProgressRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { limit?: string } }>(
    "/ship/progress",
    { schema: { tags: ["reports"], summary: "#2137 Ship runs: builds per service (queued, building, pushed) and deploys per VM (pull, recreate, healthy, refusals, disk gate)" } },
    async (req, reply) => {
      const token = process.env.GITHUB_TOKEN;
      if (!token) return reply.code(501).send({ error: "GITHUB_TOKEN not configured on c3-infra-api", hint: "the app falls back to the public GitHub API without per-service detail" });
      const limit = Math.min(20, Math.max(1, Number(req.query?.limit) || 6));
      if (cache && cache.limit === limit && Date.now() - cache.at < TTL_MS) return cache.body;
      const diskByVm: Record<string, string | null> = {};
      try { for (const r of getHealthHistory({ limit: 400 })) if (!(r.vm in diskByVm)) diskByVm[r.vm] = r.disk_percent; } catch { /* no poller history yet */ }
      try {
        const body = await loadShipProgress(readers(token), { repo: SHIP_REPO, workflow: SHIP_WORKFLOW, limit, nowS: Math.floor(Date.now() / 1000), diskByVm });
        cache = { at: Date.now(), limit, body };
        return body;
      } catch (e) {
        return reply.code(502).send({ error: `github: ${(e as Error).message}` });
      }
    },
  );
};
