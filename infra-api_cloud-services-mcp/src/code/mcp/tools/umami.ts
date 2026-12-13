import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { HttpResult } from "../../shared/http.js";
import { httpFetch } from "../http-fetch.js";
import { registry } from "../../registry/index.js";
import { UMAMI_METRIC_TYPES, UMAMI_TYPE_ALIAS, umamiGoalBody, umamiGoalDefs, umamiMetricsPath } from "./analytics-reports.js";

// Resolved from the service registry, which derives it from infra-obs_umami's
// own build.json (deploy.host oci-apps -> 10.0.0.6, ports.app 3006; it moved off
// oci-analytics, where 10.0.0.4:3006 no longer answers). The fallback literal
// once read :3000, Umami's upstream default port, which this deployment has
// never used — nothing listens there.
const UMAMI_BASE = registry.getBaseUrl("umami") ?? "http://10.0.0.6:3006";

// #2105 Umami self-hosted has no API keys: its API takes the JWT that POST /api/auth/login returns, and every
// call without one is HTTP 401 (the phone's "not read: upstream HTTP 401" on every Analytics section, because
// UMAMI_API_TOKEN was never provisioned). UMAMI_PASSWORD comes from this service's vault fragment (sops-copy of infra-obs_umami
// ADMIN_PASSWORD), the login name is UMAMI_LOGIN (UMAMI_USERNAME overrides it); the JWT is cached and refreshed once on a 401.
// A provisioned UMAMI_API_TOKEN still wins. Credentials travel in a header / request body, never a URL or argv.
let umamiJwt: string | null = null;

// The login NAME is the account infra-obs_umami's setup.sh creates and owns: the literal "admin" (it never reads ADMIN_USERNAME,
// whose vault value is not that login — a login with it is refused, measured 2026-12-13). Only the password is a secret.
const UMAMI_LOGIN = "admin";

async function umamiLogin(): Promise<{ token: string } | { error: string; status: number }> {
  const username = process.env.UMAMI_USERNAME || UMAMI_LOGIN;
  const password = process.env.UMAMI_PASSWORD ?? "";
  if (!password) return { error: "HTTP 401: no Umami credential provisioned (UMAMI_PASSWORD or UMAMI_API_TOKEN missing from c3-services-mcp secrets)", status: 401 };
  const r = await httpFetch("POST", `${UMAMI_BASE}/api/auth/login`, JSON.stringify({ username, password }), 15_000);
  const token = (r.data as { token?: unknown } | null)?.token;
  if (!r.ok || typeof token !== "string" || !token) return { error: `HTTP ${r.status || 0}: Umami login refused (${r.error ?? "no token in answer"})`, status: r.status || 401 };
  return { token };
}

export async function umamiResult(method: string, path: string, body?: string): Promise<HttpResult> {
  const fixed = process.env.UMAMI_API_TOKEN ?? "";
  const call = (tok: string) => httpFetch(method, `${UMAMI_BASE}/api${path}`, body, 15_000, { Authorization: `Bearer ${tok}` });
  if (fixed) return call(fixed);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!umamiJwt) {
      const l = await umamiLogin();
      if ("error" in l) return { ok: false, status: l.status, data: null, raw: "", error: l.error };
      umamiJwt = l.token;
    }
    const r = await call(umamiJwt);
    if (r.status !== 401) return r;
    umamiJwt = null; // expired or rotated: log in again once
  }
  return { ok: false, status: 401, data: null, raw: "", error: "HTTP 401: Umami refused a fresh login token" };
}

export async function umamiApi(method: string, path: string, body?: string): Promise<string> {
  const result = await umamiResult(method, path, body);
  return JSON.stringify(result.ok ? result.data : { error: result.error, status: result.status }, null, 2);
}

export function registerUmamiTools(server: McpServer) {
  server.tool(
    "infra.umami.websites",
    "List tracked websites",
    {},
    async () => ({
      content: [{ type: "text" as const, text: await umamiApi("GET", "/websites") }],
    })
  );

  server.tool(
    "infra.umami.website_stats",
    "Get stats summary for a website (pageviews, visitors, bounces)",
    {
      website_id: z.string().describe("Website UUID"),
      start_at: z.string().describe("Start timestamp (epoch ms) or ISO date"),
      end_at: z.string().describe("End timestamp (epoch ms) or ISO date"),
    },
    async ({ website_id, start_at, end_at }) => ({
      content: [{ type: "text" as const, text: await umamiApi("GET", `/websites/${encodeURIComponent(website_id)}/stats?startAt=${encodeURIComponent(start_at)}&endAt=${encodeURIComponent(end_at)}`) }],
    })
  );

  server.tool(
    "infra.umami.pageviews",
    "Get pageview stats over time for a website",
    {
      website_id: z.string().describe("Website UUID"),
      start_at: z.string().describe("Start timestamp"),
      end_at: z.string().describe("End timestamp"),
      unit: z.enum(["hour", "day", "week", "month"]).default("day").describe("Time bucket unit"),
    },
    async ({ website_id, start_at, end_at, unit }) => ({
      content: [{ type: "text" as const, text: await umamiApi("GET", `/websites/${encodeURIComponent(website_id)}/pageviews?startAt=${encodeURIComponent(start_at)}&endAt=${encodeURIComponent(end_at)}&unit=${unit}`) }],
    })
  );

  server.tool(
    "infra.umami.metrics",
    "Get metrics breakdown (URLs, referrers, browsers, OS, countries, etc.)",
    {
      website_id: z.string().describe("Website UUID"),
      start_at: z.string().describe("Start timestamp"),
      end_at: z.string().describe("End timestamp"),
      type: z.enum(UMAMI_METRIC_TYPES).describe("Metric type (url/path, entry, exit, title, query, referrer, domain, channel, utmSource..utmTerm, browser, os, device, screen, language, country, region, city, event, tag, hostname)"),
      limit: z.number().default(20).describe("Max results"),
      // #2105 drill-down: the breakdown of the hits on one page (Cloud C3 Analytics page -> referrers, countries, devices).
      path: z.string().max(400).optional().describe("Optional filter: only hits on this page path"),
    },
    async ({ website_id, start_at, end_at, type, limit, path }) => {
      const filter = path ? `&path=${encodeURIComponent(path)}` : "";
      // #2047 Umami v3 refuses `url` (it is `path`) and v2 refuses `path`: one retry with the other name on a 400.
      let r = await umamiResult("GET", umamiMetricsPath(website_id, start_at, end_at, type, limit) + filter);
      const alt = UMAMI_TYPE_ALIAS[type];
      if (!r.ok && r.status === 400 && alt) r = await umamiResult("GET", umamiMetricsPath(website_id, start_at, end_at, alt, limit) + filter);
      return { content: [{ type: "text" as const, text: JSON.stringify(r.ok ? r.data : { error: r.error, status: r.status }, null, 2) }] };
    }
  );

  server.tool(
    "infra.umami.active",
    "Get currently active visitors on a website",
    { website_id: z.string().describe("Website UUID") },
    async ({ website_id }) => ({
      content: [{ type: "text" as const, text: await umamiApi("GET", `/websites/${encodeURIComponent(website_id)}/active`) }],
    })
  );

  server.tool(
    "infra.umami.events",
    "Get custom event data for a website",
    {
      website_id: z.string().describe("Website UUID"),
      start_at: z.string().describe("Start timestamp"),
      end_at: z.string().describe("End timestamp"),
    },
    async ({ website_id, start_at, end_at }) => ({
      content: [{ type: "text" as const, text: await umamiApi("GET", `/websites/${encodeURIComponent(website_id)}/events?startAt=${encodeURIComponent(start_at)}&endAt=${encodeURIComponent(end_at)}`) }],
    })
  );

  // #2047 goals: the website's saved goal reports, each computed for the window by POST /api/reports/goal (computes only, stores nothing).
  server.tool(
    "infra.umami.goals",
    "Every saved goal of a website with its conversions (num of total sessions) for a window",
    {
      website_id: z.string().describe("Website UUID"),
      start_at: z.string().describe("Start timestamp (epoch ms) or ISO date"),
      end_at: z.string().describe("End timestamp (epoch ms) or ISO date"),
    },
    async ({ website_id, start_at, end_at }) => {
      const list = await umamiResult("GET", `/reports?websiteId=${encodeURIComponent(website_id)}&type=goal&pageSize=100`);
      if (!list.ok) return { content: [{ type: "text" as const, text: JSON.stringify({ error: list.error, status: list.status }, null, 2) }] };
      const rows = await Promise.all(umamiGoalDefs(list.data).map(async (g) => {
        const r = await umamiResult("POST", "/reports/goal", umamiGoalBody(website_id, g, start_at, end_at));
        const d = (r.ok ? r.data : null) as { num?: unknown; total?: unknown } | null;
        return { id: g.id, name: g.name || `${g.type} ${g.value}`, type: g.type, value: g.value, num: d?.num ?? null, total: d?.total ?? null, ...(r.ok ? {} : { error: r.error, status: r.status }) };
      }));
      return { content: [{ type: "text" as const, text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.tool(
    "infra.umami.event_data",
    "Custom event names with their property keys and counts for a window (event-data/events)",
    {
      website_id: z.string().describe("Website UUID"),
      start_at: z.string().describe("Start timestamp (epoch ms)"),
      end_at: z.string().describe("End timestamp (epoch ms)"),
    },
    async ({ website_id, start_at, end_at }) => ({
      content: [{ type: "text" as const, text: await umamiApi("GET", `/websites/${encodeURIComponent(website_id)}/event-data/events?startAt=${encodeURIComponent(start_at)}&endAt=${encodeURIComponent(end_at)}`) }],
    })
  );
}
