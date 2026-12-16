import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { getConfig, getVmSshAlias } from "../../shared/libs/config.js";
import { sshExecAsync } from "../../shared/libs/async-ssh.js";
import { onDemandSet, STOPPED_ON_DEMAND } from "../../shared/libs/health-match.js";
import { PROBE_CMD, parseProbe, unreachable, type VmRes } from "../../shared/libs/fleet-resources.js";

// ── #2141 GET /fleet/resources (Cloud Store > Cloud > Drive, the cloud half of the Processes table and the Overview tiles) ───────────────
//   Every VM of the fleet with its real CPU %, memory and disk, and every container on it: running or idle (exited / on-demand stopped), image size,
//   writable layer, named-volume size, memory and CPU % (docker stats). One batched SSH probe per VM, cached 30 s (?fresh=1 re-reads); a VM that
//   does not answer is listed as unreachable with the SSH error, never as empty. Read-only. AUTH is plugins/auth.ts, unchanged.
let cache: { at: number; body: unknown; etag: string } | null = null;
const TTL_MS = 30_000;

export async function registerFleetResourcesRoutes(app: FastifyInstance) {
  // ETag / If-None-Match: the phone refreshes this every minute; an unchanged answer is a 304 and costs it nothing to read.
  const answer = (req: { headers: Record<string, unknown> }, reply: any) => {
    reply.header("ETag", cache!.etag).header("Cache-Control", "private, no-cache");
    if (req.headers["if-none-match"] === cache!.etag) return reply.code(304).send();
    return cache!.body;
  };
  app.get<{ Querystring: { fresh?: string } }>("/fleet/resources", { schema: { tags: ["Observability"], summary: "Real CPU, memory, disk and per-container sizes of every VM" } }, async (req, reply) => {
    if (cache && req.query.fresh !== "1" && Date.now() - cache.at < TTL_MS) return answer(req, reply);
    const cfg = getConfig();
    const od = onDemandSet(cfg.services as Record<string, unknown>);
    const ids = Object.keys(cfg.vms).filter((id) => id !== "local" && id !== "all");
    const vms: VmRes[] = await Promise.all(ids.map(async (vm) => {
      const alias = getVmSshAlias(vm);
      const r = await sshExecAsync(vm, PROBE_CMD, 25_000);
      if (!r.ok && !r.stdout.includes("===END===")) return unreachable(vm, alias, r.stderr.trim() || "ssh probe failed");
      return parseProbe(vm, alias, r.stdout, od, STOPPED_ON_DEMAND);
    }));
    const body = { generated_at: new Date().toISOString(), cache_ttl_s: TTL_MS / 1000, vms };
    cache = { at: Date.now(), body, etag: `"${createHash("sha1").update(JSON.stringify(vms)).digest("hex").slice(0, 16)}"` };
    return answer(req, reply);
  });
}
