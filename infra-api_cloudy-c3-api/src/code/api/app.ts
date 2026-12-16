import Fastify from "fastify";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { authPlugin } from "./plugins/auth.js";
import { errorHandler } from "./plugins/error-handler.js";

// ── 6 Pillars ────────────────────────────────────
import { registerInventoryRoutes } from "./routes/inventory.js";
import { registerOperationsRoutes } from "./routes/operations.js";
import { registerObservabilityRoutes } from "./routes/observability.js";
import { registerSecurityRoutes } from "./routes/security.js";
import { registerFinOpsRoutes } from "./routes/finops.js";
import { registerPublicLogsRoutes } from "./routes/publicLogs.js";
import { registerAppLogsRoutes } from "./routes/appLogs.js";
import { registerFleetProfileRoutes } from "./routes/fleetProfile.js";
import { registerMetricsRoutes } from "./routes/metrics.js";
import { registerLogsRoutes } from "./routes/logs.js";
import { registerAlertsRoutes } from "./routes/alerts.js";
import { registerEventsRoutes } from "./routes/events.js";
import { registerReportsRoutes } from "./routes/reports.js";
import { registerWorkflowsRoutes } from "./routes/workflows.js";
import { registerConfigsSyncRoutes } from "./routes/configsSync.js";
import { registerAiUsageRoutes } from "./routes/aiUsage.js";
import { registerFleetDataRoutes } from "./routes/fleetData.js";
import { registerTreeRoutes } from "./routes/tree.js";
import { registerMailRoutes } from "./routes/mail.js";
import { registerAlertChannelsRoutes } from "./routes/alertChannels.js";
import { registerProbesRoutes } from "./routes/probes.js";
import { registerShipProgressRoutes } from "./routes/shipProgress.js";
import { registerStoresRoutes } from "./routes/stores.js"; // #2150
import { registerPhoneStoreRoutes } from "./routes/phoneStore.js"; // #2149 P4
import { registerHostFactoryRoutes } from "./routes/hostFactory.js"; // #2149 P6
import { registerFleetResourcesRoutes } from "./routes/fleetResources.js";
import { loadHierarchy, rewriteTreeUrl, leaves } from "./hierarchy.js";
import { startPoller } from "../shared/libs/poller.js";

export async function buildApp() {
  // #1495 every route is also served under its place in the Cloud-C3 app hierarchy (/<section>/<group>/<page>/<legacy path>): the tree
  // URL is rewritten to the legacy one before routing, so auth, schemas and handlers see the legacy route (api/hierarchy.ts).
  const hier = loadHierarchy();
  const hierLeaves = leaves(hier);
  const app = Fastify({
    logger: { level: "info" },
    rewriteUrl: (req) => rewriteTreeUrl(hier, req.url ?? "/", hierLeaves),
  });

  // CORS
  await app.register(cors, { origin: true, credentials: true });

  // OpenAPI / Swagger
  await app.register(swagger, {
    openapi: {
      info: {
        title: "C3 — Cloud Control Center API",
        version: "3.0.0",
        description: "Unified API for cloud infrastructure management. Replaces the Rust API.",
      },
      tags: [
        { name: "Inventory", description: "Service catalog, topology, config, and discovery" },
        { name: "Delivery", description: "Build, deploy, and CI/CD pipeline" },
        { name: "Operations", description: "VM, container, and service lifecycle control" },
        { name: "Observability", description: "Health, profiling, diagnostics, testing, and alerting" },
        { name: "Security", description: "Security scanning, auditing, and compliance" },
        { name: "FinOps", description: "Cloud provider operations and cost tracking" },
        { name: "Metrics", description: "Time-series metrics: query, series, top consumers" },
        { name: "Logs", description: "Log search and live tail" },
        { name: "Alerts", description: "Alert rules, active alerts, and history" },
        { name: "AI", description: "Claude and OpenRouter usage for the SuperApp AI card" },
        { name: "Events", description: "Unified timeline of deploys, alerts, ops actions, and CI runs" },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
  });

  // Auth
  await app.register(authPlugin);

  // Error handler
  app.setErrorHandler(errorHandler);

  // Routes (no prefix — Caddy handle_path /c3-api/* strips the prefix)
  // Note: Delivery pillar is MCP-only (build/deploy), no REST routes
  await app.register(registerInventoryRoutes);
  await app.register(registerOperationsRoutes);
  await app.register(registerObservabilityRoutes);
  await app.register(registerSecurityRoutes);
  await app.register(registerFinOpsRoutes);
  await app.register(registerPublicLogsRoutes);
  await app.register(registerAppLogsRoutes);
  await app.register(registerFleetProfileRoutes);
  await app.register(registerMetricsRoutes);
  await app.register(registerLogsRoutes);
  await app.register(registerAlertsRoutes);
  await app.register(registerEventsRoutes);
  await app.register(registerReportsRoutes);
  await app.register(registerWorkflowsRoutes);
  await app.register(registerConfigsSyncRoutes);
  await app.register(registerAiUsageRoutes);
  await app.register(registerFleetDataRoutes);
  await app.register(registerTreeRoutes);
  await app.register(registerMailRoutes);
  await app.register(registerAlertChannelsRoutes); // #2119 Obsv > Alerts channels
  await app.register(registerProbesRoutes); // #2119 Obsv > Health > Probes | Checks
  await app.register(registerShipProgressRoutes); // #2137 Stores > Builds | Installs
  await app.register(registerStoresRoutes); // #2150 c3-store agents + MCP front
  await app.register(registerPhoneStoreRoutes); // #2149 P4 Cloud Store install-state reports of the phones
  await app.register(registerHostFactoryRoutes); // #2149 P6 per-host catalog / installed / registry / history
  await app.register(registerFleetResourcesRoutes); // #2141 Cloud Store > Cloud > Drive

  // Background poller tick (metrics sampler + alert evaluator + SSE health
  // broadcast all hook onto this single tick — see shared/libs/poller.ts).
  // NOTE: this was never actually started anywhere before this change, even
  // though metrics.ts/alerts.ts already assumed it ran — starting it here.
  startPoller();

  return app;
}
