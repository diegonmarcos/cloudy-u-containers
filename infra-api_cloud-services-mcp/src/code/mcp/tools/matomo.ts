import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { rawHttpRequest } from "../../shared/http.js";
import { registry } from "../../registry/index.js";
import { MATOMO_PERIODS, MATOMO_REPORT_METHODS, matomoGoalRows, matomoReportParams } from "./analytics-reports.js";

// Resolved from the service registry, which derives it from infra-obs_matomo's
// own build.json (deploy.host oci-apps -> 10.0.0.6, ports.app 8080). The
// literal here is only the fallback for when the registry has no entry — and
// it read 10.0.0.4:8080, which is oci-analytics, where Matomo has never run.
// Every tool in this file therefore aimed at a host that does not serve it.
const MATOMO_BASE = registry.getBaseUrl("matomo") ?? "http://10.0.0.6:8080";

function matomoApiData(method: string, params: Record<string, string> = {}): unknown {
  const token = process.env.MATOMO_API_TOKEN ?? "";
  const qs = new URLSearchParams({
    module: "API",
    method,
    format: "JSON",
    token_auth: token,
    ...params,
  });
  const result = rawHttpRequest("GET", `${MATOMO_BASE}/?${qs.toString()}`);
  return result.ok ? result.data : { error: result.error, status: result.status };
}

function matomoApiCall(method: string, params: Record<string, string> = {}): string {
  return JSON.stringify(matomoApiData(method, params), null, 2);
}

export function registerMatomoTools(server: McpServer) {
  server.tool(
    "infra.matomo.visits",
    "Get visit summary from Matomo analytics",
    {
      idSite: z.string().default("1").describe("Site ID"),
      period: z.string().default("day").describe("Period: day, week, month, year"),
      date: z.string().default("today").describe("Date or range"),
    },
    async ({ idSite, period, date }) => ({
      content: [{ type: "text" as const, text: matomoApiCall("VisitsSummary.get", { idSite, period, date }) }],
    })
  );

  server.tool(
    "infra.matomo.sites",
    "List all tracked sites in Matomo",
    {},
    async () => ({
      content: [{ type: "text" as const, text: matomoApiCall("SitesManager.getAllSites") }],
    })
  );

  server.tool(
    "infra.matomo.actions",
    "Get page view and action stats from Matomo",
    {
      idSite: z.string().default("1"),
      period: z.string().default("day"),
      date: z.string().default("today"),
    },
    async ({ idSite, period, date }) => ({
      content: [{ type: "text" as const, text: matomoApiCall("Actions.get", { idSite, period, date }) }],
    })
  );

  server.tool(
    "infra.matomo.referrers",
    "Get referrer stats from Matomo",
    {
      idSite: z.string().default("1"),
      period: z.string().default("day"),
      date: z.string().default("today"),
    },
    async ({ idSite, period, date }) => ({
      content: [{ type: "text" as const, text: matomoApiCall("Referrers.get", { idSite, period, date }) }],
    })
  );

  server.tool(
    "infra.matomo.live",
    "Get last visits (live) from Matomo",
    {
      idSite: z.string().default("1"),
      period: z.string().default("day"),
      date: z.string().default("today"),
      filter_limit: z.number().int().optional().describe("Max visits (Matomo's default applies when absent; -1 = all)"),
    },
    async ({ idSite, period, date, filter_limit }) => ({
      content: [{ type: "text" as const, text: matomoApiCall("Live.getLastVisitsDetails", { idSite, period, date, ...(filter_limit === undefined ? {} : { filter_limit: String(filter_limit) }) }) }],
    })
  );

  // #2047 the real reporting API: one archived report per call, read-only methods only (analytics-reports.ts).
  server.tool(
    "infra.matomo.report",
    "Read one Matomo report (VisitsSummary, Actions page/entry/exit/outlinks/downloads, Referrers, UserCountry, DevicesDetection, Goals, Events, VisitTime, VisitorInterest...) for a period",
    {
      idSite: z.string().default("1").describe("Site ID"),
      method: z.enum(MATOMO_REPORT_METHODS).describe("Report method (read-only allowlist)"),
      period: z.enum(MATOMO_PERIODS).default("day").describe("day, week, month, year or range"),
      date: z.string().default("today").describe("A date (YYYY-MM-DD, today, yesterday) or, for range, from,to"),
      filter_limit: z.number().int().default(100).describe("Max rows (-1 = all)"),
      flat: z.boolean().default(true).describe("Flatten sub-tables (page URLs as full paths)"),
      idGoal: z.string().optional().describe("Goal id (Goals.get)"),
    },
    async (a) => ({
      content: [{ type: "text" as const, text: matomoApiCall(a.method, matomoReportParams(a)) }],
    })
  );

  server.tool(
    "infra.matomo.goals",
    "Every goal of a site with its conversions for a period (Goals.getGoals joined with Goals.get per goal)",
    {
      idSite: z.string().default("1"),
      period: z.enum(MATOMO_PERIODS).default("day"),
      date: z.string().default("today"),
    },
    async ({ idSite, period, date }) => {
      const defs = matomoApiData("Goals.getGoals", { idSite });
      if (defs && typeof defs === "object" && !Array.isArray(defs) && ("error" in defs || (defs as { result?: unknown }).result === "error")) {
        return { content: [{ type: "text" as const, text: JSON.stringify(defs, null, 2) }] };
      }
      const list = Array.isArray(defs) ? defs : Object.values((defs ?? {}) as Record<string, unknown>);
      const per: Record<string, unknown> = {};
      for (const g of list as Array<Record<string, unknown>>) {
        const id = String(g?.idgoal ?? "");
        if (id) per[id] = matomoApiData("Goals.get", matomoReportParams({ idSite, method: "Goals.get", period, date, idGoal: id, flat: false }));
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(matomoGoalRows(defs, per), null, 2) }] };
    }
  );

  server.tool(
    "infra.matomo.live_counters",
    "Real-time counters (visits, actions, visitors, converted visits) over the last N minutes (Live.getCounters)",
    {
      idSite: z.string().default("1"),
      lastMinutes: z.number().int().min(1).max(1440).default(30),
    },
    async ({ idSite, lastMinutes }) => ({
      content: [{ type: "text" as const, text: matomoApiCall("Live.getCounters", { idSite, lastMinutes: String(lastMinutes) }) }],
    })
  );
}
