// ── Observability Routes — "How it's doing" ──
// Health, profiling, diagnostics, testing, alerting, database

import { parseDeployEvent } from "../../shared/libs/deploy-history-remote.ts";
import { runShipIngest } from "../../shared/libs/ship-ingest-live.ts";
import { HOST_SERIES, downsample } from "../../shared/libs/host-probe.ts";
import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  healthAlive,
  healthDeclared,
  healthDeployed,
  healthDrift,
  healthStatus,
  checkTier1All,
  checkTier2All,
  checkTier3All,
  checkUp,
  checkHealth,
  checkReach,
} from "../../shared/libs/health.js";
import {
  up, upAll, upAllContainers,
  health, healthAll,
  profile, profileAllServices, profileAllContainers,
} from "../../shared/libs/obs.js";
import { cacheRead, cachePrune, startCacheCleanup } from "../../shared/libs/cache.js";
import { profileContainer, profileVm } from "../../shared/libs/diagnostics.js";
import { runTestSuite } from "../../shared/libs/tests.js";
import { getContainerLog, getVmStatus, getReport } from "../../shared/libs/files.js";
import {
  sendNotification,
  alertHealthDown,
  alertHealthRecovered,
  alertCertExpiring,
  alertDiskFull,
} from "../../shared/libs/notify.js";
import {
  getHealthHistory,
  getServiceEvents,
  queryMetricSeries,
  getLatestServiceEvents,
  getUptimeReport,
  getAuditLog,
  getDeployHistory,
  recordDeploy,
  getAlertState,
  updateAlertState,
  pruneOldRecords,
  getIncidents,
  getIncident,
  applyIncidentPlan,
} from "../../shared/libs/db.js";
import { resolveVmId, getConfig } from "../../shared/libs/config.js";
import { endpointList, filterEndpoints } from "../../shared/libs/endpoint-list.js";
import { DAGU_API, DAGU_API_PATH, daguHeaders } from "../../shared/libs/ops.js";
import { pollerEvents, getLastFleetHealthSnapshot, getTickTimings, getHostReadings, getLastPaths, getLastEdge, type FleetHealthSnapshot } from "../../shared/libs/poller.js";
import { phaseSummary } from "../../shared/libs/tick-phases.js";
import { SEVERITIES, durationS, reconcile, sortIncidents, type Severity } from "../../shared/libs/incidents.js";
import { classifyExpiry, collectTlsExpiry, sortTlsRows, tlsHosts, type TlsRow } from "../../shared/libs/tls-expiry.js";
import { realProbes } from "../mailLive.js";
import { latencySeries, latestPerVm, uptimeWindowHours } from "../../shared/libs/health-history.js";
import { restartHistory, serviceUptime } from "../../shared/libs/service-events.js";

// ── Zod schemas for validated endpoints ──

const sendSchema = z.object({
  title: z.string(),
  message: z.string(),
  priority: z.enum(["min", "low", "default", "high", "urgent"]).optional(),
  tags: z.array(z.string()).optional(),
});

const healthDownSchema = z.object({
  target: z.string(),
  details: z.string().optional(),
});

const healthRecoveredSchema = z.object({
  target: z.string(),
});

const certExpiringSchema = z.object({
  domain: z.string(),
  daysRemaining: z.number(),
});

const diskFullSchema = z.object({
  vm: z.string(),
  percent: z.string(),
});

const healthHistorySchema = z.object({
  vm: z.string(),
  limit: z.number().optional(),
});

const uptimeReportSchema = z.object({
  vm: z.string(),
  days: z.number().optional(),
  hours: z.number().optional(),
});

const auditLogSchema = z.object({
  tool: z.string().optional(),
  target: z.string().optional(),
  limit: z.number().optional(),
});

const deployHistorySchema = z.object({
  service: z.string().optional(),
  limit: z.number().optional(),
});

const alertStateSchema = z.object({
  vm: z.string(),
});

const alertUpdateSchema = z.object({
  vm: z.string(),
  status: z.string(),
  notified: z.boolean(),
});

const pruneSchema = z.object({
  days: z.number().optional(),
});

type SuiteName = "connectivity" | "dns" | "tls" | "routes" | "containers" | "wireguard" | "full" | "deploy";
const VALID_SUITES = new Set<string>(["connectivity", "dns", "tls", "routes", "containers", "wireguard", "full", "deploy"]);

const P_vmId = { type: "object" as const, properties: { vmId: { type: "string" as const } }, required: ["vmId"] };
const P_target = { type: "object" as const, properties: { target: { type: "string" as const } }, required: ["target"] };
const P_container = { type: "object" as const, properties: { container: { type: "string" as const } }, required: ["container"] };
const P_suite = { type: "object" as const, properties: { suite: { type: "string" as const } }, required: ["suite"] };
const P_suiteTarget = { type: "object" as const, properties: { suite: { type: "string" as const }, target: { type: "string" as const } }, required: ["suite", "target"] };
const P_vmContainer = { type: "object" as const, properties: { vmId: { type: "string" as const }, container: { type: "string" as const } }, required: ["vmId", "container"] };
const P_type = { type: "object" as const, properties: { type: { type: "string" as const } }, required: ["type"] };

export const registerObservabilityRoutes: FastifyPluginAsync = async (app) => {
  // ── Health (from health.ts) ──

  app.get("/health", { schema: { tags: ["Observability"] } }, async () => {
    return healthAlive();
  });

  app.get("/health/declared", { schema: { tags: ["Observability"] } }, async () => {
    return healthDeclared();
  });

  app.get("/health/deployed", { schema: { tags: ["Observability"] } }, async () => {
    return healthDeployed();
  });

  app.get<{ Params: { vmId: string } }>(
    "/health/deployed/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return healthDeployed(vmId);
    },
  );

  app.get("/health/drift", { schema: { tags: ["Observability"] } }, async () => {
    return healthDrift();
  });

  app.get("/health/status", { schema: { tags: ["Observability"] } }, async () => {
    return healthStatus();
  });

  app.get<{ Params: { vmId: string } }>(
    "/health/status/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return healthStatus(vmId);
    },
  );

  // Tiered health
  app.get("/health/tier1", { schema: { tags: ["Observability"] } }, async () => {
    return checkTier1All();
  });

  app.get<{ Params: { vmId: string } }>(
    "/health/tier1/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return checkTier1All(vmId);
    },
  );

  app.get("/health/tier2", { schema: { tags: ["Observability"] } }, async () => {
    return checkTier2All();
  });

  app.get<{ Params: { vmId: string } }>(
    "/health/tier2/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return checkTier2All(vmId);
    },
  );

  app.get("/health/tier3", { schema: { tags: ["Observability"] } }, async () => {
    return checkTier3All();
  });

  app.get<{ Params: { vmId: string } }>(
    "/health/tier3/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return checkTier3All(vmId);
    },
  );

  // ── Generic /up and /health — works for VMs, services, and containers ──

  app.get<{ Params: { target: string } }>(
    "/up/:target",
    {
      schema: {
        tags: ["Observability"],
        params: P_target,
        summary: "Quick TCP check — is the target up? (VM, service, or container)",
        description: "Fast check: VM=ssh-keyscan, service=VM reachable+containers running, container=docker state",
      },
    },
    async (req) => {
      return checkUp(req.params.target);
    },
  );

  app.get<{ Params: { target: string } }>(
    "/health/:target",
    {
      schema: {
        tags: ["Observability"],
        params: P_target,
        summary: "Full health check — SSH + docker health (VM, service, or container)",
        description: "Deep check: VM=full SSH auth, service=SSH+docker inspect health, container=docker health status",
      },
    },
    async (req) => {
      return checkHealth(req.params.target);
    },
  );

  app.get<{ Params: { target: string } }>(
    "/reach/:target",
    {
      schema: {
        tags: ["Observability"],
        params: P_target,
        summary: "Route reachability — probe HTTPS/HTTP/TCP through Caddy",
        description: "Tests actual route: looks up service domain from topology, probes HTTPS → HTTP → TCP. Verifies the full path (Cloudflare → Caddy → service) is working.",
      },
    },
    async (req) => {
      return checkReach(req.params.target);
    },
  );

  // ── Profiling (from profiling.ts) ──

  app.get<{ Params: { container: string } }>(
    "/profiling/:container",
    { schema: { tags: ["Observability"], params: P_container } },
    async (req) => {
      return profileContainer(req.params.container);
    },
  );

  app.get<{ Params: { vmId: string } }>(
    "/profiling/vm/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return profileVm(vmId);
    },
  );

  // ── Tests (from tests.ts) ──

  app.get<{ Params: { suite: string } }>(
    "/tests/run/:suite",
    { schema: { tags: ["Observability"], params: P_suite } },
    async (req, reply) => {
      const { suite } = req.params;
      if (!VALID_SUITES.has(suite)) {
        reply.code(400).send({ error: `Invalid suite: ${suite}. Valid: ${Array.from(VALID_SUITES).join(", ")}` });
        return;
      }
      return runTestSuite(suite as SuiteName);
    },
  );

  app.get<{ Params: { suite: string; target: string } }>(
    "/tests/run/:suite/:target",
    { schema: { tags: ["Observability"], params: P_suiteTarget } },
    async (req, reply) => {
      const { suite, target } = req.params;
      if (!VALID_SUITES.has(suite)) {
        reply.code(400).send({ error: `Invalid suite: ${suite}. Valid: ${Array.from(VALID_SUITES).join(", ")}` });
        return;
      }
      return runTestSuite(suite as SuiteName, target);
    },
  );

  // Convenience shortcuts
  for (const suite of VALID_SUITES) {
    app.get(`/tests/${suite}`, { schema: { tags: ["Observability"] } }, async () => {
      return runTestSuite(suite as SuiteName);
    });
  }

  // ── Workflows (GitHub Actions) ──

  app.get("/workflows", { schema: { tags: ["Observability"] } }, async () => {
    try {
      const resp = await fetch(
        "https://api.github.com/repos/diegonmarcos/cloudy-t-infra/actions/runs?per_page=15",
        { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(10000) },
      );
      if (!resp.ok) return { runs: [], error: `GitHub API ${resp.status}` };
      const data = await resp.json() as { workflow_runs: Array<Record<string, unknown>> };
      return {
        runs: (data.workflow_runs || []).map((r: Record<string, unknown>) => ({
          name: r.name,
          branch: r.head_branch,
          status: r.status,
          conclusion: r.conclusion,
          created_at: r.created_at,
          url: r.html_url,
        })),
      };
    } catch (e: unknown) {
      return { runs: [], error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Workflows (Dagu DAGs) ──

  app.get("/workflows/dagu", { schema: { tags: ["Observability"] } }, async () => {
    try {
      // Was hardcoded to /api/v2/dags — confirmed live against the deployed
      // server (2026-09-06) that path answers the SPA's index.html (HTTP 200
      // text/html), not JSON, because the deployed Dagu serves its REST API
      // at /api/v1 (the SPA's own getConfig() reports apiURL: "/api/v1").
      // resp.json() below was throwing on every call and this endpoint has
      // been silently returning `{dags: [], error: ...}` regardless of
      // what Dagu actually has registered. DAGU_API_PATH already resolves
      // to the correct, data-driven base path (shared/libs/ops.ts) — this
      // was the one caller still bypassing it with its own hardcoded guess.
      const resp = await fetch(
        `${DAGU_API}${DAGU_API_PATH}/dags`,
        { signal: AbortSignal.timeout(10000), headers: daguHeaders() },
      );
      if (!resp.ok) return { dags: [], error: `Dagu API ${resp.status}` };
      const data = await resp.json() as { dags?: Array<Record<string, unknown>> };
      return {
        dags: (data.dags || []).map((d: Record<string, unknown>) => {
          const dag = d.dag as Record<string, unknown> | undefined;
          const run = d.latestDAGRun as Record<string, unknown> | undefined;
          return {
            name: dag?.name ?? d.fileName,
            schedule: dag?.schedule ? (dag.schedule as Array<Record<string, unknown>>).map((s) => s.expression).join(", ") : "",
            status: run?.statusLabel ?? null,
            startedAt: run?.startedAt ?? null,
            finishedAt: run?.finishedAt ?? null,
            dagRunId: run?.dagRunId ?? null,
            suspended: d.suspended ?? false,
          };
        }),
      };
    } catch (e: unknown) {
      return { dags: [], error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Files: logs, status, reports (from files.ts) ──

  app.get<{ Params: { vmId: string; container: string }; Querystring: { lines?: string; since?: string } }>(
    "/files/logs/:vmId/:container",
    { schema: { tags: ["Observability"], params: P_vmContainer } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      const lines = req.query.lines ? parseInt(req.query.lines, 10) : undefined;
      return { content: getContainerLog(vmId, req.params.container, lines, req.query.since) };
    },
  );

  app.get<{ Params: { vmId: string } }>(
    "/files/status/:vmId",
    { schema: { tags: ["Observability"], params: P_vmId } },
    async (req) => {
      const vmId = resolveVmId(req.params.vmId);
      return { content: getVmStatus(vmId) };
    },
  );

  app.get<{ Params: { type: string } }>(
    "/files/report/:type",
    { schema: { tags: ["Observability"], params: P_type } },
    async (req) => {
      return { content: getReport(req.params.type) };
    },
  );

  // ── Notifications (from notify.ts) ──

  app.post(
    "/notify/send",
    {
      schema: {
        tags: ["Observability"],
        summary: "Send a push notification",
        body: zodToJsonSchema(sendSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const data = sendSchema.parse(req.body);
      return sendNotification(data);
    }
  );

  app.post(
    "/notify/health/down",
    {
      schema: {
        tags: ["Observability"],
        summary: "Alert for VM/service down",
        body: zodToJsonSchema(healthDownSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { target, details } = healthDownSchema.parse(req.body);
      return alertHealthDown(target, details ?? "");
    }
  );

  app.post(
    "/notify/health/recovered",
    {
      schema: {
        tags: ["Observability"],
        summary: "Alert for VM/service recovery",
        body: zodToJsonSchema(healthRecoveredSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { target } = healthRecoveredSchema.parse(req.body);
      return alertHealthRecovered(target);
    }
  );

  app.post(
    "/notify/cert/expiring",
    {
      schema: {
        tags: ["Observability"],
        summary: "Alert for expiring TLS certificate",
        body: zodToJsonSchema(certExpiringSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { domain, daysRemaining } = certExpiringSchema.parse(req.body);
      return alertCertExpiring(domain, daysRemaining);
    }
  );

  app.post(
    "/notify/disk/full",
    {
      schema: {
        tags: ["Observability"],
        summary: "Alert for disk space warning",
        body: zodToJsonSchema(diskFullSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { vm, percent } = diskFullSchema.parse(req.body);
      return alertDiskFull(vm, percent);
    }
  );

  // ── Database (from database.ts) ──

  app.get(
    "/db/health/history",
    {
      schema: {
        tags: ["Observability"],
        summary: "Get health check history for a VM",
        querystring: zodToJsonSchema(healthHistorySchema),
        response: { 200: { type: "array" } },
      },
    },
    async (req) => {
      const { vm, limit } = healthHistorySchema.parse(req.query);
      return getHealthHistory({ vm, limit });
    }
  );

  app.get(
    "/db/uptime/report",
    {
      schema: {
        tags: ["Observability"],
        summary: "Get uptime statistics for a VM",
        querystring: zodToJsonSchema(uptimeReportSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      // #1977 `days` is days: it used to reach getUptimeReport as its `hours` argument (days=7 read 7 hours).
      const { vm, days, hours } = uptimeReportSchema.parse(req.query);
      return getUptimeReport(vm, uptimeWindowHours({ days, hours }));
    }
  );

  app.get(
    "/db/audit",
    {
      schema: {
        tags: ["Observability"],
        summary: "Get audit log entries",
        querystring: zodToJsonSchema(auditLogSchema),
        response: { 200: { type: "array" } },
      },
    },
    async (req) => {
      const { tool, limit } = auditLogSchema.parse(req.query);
      return getAuditLog({ tool, limit });
    }
  );

  app.get(
    "/db/deploy/history",
    {
      schema: {
        tags: ["Observability"],
        summary: "Get deployment history",
        querystring: zodToJsonSchema(deployHistorySchema),
        response: { 200: { type: "array" } },
      },
    },
    async (req) => {
      const { service, limit } = deployHistorySchema.parse(req.query);
      // #2208 ?ingest=1 reads the finished Ship runs into the history first (idempotent: written once per run), so a caller can prove the latest Ship is in
      if ((req.query as { ingest?: string }).ingest === "1") await runShipIngest({ pages: 2 }).catch(() => undefined);
      return getDeployHistory({ service, limit });
    }
  );

  // #2201 the single writer path of the deploy history: the MCP deploy tool posts here (mesh) instead of writing its own sqlite
  app.post(
    "/db/deploy/history",
    { schema: { tags: ["Observability"], summary: "Record one deploy event (service, step, success, duration_ms, output)" } },
    async (req, reply) => {
      let ev;
      try { ev = parseDeployEvent(req.body); } catch (e) { return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) }); }
      recordDeploy(ev.service, ev.step, ev.success, ev.duration_ms ?? undefined, ev.output ?? undefined);
      return { ok: true };
    }
  );

  app.get(
    "/db/alert/state",
    {
      schema: {
        tags: ["Observability"],
        summary: "Get current alert state",
        querystring: zodToJsonSchema(alertStateSchema),
        response: { 200: { type: "object", nullable: true } },
      },
    },
    async (req) => {
      const { vm } = alertStateSchema.parse(req.query);
      return getAlertState(vm);
    }
  );

  app.post(
    "/db/alert/update",
    {
      schema: {
        tags: ["Observability"],
        summary: "Update alert state",
        body: zodToJsonSchema(alertUpdateSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { vm, status, notified } = alertUpdateSchema.parse(req.body);
      updateAlertState(vm, status, notified);
      return { ok: true, vm, status, notified };
    }
  );

  app.post(
    "/db/prune",
    {
      schema: {
        tags: ["Observability"],
        summary: "Remove old records from database",
        body: zodToJsonSchema(pruneSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { days } = pruneSchema.parse(req.body);
      const result = pruneOldRecords(days);
      return { ok: true, ...result };
    }
  );

  // ── v2: Async observability engine ──────────────────────────────────────

  startCacheCleanup();

  // UP
  app.get("/v2/up/:target", {
    schema: { tags: ["Observability v2"], summary: "Fast UP check (TCP+HTTP+ping+docker)", params: P_target },
  }, async (req) => up((req.params as { target: string }).target));

  app.get("/v2/up/all-services", {
    schema: { tags: ["Observability v2"], summary: "UP check all services in parallel" },
  }, async () => upAll());

  app.get("/v2/up/all-containers", {
    schema: { tags: ["Observability v2"], summary: "UP check all containers in parallel" },
  }, async () => upAllContainers());

  // HEALTH
  app.get("/v2/health/:target", {
    schema: { tags: ["Observability v2"], summary: "Health check with auto-profiling on failure", params: P_target },
  }, async (req) => health((req.params as { target: string }).target));

  // #1977 health history: the poller writes one health_checks row per VM per tick (health-history.ts)
  const num = (v: unknown): number | undefined => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  /** A VM id or alias -> the poller's VM id; an unknown name is kept as given (its history is simply empty). */
  const vmOf = (v: string): string => { try { return resolveVmId(v); } catch { return v; } };
  const sinceIso = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

  app.get("/v2/health/history", {
    schema: { tags: ["Observability v2"], summary: "#1977 per-VM health history rows (reachable, latency, memory, disk, containers, error), newest first" },
  }, async (req) => {
    const q = req.query as { vm?: string; hours?: string; days?: string; limit?: string };
    const windowHours = uptimeWindowHours({ days: num(q.days), hours: num(q.hours) });
    const vm = q.vm ? vmOf(q.vm) : undefined;
    const limit = Math.min(10_000, Math.max(1, num(q.limit) ?? 1000));
    return { vm: vm ?? null, windowHours, rows: getHealthHistory({ vm, since: sinceIso(windowHours), limit }) };
  });

  app.get("/v2/health/uptime", {
    schema: { tags: ["Observability v2"], summary: "#1977 uptime per VM over a window (days or hours, default 24 h)" },
  }, async (req) => {
    const q = req.query as { vm?: string; hours?: string; days?: string };
    const windowHours = uptimeWindowHours({ days: num(q.days), hours: num(q.hours) });
    const vm = q.vm ? vmOf(q.vm) : undefined;
    return { windowHours, vms: getUptimeReport(vm, windowHours) };
  });

  app.get("/v2/health/latency", {
    schema: { tags: ["Observability v2"], summary: "#1977 latency series of one VM (oldest first) with p50/p95/max" },
  }, async (req, reply) => {
    const q = req.query as { vm?: string; hours?: string; days?: string };
    if (!q.vm) return reply.code(400).send({ error: "vm is required" });
    const vm = vmOf(q.vm);
    const windowHours = uptimeWindowHours({ days: num(q.days), hours: num(q.hours) });
    return { vm, windowHours, ...latencySeries(getHealthHistory({ vm, since: sinceIso(windowHours), limit: 10_000 })) };
  });

  app.get("/v2/health/memory", {
    schema: { tags: ["Observability v2"], summary: "#1977 live memory per VM: the newest poller reading of each VM (free -m), with its age" },
  }, async () => {
    const latest = latestPerVm(getHealthHistory({ since: sinceIso(1), limit: 10_000 }), Date.now());
    return { vms: latest.map((r) => ({ vm: r.vm, ts: r.ts, age_s: r.age_s, reachable: r.reachable, mem: r.mem, error: r.error })) };
  });

  app.get("/v2/health/snapshot", {
    schema: { tags: ["Observability v2"], summary: "#1977 the last fleet health snapshot of the poller (the same object /stream/health pushes)" },
  }, async () => {
    const snap = getLastFleetHealthSnapshot();
    return snap
      ? { snapshot: snap, age_s: Math.max(0, Math.round((Date.now() - Date.parse(snap.timestamp)) / 1000)) }
      : { snapshot: null, age_s: null, reason: "the poller has not completed a tick since the API started" };
  });

  app.get("/v2/health/hosts", {
    schema: { tags: ["Observability v2"], summary: "#2248 per host: load, CPU, IO wait, memory, disk (with the declared floor), net, conntrack now, and their series over ?hours=24" },
  }, async (req) => {
    const hours = Math.min(720, Math.max(1, num((req.query as { hours?: string }).hours) ?? 24));
    const to = Date.now(), from = to - hours * 3600_000;
    const snap = getLastFleetHealthSnapshot();
    const readings = getHostReadings();
    const vms = getConfig().vms as Record<string, { wg_ip?: string; ssh_alias?: string; gha?: { min_free_gb?: number } }>;
    return {
      at: snap?.timestamp ?? null, hours,
      hosts: Object.entries(vms).filter(([id, v]) => id !== "local" && id !== "all" && v.wg_ip).map(([id, v]) => {
        const s = snap?.vms.find((x) => x.vm === id);
        const h = readings.get(id);
        return {
          vm: id, alias: v.ssh_alias ?? id, reachable: s?.reachable ?? null, error: s?.error ?? null,
          cores: h?.cores ?? null, load1: h?.load1 ?? null, load5: h?.load5 ?? null, load15: h?.load15 ?? null,
          cpu_pct: h?.cpuPct ?? null, iowait_pct: h?.iowaitPct ?? null, net_mbit: h?.netMbit ?? null,
          conntrack: h?.conntrack ?? null, conntrack_max: h?.conntrackMax ?? null,
          mem_used_mb: s?.mem?.usedMb ?? null, mem_total_mb: s?.mem?.totalMb ?? null,
          disk_used_bytes: h?.diskUsed ?? null, disk_total_bytes: h?.diskTotal ?? null,
          disk_floor_gb: v.gha?.min_free_gb ?? null,
          series: Object.fromEntries(HOST_SERIES.map((m) => [m, downsample(queryMetricSeries(id, m, new Date(from).toISOString(), new Date(to).toISOString()), from, to)])),
        };
      }),
    };
  });

  app.get("/v2/health/paths", {
    schema: { tags: ["Observability v2"], summary: "#2248 mesh path matrix: every VM's pings of every other (IPv6, IPv4), its public edge time, mesh DNS time and v6 listeners" },
  }, async () => getLastPaths() ?? { at: null, sources: [], devices: [], reason: "no path probe has completed since the API started" });

  app.get("/v2/health/edge", {
    schema: { tags: ["Observability v2"], summary: "#2248 the edge's (Caddy) status codes of the last 15 minutes, in all and per host, most 5xx first" },
  }, async () => getLastEdge() ?? { at: null, status: null, reason: "the edge log has not been read since the API started" });

  // #1977 per-SERVICE history: the poller stores one service_events row per container CHANGE (service-events.ts)
  app.get("/v2/health/services/history", {
    schema: { tags: ["Observability v2"], summary: "#1977 per-service (container) events: first seen, state change, restart, OOM kill, gone; newest first" },
  }, async (req) => {
    const q = req.query as { vm?: string; name?: string; kind?: string; hours?: string; days?: string; limit?: string };
    const windowHours = uptimeWindowHours({ days: num(q.days), hours: num(q.hours) });
    const vm = q.vm ? vmOf(q.vm) : undefined;
    const kinds = q.kind ? q.kind.split(",").map((k) => k.trim()).filter((k) => k !== "") : undefined;
    const limit = Math.min(10_000, Math.max(1, num(q.limit) ?? 1000));
    return { vm: vm ?? null, name: q.name ?? null, windowHours, events: getServiceEvents({ vm, name: q.name, kinds, since: sinceIso(windowHours), limit }) };
  });

  app.get("/v2/health/services/uptime", {
    schema: { tags: ["Observability v2"], summary: "#1977 uptime per service (container) over a window: time-weighted running share, restarts, OOM kills, current state" },
  }, async (req) => {
    const q = req.query as { vm?: string; name?: string; hours?: string; days?: string };
    const windowHours = uptimeWindowHours({ days: num(q.days), hours: num(q.hours) });
    const vm = q.vm ? vmOf(q.vm) : undefined;
    const from = sinceIso(windowHours);
    const to = new Date().toISOString();
    // the state at the window start is the newest event before it; the events inside the window follow
    const events = [...getLatestServiceEvents(from, vm, q.name), ...getServiceEvents({ vm, name: q.name, since: from, limit: 100_000 })];
    return { windowHours, from, to, services: serviceUptime(events, from, to) };
  });

  app.get("/v2/health/services/restarts", {
    schema: { tags: ["Observability v2"], summary: "#1977 restart and OOM-kill history per service (container), newest first" },
  }, async (req) => {
    const q = req.query as { vm?: string; name?: string; hours?: string; days?: string; limit?: string };
    const windowHours = uptimeWindowHours({ days: num(q.days), hours: num(q.hours) });
    const vm = q.vm ? vmOf(q.vm) : undefined;
    const limit = Math.min(10_000, Math.max(1, num(q.limit) ?? 1000));
    return { windowHours, events: restartHistory(getServiceEvents({ vm, name: q.name, kinds: ["restart", "oom"], since: sinceIso(windowHours), limit })) };
  });

  // #1977 endpoint-list: every declared health endpoint (VM, port, health path, mesh URL), read from the
  // service declarations, nothing probed. ?vm= (id or alias), ?service=, ?all=true includes disabled services.
  app.get("/v2/health/endpoints", {
    schema: { tags: ["Observability v2"], summary: "#1977 declared health endpoints per container (vm, port, path, mesh URL); no probing" },
  }, async (req) => {
    const q = req.query as { vm?: string; service?: string; all?: string };
    const vm = q.vm ? vmOf(q.vm) : undefined;
    let services: Record<string, unknown> = {};
    try { services = (getConfig().services ?? {}) as Record<string, unknown>; } catch { services = {}; }
    const endpoints = filterEndpoints(endpointList(services), { vm, service: q.service, all: q.all === "true" });
    return { vm: vm ?? null, service: q.service ?? null, count: endpoints.length, endpoints };
  });

  // #1977 fleet per-phase timings: the poller's last ticks (sample = batched SSH probe of every VM, broadcast,
  // rollup, alerts, incidents) and each VM's probe time, with count/last/p50/p95/max. In memory: empty after a restart.
  app.get("/v2/health/phases", {
    schema: { tags: ["Observability v2"], summary: "#1977 fleet per-phase timings of the poller tick (per phase and per VM: last, p50, p95, max ms) and the last ticks" },
  }, async (req) => {
    const q = req.query as { limit?: string };
    const ticks = getTickTimings(Math.min(1000, Math.max(1, num(q.limit) ?? 30)));
    return { count: ticks.length, summary: phaseSummary(ticks), ticks };
  });

  // #1977 fleet TLS expiry: every declared public hostname's certificate (notAfter, days left, status), worst first.
  // Read live on :443 at most once per 10 min (cached); ?refresh=true forces a read, ?warn_days= / ?crit_days= reclassify.
  let tlsCache: { at: number; rows: TlsRow[] } | null = null;
  app.get("/v2/health/tls", {
    schema: { tags: ["Observability v2"], summary: "#1977 fleet TLS expiry: declared public hostnames, certificate notAfter, days left, ok/warn/critical/expired/error" },
  }, async (req) => {
    const q = req.query as { refresh?: string; warn_days?: string; crit_days?: string; host?: string };
    const warnDays = num(q.warn_days) ?? 21;
    const critDays = num(q.crit_days) ?? 7;
    let services: Record<string, unknown> = {};
    try { services = (getConfig().services ?? {}) as Record<string, unknown>; } catch { services = {}; }
    const hosts = tlsHosts(services).filter((h) => !q.host || h.host === q.host);
    const fresh = tlsCache && Date.now() - tlsCache.at < 600_000 && q.refresh !== "true" && !q.host;
    let rows: TlsRow[];
    if (fresh) rows = tlsCache!.rows;
    else {
      rows = await collectTlsExpiry(hosts, (h, p) => realProbes.cert(h, p), { warnDays: 0, critDays: 0 });
      if (!q.host) tlsCache = { at: Date.now(), rows };
    }
    // classification follows the asked thresholds, the cached read only holds notAfter
    const now = Date.now();
    const out = sortTlsRows(rows.map((r) => (r.not_after ? { ...r, ...classifyExpiry(r.not_after, now, warnDays, critDays) } : r)));
    const counts: Record<string, number> = {};
    for (const r of out) counts[r.status] = (counts[r.status] ?? 0) + 1;
    return { read_at: new Date(fresh ? tlsCache!.at : now).toISOString(), cached: Boolean(fresh), warn_days: warnDays, crit_days: critDays, count: out.length, counts, hosts: out };
  });

  // #1977 incident store: the poller opens one incident per outage (VM unreachable, alert rule breached) and resolves it
  // on the first good observation; operators open/resolve by hand. Open ones are in every window.
  app.get("/v2/incidents", {
    schema: { tags: ["Observability v2"], summary: "#1977 incidents (open first), with duration; ?status=open|resolved ?kind= ?target= ?days=/?hours= (default 7 d) ?limit=" },
  }, async (req) => {
    const q = req.query as { status?: string; kind?: string; target?: string; hours?: string; days?: string; limit?: string };
    const windowHours = uptimeWindowHours({ days: num(q.days) ?? (num(q.hours) === undefined ? 7 : undefined), hours: num(q.hours) });
    const status = q.status === "open" || q.status === "resolved" ? q.status : undefined;
    const limit = Math.min(10_000, Math.max(1, num(q.limit) ?? 500));
    const now = Date.now();
    const rows = sortIncidents(getIncidents({ status, kind: q.kind, target: q.target, since: sinceIso(windowHours), limit }));
    return { windowHours, open: rows.filter((r) => r.status === "open").length, count: rows.length, incidents: rows.map((r) => ({ ...r, duration_s: durationS(r, now) })) };
  });

  app.get("/v2/incidents/:id", {
    schema: { tags: ["Observability v2"], summary: "#1977 one incident by id" },
  }, async (req, reply) => {
    const i = getIncident(Number((req.params as { id: string }).id));
    return i ? { ...i, duration_s: durationS(i, Date.now()) } : reply.code(404).send({ error: "no such incident" });
  });

  app.post("/v2/incidents", {
    schema: { tags: ["Observability v2"], summary: "#1977 open an incident by hand (kind, target, title; severity info|warning|critical; detail). An open incident of the same kind+target is touched instead." },
  }, async (req, reply) => {
    const b = (req.body ?? {}) as { kind?: string; target?: string; title?: string; severity?: string; detail?: string };
    if (!b.kind || !b.target || !b.title) return reply.code(400).send({ error: "kind, target and title are required" });
    if (b.severity && !SEVERITIES.includes(b.severity as Severity)) return reply.code(400).send({ error: `severity must be one of ${SEVERITIES.join(", ")}` });
    const now = new Date().toISOString();
    const plan = reconcile(getIncidents({ status: "open", kind: b.kind, target: b.target, limit: 1 }),
      [{ kind: b.kind, target: b.target, failing: true, severity: (b.severity as Severity) ?? "warning", title: b.title, detail: b.detail, source: "manual" }], now);
    const [opened] = applyIncidentPlan(plan, now);
    const id = opened ?? plan.touch[0]?.id;
    return { opened: opened !== undefined, incident: id === undefined ? null : getIncident(id) };
  });

  app.post("/v2/incidents/:id/resolve", {
    schema: { tags: ["Observability v2"], summary: "#1977 resolve an open incident by hand" },
  }, async (req, reply) => {
    const i = getIncident(Number((req.params as { id: string }).id));
    if (!i) return reply.code(404).send({ error: "no such incident" });
    if (i.status !== "open") return { resolved: false, incident: i };
    applyIncidentPlan({ open: [], touch: [], resolve: [i.id] }, new Date().toISOString());
    return { resolved: true, incident: getIncident(i.id) };
  });

  app.get("/v2/health/all-services", {
    schema: { tags: ["Observability v2"], summary: "Health check all services" },
  }, async () => healthAll());

  // PROFILING
  app.get("/v2/profiling/:target", {
    schema: { tags: ["Observability v2"], summary: "Deep 4-engine profiling", params: P_target },
  }, async (req) => profile((req.params as { target: string }).target));

  app.get("/v2/profiling/all-services", {
    schema: { tags: ["Observability v2"], summary: "Profile all services" },
  }, async () => profileAllServices());

  app.get("/v2/profiling/all-containers", {
    schema: { tags: ["Observability v2"], summary: "Profile all containers" },
  }, async () => profileAllContainers());

  // CACHE
  app.get("/v2/cache", {
    schema: { tags: ["Observability v2"], summary: "List cached results" },
  }, async (req) => {
    const endpoint = (req.query as { endpoint?: string }).endpoint;
    const target = (req.query as { target?: string }).target;
    const limit = parseInt((req.query as { limit?: string }).limit ?? "10", 10);
    return cacheRead(endpoint ?? "*", target ?? "*", limit);
  });

  app.get("/v2/cache/:endpoint/:target", {
    schema: { tags: ["Observability v2"], summary: "Get cached results for endpoint+target" },
  }, async (req) => {
    const { endpoint, target } = req.params as { endpoint: string; target: string };
    return cacheRead(endpoint, target, 10);
  });

  app.post("/v2/cache/prune", {
    schema: { tags: ["Observability v2"], summary: "Prune cached files older than 7 days" },
  }, async () => {
    const pruned = cachePrune();
    return { ok: true, pruned };
  });

  // ── SLO: uptime % vs target + error budget, derived from getUptimeReport ──
  // (same uptime source as /db/uptime/report above — not refetched independently)

  const DEFAULT_SLO_TARGET = 99.9;
  const DEFAULT_SLO_HOURS = 24 * 30; // 30d window

  function computeSlo(vm: string | undefined, targetPercent: number, hours: number) {
    const rows = getUptimeReport(vm, hours);
    return rows.map((r) => {
      const errorBudgetPercent = 100 - targetPercent; // allowed downtime %, e.g. 0.1
      const consumedPercent = Math.max(0, 100 - r.uptimePercent);
      const remainingPercent = errorBudgetPercent - consumedPercent;
      const remainingBudgetPercentOfBudget = errorBudgetPercent > 0
        ? Math.round((remainingPercent / errorBudgetPercent) * 10000) / 100
        : null;
      return {
        vm: r.vm,
        target: targetPercent,
        uptimePercent: r.uptimePercent,
        checks: r.checks,
        windowHours: hours,
        errorBudgetPercent,
        errorBudgetConsumedPercent: Math.round(consumedPercent * 10000) / 10000,
        errorBudgetRemainingPercent: Math.round(remainingPercent * 10000) / 10000,
        errorBudgetRemainingPercentOfBudget: remainingBudgetPercentOfBudget,
        breached: remainingPercent < 0,
      };
    });
  }

  app.get<{ Querystring: { target?: string; hours?: string } }>(
    "/slo",
    {
      schema: {
        tags: ["Observability"],
        summary: "Uptime % vs target + error budget remaining, for every VM",
        querystring: {
          type: "object" as const,
          properties: {
            target: { type: "string" as const, description: "SLO target percent, default 99.9" },
            hours: { type: "string" as const, description: "Lookback window in hours, default 720 (30d)" },
          },
        },
      },
    },
    async (req) => {
      const target = req.query.target ? parseFloat(req.query.target) : DEFAULT_SLO_TARGET;
      const hours = req.query.hours ? parseInt(req.query.hours, 10) : DEFAULT_SLO_HOURS;
      return { slos: computeSlo(undefined, target, hours) };
    },
  );

  app.get<{ Params: { service: string }; Querystring: { target?: string; hours?: string } }>(
    "/slo/:service",
    {
      schema: {
        tags: ["Observability"],
        summary: "Uptime % vs target + error budget remaining, for one service/VM",
        params: { type: "object" as const, properties: { service: { type: "string" as const } }, required: ["service"] },
        querystring: {
          type: "object" as const,
          properties: {
            target: { type: "string" as const },
            hours: { type: "string" as const },
          },
        },
      },
    },
    async (req, reply) => {
      const target = req.query.target ? parseFloat(req.query.target) : DEFAULT_SLO_TARGET;
      const hours = req.query.hours ? parseInt(req.query.hours, 10) : DEFAULT_SLO_HOURS;
      const slos = computeSlo(req.params.service, target, hours);
      if (slos.length === 0) {
        reply.code(404).send({ error: `No health-check history for ${req.params.service}` });
        return;
      }
      return slos[0];
    },
  );

  // ── SSE: fleet health pushed on the shared poller tick ──
  // Same hook pattern as the metrics sampler / alert evaluator: subscribe to
  // pollerEvents ("health" is emitted once per tick in poller.ts's runTick()),
  // no separate interval is started here.

  app.get("/stream/health", { schema: { tags: ["Observability"], summary: "SSE stream of fleet health snapshots, pushed on each poller tick" } }, async (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const write = (snapshot: FleetHealthSnapshot) => {
      reply.raw.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    };

    const last = getLastFleetHealthSnapshot();
    if (last) write(last);

    const onHealth = (snapshot: FleetHealthSnapshot) => write(snapshot);
    pollerEvents.on("health", onHealth);

    req.raw.on("close", () => {
      pollerEvents.off("health", onHealth);
    });
  });
};
