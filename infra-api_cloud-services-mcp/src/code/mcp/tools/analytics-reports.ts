// #2047 the read-only report surface of the Matomo and Umami tools (matomo.ts, umami.ts), kept free of imports so the
// per-service tester (src/test-analytics-reports.mjs) runs it with plain node, no install, no network.
//
// Matomo: every method here is a READ of an archived report (no *.add*, *.update*, *.delete*, no SitesManager writes,
// no UsersManager). A method not in this list is refused by the tool's schema, so the tool can never be turned into a
// generic Matomo API proxy.
// Umami: the metrics types its /api/websites/:id/metrics answers (v3: path..utmTerm and the session columns; v2 named
// the page type `url`), and the read-only goal report (POST /api/reports/goal only computes; it stores nothing).

export const MATOMO_REPORT_METHODS = [
  "VisitsSummary.get",
  "VisitFrequency.get",
  "Actions.get",
  "Actions.getPageUrls",
  "Actions.getPageTitles",
  "Actions.getEntryPageUrls",
  "Actions.getEntryPageTitles",
  "Actions.getExitPageUrls",
  "Actions.getExitPageTitles",
  "Actions.getOutlinks",
  "Actions.getDownloads",
  "Actions.getSiteSearchKeywords",
  "Referrers.get",
  "Referrers.getReferrerType",
  "Referrers.getAll",
  "Referrers.getWebsites",
  "Referrers.getSearchEngines",
  "Referrers.getKeywords",
  "Referrers.getCampaigns",
  "Referrers.getSocials",
  "UserCountry.getContinent",
  "UserCountry.getCountry",
  "UserCountry.getRegion",
  "UserCountry.getCity",
  "UserLanguage.getLanguage",
  "DevicesDetection.getType",
  "DevicesDetection.getBrand",
  "DevicesDetection.getModel",
  "DevicesDetection.getOsFamilies",
  "DevicesDetection.getOsVersions",
  "DevicesDetection.getBrowsers",
  "DevicesDetection.getBrowserVersions",
  "DevicesDetection.getBrowserEngines",
  "Resolution.getResolution",
  "Resolution.getConfiguration",
  "Goals.get",
  "Goals.getGoals",
  "Events.getCategory",
  "Events.getAction",
  "Events.getName",
  "VisitTime.getVisitInformationPerLocalTime",
  "VisitTime.getVisitInformationPerServerTime",
  "VisitTime.getByDayOfWeek",
  "VisitorInterest.getNumberOfVisitsPerVisitDuration",
  "VisitorInterest.getNumberOfVisitsPerPage",
  "VisitorInterest.getNumberOfVisitsByVisitCount",
  "VisitorInterest.getNumberOfVisitsByDaysSinceLast",
] as const;

export const MATOMO_PERIODS = ["day", "week", "month", "year", "range"] as const;

/** The query of one Matomo report read (token_auth is added by the caller, never here). */
export function matomoReportParams(a: {
  idSite: string; method: string; period: string; date: string; filter_limit?: number; flat?: boolean; idGoal?: string;
}): Record<string, string> {
  if (!(MATOMO_REPORT_METHODS as readonly string[]).includes(a.method)) throw new Error(`not a read-only report method: ${a.method}`);
  if (!(MATOMO_PERIODS as readonly string[]).includes(a.period)) throw new Error(`not a Matomo period: ${a.period}`);
  const p: Record<string, string> = { idSite: a.idSite, period: a.period, date: a.date };
  p.filter_limit = String(a.filter_limit ?? 100);
  if (a.flat ?? true) p.flat = "1";
  if (a.idGoal) p.idGoal = a.idGoal;
  return p;
}

/** Matomo goals: the definitions (Goals.getGoals) joined with each goal's Goals.get for the period. */
export function matomoGoalRows(defs: unknown, perGoal: Record<string, unknown>): Array<Record<string, unknown>> {
  const list = Array.isArray(defs) ? defs : defs && typeof defs === "object" ? Object.values(defs as Record<string, unknown>) : [];
  return list.filter((g): g is Record<string, unknown> => !!g && typeof g === "object").map((g) => {
    const id = String(g.idgoal ?? g.idGoal ?? "");
    const raw = perGoal[id];
    const m = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
    const ok = m && typeof m === "object" && (m as Record<string, unknown>).result !== "error";
    return {
      idgoal: id,
      name: String(g.name ?? `goal ${id}`),
      match_attribute: g.match_attribute ?? null,
      pattern: g.pattern ?? null,
      nb_conversions: ok ? (m!.nb_conversions ?? 0) : null,
      nb_visits_converted: ok ? (m!.nb_visits_converted ?? 0) : null,
      conversion_rate: ok ? (m!.conversion_rate ?? null) : null,
      revenue: ok ? (m!.revenue ?? 0) : null,
      ...(ok ? {} : { error: m ? String((m as Record<string, unknown>).message ?? "no answer") : "no answer" }),
    };
  });
}

export const UMAMI_METRIC_TYPES = [
  // the types the tool served before #2047 (v2 names; `url` is v3 `path`)
  "url", "referrer", "browser", "os", "device", "country", "event",
  // #2047: page, entry/exit, campaign and place breakdowns
  "path", "fullPath", "entry", "exit", "title", "query", "domain", "hostname", "tag", "channel",
  "utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm",
  "screen", "language", "region", "city",
] as const;

/** v2 called the page type `url`, v3 calls it `path`: the other name, tried once when Umami refuses the first. */
export const UMAMI_TYPE_ALIAS: Record<string, string> = { url: "path", path: "url" };

export function umamiMetricsPath(websiteId: string, startAt: string, endAt: string, type: string, limit: number): string {
  if (!(UMAMI_METRIC_TYPES as readonly string[]).includes(type)) throw new Error(`not an Umami metrics type: ${type}`);
  return `/websites/${encodeURIComponent(websiteId)}/metrics?startAt=${encodeURIComponent(startAt)}&endAt=${encodeURIComponent(endAt)}&type=${encodeURIComponent(type)}&limit=${limit}`;
}

/** An Umami timestamp argument (epoch ms or ISO date) as an ISO instant, for the report bodies. */
export function isoOf(t: string): string {
  const n = /^\d+$/.test(t.trim()) ? new Date(Number(t)) : new Date(t);
  if (Number.isNaN(n.getTime())) throw new Error(`not a timestamp: ${t}`);
  return n.toISOString();
}

/** The saved goal reports of a website (GET /api/reports answers `{data: [...]}` or a bare list). */
export function umamiGoalDefs(list: unknown): Array<{ id: string; name: string; type: string; value: string }> {
  const rows = Array.isArray(list) ? list : list && typeof list === "object" && Array.isArray((list as { data?: unknown }).data) ? (list as { data: unknown[] }).data : [];
  return rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && (r.type ?? "goal") === "goal").map((r) => {
    let p = r.parameters as unknown;
    if (typeof p === "string") { try { p = JSON.parse(p); } catch { p = {}; } }
    const q = (p ?? {}) as Record<string, unknown>;
    return { id: String(r.id ?? ""), name: String(r.name ?? ""), type: String(q.type ?? ""), value: String(q.value ?? "") };
  }).filter((g) => g.type && g.value);
}

/** The body of POST /api/reports/goal for one goal over [startAt, endAt]. */
export function umamiGoalBody(websiteId: string, g: { type: string; value: string }, startAt: string, endAt: string): string {
  return JSON.stringify({ websiteId, type: "goal", filters: {}, parameters: { startDate: isoOf(startAt), endDate: isoOf(endAt), type: g.type, value: g.value } });
}
