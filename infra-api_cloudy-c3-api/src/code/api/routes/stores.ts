// #2150 c3-store: the VM pull agents' report endpoints (mesh-only) and the MCP front the fleet router fans out to.
//   POST /stores/:host/state                   agent report (mesh-trusted only: never via the public route)
//   GET  /stores/:host/commands                agent command poll (mesh-only)
//   POST /stores/:host/commands/:id/result     agent command result (mesh-only)
//   GET  /stores, /stores/:host/state, /stores/events, /stores/audit     reads for the apps (normal auth)
//   POST /mcp/stores                           MCP (JSON-RPC over HTTP), tools in shared/libs/stores-mcp.ts
// The state is in memory: every agent re-reports each poll, so a restart heals within one interval.
import { FastifyPluginAsync } from "fastify";
import { readFileSync } from "node:fs";
import { Stores, parseReport, callerOf, isMeshWrite } from "../../shared/libs/stores.ts";
import { callTool, toolList, patchProtectionText, INFRA_REPO, type Deps } from "../../shared/libs/stores-mcp.ts";
import { handleRpc } from "../../shared/libs/stores-rpc.ts";
import { getConfigPath } from "../../shared/libs/paths.js";
import { hostKeysOf } from "../../shared/libs/config.js";
import { ghHeaders } from "./shipProgress.js";

const GH = "https://api.github.com";
export const stores = new Stores();

function consolidated(): any { try { return JSON.parse(readFileSync(getConfigPath(), "utf-8")); } catch { return {}; } }
function declaredHosts(): string[] {
  const declared = Object.keys(consolidated()._home_manager?.vms ?? {});
  return [...new Set([...declared, ...stores.reports.keys()])].sort();
}
function readDeclared(vm: string): Record<string, unknown> {
  const p = consolidated()._home_manager?.vms?.[vm]?.protection ?? {};
  return Object.fromEntries(Object.entries(p).filter(([k]) => k.startsWith("c3_store_")));
}

function deps(): Deps {
  const token = () => process.env.GITHUB_TOKEN;
  return {
    stores, declaredHosts, readDeclared,
    dispatch: async (repo, workflow, inputs) => {
      const t = token();
      if (!t) return { ok: false, status: 501, detail: "GITHUB_TOKEN not configured on the API" };
      const r = await fetch(`${GH}/repos/${repo}/actions/workflows/${workflow}/dispatches`, { method: "POST", headers: { ...ghHeaders(t), "content-type": "application/json" }, body: JSON.stringify({ ref: "main", inputs }), signal: AbortSignal.timeout(15000) });
      return { ok: r.status === 204, status: r.status, detail: r.status === 204 ? undefined : (await r.text().catch(() => "")).slice(0, 300) };
    },
    findRun: async (repo, workflow, sinceS) => {
      await new Promise((r) => setTimeout(r, 3000));
      const r = await fetch(`${GH}/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=5`, { headers: ghHeaders(token()), signal: AbortSignal.timeout(15000) });
      const j: any = await r.json().catch(() => ({}));
      const run = (j.workflow_runs ?? []).find((x: any) => Date.parse(x.created_at) / 1000 >= sinceS);
      return { run_id: run?.id ?? null, url: run?.html_url ?? `https://github.com/${repo}/actions/workflows/${workflow}` };
    },
    commitDeclared: async (vm, patch, message) => {
      const t = token();
      if (!t) throw new Error("GITHUB_TOKEN not configured on the API");
      const path = `b_infra/nixhm-sudo-${vm}/src/build.json`;
      const g = await fetch(`${GH}/repos/${INFRA_REPO}/contents/${path}?ref=main`, { headers: ghHeaders(t), signal: AbortSignal.timeout(15000) });
      if (!g.ok) throw new Error(`read ${path}: ${g.status}`);
      const f: any = await g.json();
      const next = patchProtectionText(Buffer.from(f.content, "base64").toString("utf8"), patch as Record<string, boolean | number>);
      const p = await fetch(`${GH}/repos/${INFRA_REPO}/contents/${path}`, { method: "PUT", headers: { ...ghHeaders(t), "content-type": "application/json" }, body: JSON.stringify({ message, content: Buffer.from(next).toString("base64"), sha: f.sha, branch: "main" }), signal: AbortSignal.timeout(20000) });
      if (!p.ok) throw new Error(`commit ${path}: ${p.status} ${(await p.text()).slice(0, 200)}`);
      return { commit: ((await p.json()) as any).commit?.sha ?? "" };
    },
  };
}

export const registerStoresRoutes: FastifyPluginAsync = async (app) => {
  const meshOnly = (req: any, reply: any): boolean => {
    if (isMeshWrite(req.ip, req.headers)) return true;
    reply.code(403).send({ error: "mesh-only endpoint: the c3-stored agents report over the mesh, never through the public route" });
    return false;
  };

  app.post<{ Params: { host: string } }>("/stores/:host/state", { schema: { tags: ["stores"], summary: "#2150 c3-stored report (mesh-only)" } }, async (req, reply) => {
    if (!meshOnly(req, reply)) return;
    const p = parseReport(req.body);
    if (!p.ok) return reply.code(400).send({ error: "invalid report", issues: p.errors });
    if (p.report.host !== req.params.host) return reply.code(400).send({ error: "host in the body differs from the path" });
    return { ok: true, ...stores.ingest(p.report) };
  });

  app.get<{ Params: { host: string } }>("/stores/:host/commands", { schema: { tags: ["stores"], summary: "#2150 agent command poll (mesh-only)" } }, async (req, reply) => {
    if (!meshOnly(req, reply)) return;
    return { commands: stores.takeCommands(req.params.host) };
  });

  app.post<{ Params: { host: string; id: string }; Body: { ok?: boolean; detail?: string } }>("/stores/:host/commands/:id/result", { schema: { tags: ["stores"], summary: "#2150 agent command result (mesh-only)" } }, async (req, reply) => {
    if (!meshOnly(req, reply)) return;
    const found = stores.finishCommand(req.params.host, req.params.id, req.body?.ok === true, String(req.body?.detail ?? ""));
    return found ? { ok: true } : reply.code(404).send({ error: "unknown command" });
  });

  app.get("/stores", { schema: { tags: ["stores"], summary: "#2150 hosts with their c3-stored report summary" } }, async () => {
    const out = await callTool("store.hosts.list", {}, { kind: "mesh", who: "rest" }, deps());
    return out;
  });
  app.get<{ Params: { host: string } }>("/stores/:host/state", { schema: { tags: ["stores"], summary: "#2150 last report of one host (catalog, installed, latest, stages)" } }, async (req, reply) => {
    // #2201 the declared id and the declared alias are the same host: the report is found under either spelling
    const key = hostKeysOf(req.params.host).find((k) => stores.reports.get(k));
    const e = key !== undefined ? stores.reports.get(key) : undefined;
    if (!e || key === undefined) return reply.code(404).send({ error: `no report from ${req.params.host}` });
    return { ...e.report, received_at: e.received_at, ...stores.staleness(key) };
  });
  app.get<{ Querystring: { cursor?: string; host?: string } }>("/stores/events", { schema: { tags: ["stores"], summary: "#2150 change feed (cursor)" } }, async (req) => stores.eventsSince(Number(req.query.cursor) || 0, 200, req.query.host));
  app.get("/stores/audit", { schema: { tags: ["stores"], summary: "#2150 audit trail of MCP writes" } }, async () => ({ audit: stores.audit.slice(-200) }));

  app.post("/mcp/stores", { schema: { tags: ["stores"], summary: "#2150 c3-store MCP (JSON-RPC over HTTP)" } }, async (req, reply) => {
    const caller = callerOf(req.ip, req.headers);
    const res = await handleRpc(req.body, caller, deps(), toolList());
    if (res === null) return reply.code(202).send();
    return res;
  });
  app.get("/mcp/stores", async (_req, reply) => reply.code(405).header("allow", "POST").send({ error: "POST JSON-RPC here" }));
};
