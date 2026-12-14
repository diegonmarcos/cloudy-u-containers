import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { httpFetch } from "../http-fetch.js";
import { registry } from "../../registry/index.js";
import { MATOMO_PERIODS, MATOMO_REPORT_METHODS, matomoGoalRows, matomoReportParams } from "./analytics-reports.js";

// Resolved from the service registry, which derives it from infra-obs_matomo's
// own build.json (deploy.host oci-apps -> 10.0.0.6, ports.app 8080). The
// literal here is only the fallback for when the registry has no entry — and
// it read 10.0.0.4:8080, which is oci-analytics, where Matomo has never run.
// Every tool in this file therefore aimed at a host that does not serve it.
const MATOMO_BASE = registry.getBaseUrl("matomo") ?? "http://10.0.0.6:8080";

// #2105 token_auth travels in a POST form body, never in a URL (it lands in access logs) or an argv. An absent
// MATOMO_API_TOKEN is named in the error instead of the bare upstream 401 the phone showed. The token comes from
// this service's vault fragment (sops-create in CI); infra-obs_matomo registers the same value (MATOMO_READONLY_TOKEN) for
// its view-only user c3-readonly, so every write method is refused by Matomo.
export async function matomoApiData(method: string, params: Record<string, string> = {}): Promise<unknown> {
  const token = process.env.MATOMO_API_TOKEN ?? "";
  if (!token) return { error: "HTTP 401: no Matomo credential provisioned (MATOMO_API_TOKEN missing from c3-services-mcp secrets)", status: 401 };
  const form = new URLSearchParams({
    module: "API",
    method,
    format: "JSON",
    ...params,
    token_auth: token,
  });
  const result = await httpFetch("POST", `${MATOMO_BASE}/index.php`, form.toString(), 30_000, {}, "application/x-www-form-urlencoded");
  return result.ok ? result.data : { error: result.error, status: result.status };
}

export async function matomoApiCall(method: string, params: Record<string, string> = {}): Promise<string> {
  return JSON.stringify(await matomoApiData(method, params), null, 2);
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
      content: [{ type: "text" as const, text: await matomoApiCall("VisitsSummary.get", { idSite, period, date }) }],
    })
  );

  server.tool(
    "infra.matomo.sites",
    "List all tracked sites in Matomo",
    {},
    async () => ({
      content: [{ type: "text" as const, text: await matomoApiCall("SitesManager.getSitesWithAtLeastViewAccess") }],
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
      content: [{ type: "text" as const, text: await matomoApiCall("Actions.get", { idSite, period, date }) }],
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
      content: [{ type: "text" as const, text: await matomoApiCall("Referrers.get", { idSite, period, date }) }],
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
      content: [{ type: "text" as const, text: await matomoApiCall("Live.getLastVisitsDetails", { idSite, period, date, ...(filter_limit === undefined ? {} : { filter_limit: String(filter_limit) }) }) }],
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
      // #2105 drill-down: one page's referrers, countries and devices (Cloud C3 Analytics). Read-only segment on a page dimension only.
      segment: z.string().max(400).regex(/^(pageUrl|pageTitle|entryPageUrl|exitPageUrl)(==|=@)[^;,]+$/).optional()
        .describe("Optional segment on one page dimension, e.g. pageUrl=@%2Fpricing (url-encoded value)"),
    },
    async (a) => ({
      content: [{ type: "text" as const, text: await matomoApiCall(a.method, { ...matomoReportParams(a), ...(a.segment ? { segment: a.segment } : {}) }) }],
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
      const defs = await matomoApiData("Goals.getGoals", { idSite });
      if (defs && typeof defs === "object" && !Array.isArray(defs) && ("error" in defs || (defs as { result?: unknown }).result === "error")) {
        return { content: [{ type: "text" as const, text: JSON.stringify(defs, null, 2) }] };
      }
      const list = Array.isArray(defs) ? defs : Object.values((defs ?? {}) as Record<string, unknown>);
      const per: Record<string, unknown> = {};
      for (const g of list as Array<Record<string, unknown>>) {
        const id = String(g?.idgoal ?? "");
        if (id) per[id] = await matomoApiData("Goals.get", matomoReportParams({ idSite, method: "Goals.get", period, date, idGoal: id, flat: false }));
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
      content: [{ type: "text" as const, text: await matomoApiCall("Live.getCounters", { idSite, lastMinutes: String(lastMinutes) }) }],
    })
  );
}
