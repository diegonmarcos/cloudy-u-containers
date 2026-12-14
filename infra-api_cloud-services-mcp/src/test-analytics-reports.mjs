// #2047 tester of the analytics report tools (matomo.ts, umami.ts, analytics-reports.ts). Plain node (24 strips the
// TypeScript of the pure module), no install, no network. Each check names the mutation it catches.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOOLS = join(dirname(fileURLToPath(import.meta.url)), "code", "mcp", "tools");
const R = await import(join(TOOLS, "analytics-reports.ts"));
let pass = 0, fail = 0;
const check = (n, c, d = "") => c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n}${d ? ` - ${d}` : ""}`));
const throws = (f) => { try { f(); return false; } catch { return true; } };
const matomo = readFileSync(join(TOOLS, "matomo.ts"), "utf8");
const umami = readFileSync(join(TOOLS, "umami.ts"), "utf8");
const tools = (s) => [...s.matchAll(/server\.tool\(\s*"([^"]+)"/g)].map((m) => m[1]);

// A1 add-only: every tool served before #2047 is still registered
const before = ["infra.matomo.visits", "infra.matomo.sites", "infra.matomo.actions", "infra.matomo.referrers", "infra.matomo.live",
  "infra.umami.websites", "infra.umami.website_stats", "infra.umami.pageviews", "infra.umami.metrics", "infra.umami.active", "infra.umami.events"];
const all = [...tools(matomo), ...tools(umami)];
check("A1 every pre-#2047 tool is still registered (removal -> red)", before.every((t) => all.includes(t)), before.filter((t) => !all.includes(t)).join(", "));
check("A2 the new report tools are registered", ["infra.matomo.report", "infra.matomo.goals", "infra.matomo.live_counters", "infra.umami.goals", "infra.umami.event_data"].every((t) => all.includes(t)));
check("A3 no tool name is registered twice", new Set(all).size === all.length);

// M: Matomo report allowlist is read-only and wired into the schema
const methods = R.MATOMO_REPORT_METHODS;
const wanted = ["VisitsSummary.get", "Actions.getPageUrls", "Actions.getEntryPageUrls", "Actions.getExitPageUrls", "Referrers.getAll", "Referrers.getCampaigns",
  "UserCountry.getCountry", "UserCountry.getCity", "DevicesDetection.getType", "DevicesDetection.getBrowsers", "DevicesDetection.getOsVersions",
  "Goals.get", "Goals.getGoals", "Events.getCategory", "VisitTime.getVisitInformationPerLocalTime"];
check("M1 the reports the ticket names are in the allowlist", wanted.every((m) => methods.includes(m)), wanted.filter((m) => !methods.includes(m)).join(", "));
check("M2 no write or admin method in the allowlist", methods.every((m) => /^[A-Za-z]+\.get[A-Za-z]*$/.test(m) && !/^(SitesManager|UsersManager|CoreAdminHome|API)\./.test(m)));
check("M3 infra.matomo.report validates method and period by the allowlist enums", /method:\s*z\.enum\(MATOMO_REPORT_METHODS\)/.test(matomo) && /period:\s*z\.enum\(MATOMO_PERIODS\)/.test(matomo));
const p = R.matomoReportParams({ idSite: "3", method: "Actions.getEntryPageUrls", period: "range", date: "2026-11-01,2026-11-30" });
check("M4 a range read carries idSite, period, date, filter_limit 100 and flat", JSON.stringify(p) === JSON.stringify({ idSite: "3", period: "range", date: "2026-11-01,2026-11-30", filter_limit: "100", flat: "1" }), JSON.stringify(p));
check("M5 filter_limit and flat follow the arguments", R.matomoReportParams({ idSite: "1", method: "Goals.get", period: "day", date: "today", filter_limit: -1, flat: false, idGoal: "2" }).flat === undefined
  && R.matomoReportParams({ idSite: "1", method: "Goals.get", period: "day", date: "today", filter_limit: -1, idGoal: "2" }).filter_limit === "-1"
  && R.matomoReportParams({ idSite: "1", method: "Goals.get", period: "day", date: "today", idGoal: "2" }).idGoal === "2");
check("M6 a method outside the allowlist is refused", throws(() => R.matomoReportParams({ idSite: "1", method: "UsersManager.getUsers", period: "day", date: "today" })));
check("M7 a period outside the enum is refused", throws(() => R.matomoReportParams({ idSite: "1", method: "VisitsSummary.get", period: "decade", date: "today" })));
check("M8 token_auth is never part of the report params", !("token_auth" in p));
const goals = R.matomoGoalRows([{ idgoal: "1", name: "Signup" }, { idgoal: "2", name: "Buy" }],
  { "1": { nb_conversions: 4, nb_visits_converted: 3, conversion_rate: "2.5%", revenue: 0 }, "2": { result: "error", message: "nope" } });
check("M9 goal rows join definitions with Goals.get", goals[0].name === "Signup" && goals[0].nb_conversions === 4 && goals[0].nb_visits_converted === 3);
check("M10 a refused Goals.get is that goal's error, never zero conversions", goals[1].nb_conversions === null && goals[1].error === "nope");
check("M11 Goals.getGoals keyed by id (object answer) is read too", R.matomoGoalRows({ "5": { idgoal: "5", name: "x" } }, { "5": [{ nb_conversions: 1 }] })[0].nb_conversions === 1);
check("M12 live keeps its old arguments and adds an optional filter_limit", /filter_limit: z\.number\(\)\.int\(\)\.optional\(\)/.test(matomo) && /"Live\.getLastVisitsDetails", \{ idSite, period, date, \.\.\.\(filter_limit === undefined/.test(matomo));

// U: Umami metrics types and goals
const types = R.UMAMI_METRIC_TYPES;
check("U1 the pre-#2047 metrics types are kept", ["url", "referrer", "browser", "os", "device", "country", "event"].every((t) => types.includes(t)));
check("U2 entry, exit, city, region and the UTM types are served", ["entry", "exit", "city", "region", "utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm", "path", "title"].every((t) => types.includes(t)));
check("U3 the metrics schema reads the shared type list", /type:\s*z\.enum\(UMAMI_METRIC_TYPES\)/.test(umami));
check("U4 url and path alias each other (v2/v3)", R.UMAMI_TYPE_ALIAS.url === "path" && R.UMAMI_TYPE_ALIAS.path === "url" && R.UMAMI_TYPE_ALIAS.city === undefined);
check("U5 the alias is retried only on a 400", /!r\.ok && r\.status === 400 && alt/.test(umami));
check("U6 the metrics path carries the window, type and limit", R.umamiMetricsPath("w 1", "1", "2", "entry", 50) === "/websites/w%201/metrics?startAt=1&endAt=2&type=entry&limit=50");
check("U7 an unknown metrics type is refused", throws(() => R.umamiMetricsPath("w", "1", "2", "nope", 5)));
const defs = R.umamiGoalDefs({ data: [{ id: "g1", name: "Signup", type: "goal", parameters: { type: "path", value: "/thanks" } },
  { id: "g2", name: "Ev", type: "goal", parameters: JSON.stringify({ type: "event", value: "buy" }) },
  { id: "f1", name: "Funnel", type: "funnel", parameters: {} }, { id: "g3", name: "Empty", type: "goal", parameters: {} }] });
check("U8 saved goal reports are read (object and string parameters), other report types and empty goals skipped", JSON.stringify(defs.map((d) => d.id)) === '["g1","g2"]' && defs[1].type === "event" && defs[1].value === "buy", JSON.stringify(defs));
const body = JSON.parse(R.umamiGoalBody("w", { type: "path", value: "/thanks" }, "1764547200000", "1764633599999"));
check("U9 the goal body is the v3 report shape with ISO dates", body.type === "goal" && body.websiteId === "w" && body.parameters.type === "path" && body.parameters.value === "/thanks"
  && body.parameters.startDate === "2025-12-01T00:00:00.000Z" && body.parameters.endDate === "2025-12-01T23:59:59.999Z" && JSON.stringify(body.filters) === "{}", JSON.stringify(body));
check("U10 a bad timestamp is refused", throws(() => R.isoOf("not a date")));
check("U11 the Umami token goes in a header, never in a URL", !/token=|api_key=/i.test(umami) && /Authorization/.test(umami));

// #2105: the phone read "upstream HTTP 401" on every section: neither credential was provisioned and Umami
// self-hosted has no API keys. Umami logs in for a JWT and refreshes it on a 401; Matomo's token_auth goes in a
// POST body. Neither credential may reach a URL or a process argv.
const http = readFileSync(join(TOOLS, "..", "http-fetch.ts"), "utf8");
const meta = readFileSync(join(TOOLS, "meta.ts"), "utf8");
check("C1 Umami logs in at /api/auth/login with UMAMI_USERNAME/UMAMI_PASSWORD (no login -> red)", /\/api\/auth\/login/.test(umami) && /UMAMI_USERNAME/.test(umami) && /UMAMI_PASSWORD/.test(umami));
check("C2 a 401 drops the cached JWT and logs in again once", /r\.status !== 401/.test(umami) && /umamiJwt = null/.test(umami) && /attempt < 2/.test(umami));
check("C3 a provisioned UMAMI_API_TOKEN still wins", /if \(fixed\) return call\(fixed\)/.test(umami));
check("C4 Umami credentials go through fetch (httpFetch), never curl argv", /httpFetch\(/.test(umami) && !/rawHttpRequest/.test(umami));
check("C5 Matomo token_auth goes in a POST form body, never a URL", /httpFetch\("POST", `\$\{MATOMO_BASE\}\/index\.php`, form\.toString\(\)/.test(matomo) && !/\/\?\$\{qs/.test(matomo) && !/rawHttpRequest/.test(matomo));
check("C6 a missing credential is named in the error, not a bare 401", /MATOMO_API_TOKEN missing/.test(matomo) && /UMAMI_PASSWORD or UMAMI_API_TOKEN missing/.test(umami));
check("C9 the login name is the account infra-obs_umami setup.sh owns (admin), not ADMIN_USERNAME", /const UMAMI_LOGIN = "admin"/.test(umami) && /process\.env\.UMAMI_USERNAME \|\| UMAMI_LOGIN/.test(umami) && /json_obj2 username admin/.test(readFileSync(join(TOOLS, "..", "..", "..", "..", "..", "infra-obs_umami", "src", "templates", "setup.sh.tpl"), "utf8")));
check("C7 meta.ts has no second Umami/Matomo client (one place holds the auth)", /from "\.\/matomo\.js"/.test(meta) && /from "\.\/umami\.js"/.test(meta) && !/function (umamiApi|matomoApiCall)/.test(meta));
check("C8 httpFetch keeps the HttpResult shape", /export async function httpFetch/.test(http) && /error: r\.status >= 400 \? `HTTP \$\{r\.status\}`/.test(http));
check("C10 the token belongs to a view-only user: no superuser-only SitesManager.getAllSites call (view user -> 401)", !/SitesManager\.getAllSites/.test(matomo + meta) && /SitesManager\.getSitesWithAtLeastViewAccess/.test(matomo));

check("D1 infra.matomo.report takes an optional page-dimension segment only (drill-down)", /segment: z\.string\(\)\.max\(400\)\.regex\(\/\^\(pageUrl\|pageTitle\|entryPageUrl\|exitPageUrl\)/.test(matomo) && /\.\.\.\(a\.segment \? \{ segment: a\.segment \} : \{\}\)/.test(matomo));
check("D2 infra.umami.metrics takes an optional path filter, kept on the alias retry", /path: z\.string\(\)\.max\(400\)\.optional\(\)/.test(umami) && (umami.match(/\+ filter\)/g) || []).length === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
