// #2137 GET /ship/progress: the Ship workflow's builds per service and deploys per VM, for Cloud C3 > Stores.
//
// Reads go through git-proxy-api over the mesh, so this service needs no GitHub token (GITHUB_TOKEN, if some day set, only
// authenticates the direct fallback); the
// app authenticates with the credential it has (Authelia bearer at the edge, or the mesh). Read-only: runs, jobs and job logs of
// ONE allowlisted workflow. The shaping is shared/libs/ship-progress*.ts, tested by src/test-ship-progress.ts.
import { FastifyPluginAsync } from "fastify";
import { loadShipProgress, type Readers } from "../../shared/libs/ship-progress-feed.js";
import { shipReaders } from "../../shared/libs/ship-readers.js";
import { getHealthHistory } from "../../shared/libs/db.js";

const GH_API = "https://api.github.com";
export const SHIP_REPO = "diegonmarcos/cloudy-t-infra";
export const SHIP_WORKFLOW = "ship.yml";

// Direct fallback without a token: the workflow repo is public, so runs and jobs are read anonymously and the job logs
// (token-only on GitHub) degrade to "no per-service detail" instead of the route refusing with 501 (#2137: the phone saw a refusal).
export function ghHeaders(token: string | undefined): Record<string, string> {
  return { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "c3-infra-api", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

// git-proxy-api first (mesh, no token); GitHub only as the fallback (shared/libs/ship-readers.ts). Same base as ship-ingest-live.ts.
const PROXY = (process.env.GIT_PROXY_BASE ?? "http://cloudy-drive-git-proxy-api.mesh.diegonmarcos.com:8123").replace(/\/+$/, "");

export function readers(token: string | undefined, note: (source: "proxy" | "github") => void): Readers {
  const dial = (url: string, headers?: Record<string, string>) => fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(30000) });
  return shipReaders((p) => dial(PROXY + p), (p) => dial(GH_API + p, ghHeaders(token)), note);
}

let cache: { at: number; limit: number; body: unknown; ttl: number } | null = null;
const TTL_MS = 8000;
const TTL_ANON_MS = 90000; // anonymous GitHub reads are 60/hour: cache longer

/** The same feed for another route (GET /events takes its runner events from it); null when it cannot be read. */
export async function shipFeed(limit: number): Promise<any | null> {
  if (cache && cache.limit === limit && Date.now() - cache.at < cache.ttl) return cache.body;
  try {
    return await loadShipProgress(readers(process.env.GITHUB_TOKEN, () => {}), { repo: SHIP_REPO, workflow: SHIP_WORKFLOW, limit, nowS: Math.floor(Date.now() / 1000) });
  } catch { return null; }
}

export const registerShipProgressRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { limit?: string } }>(
    "/ship/progress",
    { schema: { tags: ["reports"], summary: "#2137 Ship runs: builds per service (queued, building, pushed) and deploys per VM (pull, recreate, healthy, refusals, disk gate)" } },
    async (req, reply) => {
      const token = process.env.GITHUB_TOKEN;
      const limit = Math.min(20, Math.max(1, Number(req.query?.limit) || 6));
      if (cache && cache.limit === limit && Date.now() - cache.at < cache.ttl) return cache.body;
      const diskByVm: Record<string, string | null> = {};
      try { for (const r of getHealthHistory({ limit: 400 })) if (!(r.vm in diskByVm)) diskByVm[r.vm] = r.disk_percent; } catch { /* no poller history yet */ }
      try {
        let anonymous = false; // any read that had to go to GitHub without a token shares its 60/hour quota
        const body = await loadShipProgress(readers(token, (src) => { if (src === "github" && !token) anonymous = true; }), { repo: SHIP_REPO, workflow: SHIP_WORKFLOW, limit, nowS: Math.floor(Date.now() / 1000), diskByVm });
        cache = { at: Date.now(), limit, body, ttl: anonymous ? TTL_ANON_MS : TTL_MS };
        return body;
      } catch (e) {
        return reply.code(502).send({ error: `github: ${(e as Error).message}` });
      }
    },
  );
};
