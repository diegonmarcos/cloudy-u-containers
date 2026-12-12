// ── Reports Routes — health-check report orchestration ──
// The report generators live in GitHub Actions, NOT in this API, on purpose:
// this API runs on oci-apps and may itself be down, so report *triggering* and
// report *data* must not depend on it being healthy.
//
// Two interchangeable runners, same `report` input, same published artifacts:
//   gha      -> cloud-health-reports-x86-gha.yml      (ubuntu-latest, default)
//   oci-apps -> cloud-health-reports-arm-oci-apps.yml (self-hosted arm64)
//
// Artifacts are published to diegonmarcos/cloud-data, which is PRIVATE — it
// also holds the Claude session archives, so it is not a candidate for being
// made public. This header used to say PUBLIC and concluded that browsers
// could fetch report DATA straight from raw.githubusercontent; they cannot,
// and that false premise is why the freshness probe below silently 404'd.
// This module orchestrates runs and reports their status; anything serving
// report BODIES to a browser has to proxy them through here with the token.

import { FastifyPluginAsync } from "fastify";
import { XRAY_KINDS, dataFamilyOk, dataPath, reportInput } from "../../shared/libs/reports-data.js";
import { CHECK_ID_RE, checkView, graphFamilyOk, graphOf, layersView, parseReport, type Report } from "../../shared/libs/reports-graph.js";

const GH_API = "https://api.github.com";
const OWNER_REPO = "diegonmarcos/cloudy-t-infra";
const DATA_REPO = "diegonmarcos/cloud-data";
// `y_old/` is not a typo and not an archive. All three cloud-health-reports
// workflows publish here, so it IS the live path — the name is historical and
// renaming it would break every URL already handed out. This pointed at
// `reports/dist`, which holds only the GHA traces, so every freshness lookup
// 404'd and /reports/status reported the whole fleet as never having run.
const DATA_PATH = "y_old/reports/dist";
const RAW_BASE = `https://raw.githubusercontent.com/${DATA_REPO}/main/${DATA_PATH}`;

// Runner -> workflow file. Keys are the only accepted `runner` values.
export const REPORT_RUNNERS: Record<string, string> = {
  gha: "cloud-health-reports-x86-gha.yml",
  "oci-apps": "cloud-health-reports-arm-oci-apps.yml",
};

// Mirrors the workflow_dispatch `report` input options. Anything else is rejected
// before it reaches GitHub.
//
// These must match entrypoint.sh's case statement exactly. Its final arm is
// `*) exec "$@"`, so a kind the engine does not know is not rejected — it is
// RUN AS A SHELL COMMAND and the job dies with `exec: <kind>: not found`
// (exit 127), which reads like a broken image rather than a bad input. The
// list used to advertise "cloud", which the engine has never accepted, and to
// omit "daily", which it has always accepted.
export const REPORT_KINDS = [
  "all",
  "daily",
  "daily-mail",
  "mail",
  "url",
  "sec-network",
  "sec-data",
] as const;

// Published artifact families (json + md per family).
export const REPORT_FAMILIES = [
  "cloud_health_daily",
  "cloud_mail_full",
  "cloud_sec_data",
  "cloud_sec_network",
  // the url engine publishes cloud_url_health.{json,md} too; its freshness was never tracked (#1978)
  "cloud_url_health",
  // #1978 cloud-xray: the fleet layer report and X-ray C3 full (per-VM / per-service families are read on demand)
  "cloud_health_layers",
  "cloud_xray_full",
] as const;

function ghHeaders(token?: string): Record<string, string> {
  const h: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "c3-infra-api",
  };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

export const registerReportsRoutes: FastifyPluginAsync = async (app) => {
  // ── List runners + report kinds (lets the UI build controls without hardcoding) ──
  app.get(
    "/reports/runners",
    {
      schema: {
        tags: ["reports"],
        summary: "Available report runners and report kinds",
      },
    },
    async () => ({
      runners: Object.keys(REPORT_RUNNERS),
      defaultRunner: "gha",
      kinds: REPORT_KINDS,
      // #1978: X-ray kinds; xray-vm and xray-service take `subject` (a declared VM id / service name)
      xrayKinds: XRAY_KINDS,
      families: REPORT_FAMILIES,
      // Told to the client so it can fetch data directly and stay working
      // even when this API is unreachable.
      dataBase: RAW_BASE,
      dispatchConfigured: Boolean(process.env.GITHUB_TOKEN),
    }),
  );

  // ── Freshness of each published family (HEAD only — no payload proxying) ──
  app.get(
    "/reports/status",
    { schema: { tags: ["reports"], summary: "Published report freshness" } },
    async () => {
      // Freshness comes from the commits API, not a HEAD on raw, for two
      // reasons that each break the HEAD on their own:
      //
      //   1. cloud-data is PRIVATE. Unauthenticated raw.githubusercontent
      //      answers 404 for it, and the catch below turned that into a
      //      plausible-looking "ok: false" row rather than anything that read
      //      as misconfiguration. Every family looked equally dead, which is
      //      also what a genuinely halted fleet looks like.
      //   2. raw serves private content with NO last-modified header (etag
      //      only), so even authenticated the age arithmetic yields NaN.
      //
      // The commits API needs the same token the dispatch path already uses,
      // returns a real date, and is per-path — which matters because the
      // failure worth catching is one family going stale while the rest keep
      // publishing, not the whole set stopping at once.
      const token = process.env.GITHUB_TOKEN;
      const out = await Promise.all(
        REPORT_FAMILIES.map(async (fam) => {
          const url = `${RAW_BASE}/${fam}.json`;
          const links = { json: url, markdown: `${RAW_BASE}/${fam}.md` };
          try {
            const res = await fetch(
              `${GH_API}/repos/${DATA_REPO}/commits` +
                `?path=${encodeURIComponent(`${DATA_PATH}/${fam}.json`)}&per_page=1`,
              { headers: ghHeaders(token), signal: AbortSignal.timeout(8000) },
            );
            if (!res.ok) {
              return { family: fam, ok: false, status: res.status, ...links };
            }
            const commits = (await res.json()) as any[];
            const lm = commits[0]?.commit?.committer?.date ?? null;
            const ageH = lm
              ? Math.round((Date.now() - new Date(lm).getTime()) / 36e5)
              : null;
            return {
              family: fam,
              // No commit touching this path means the family has NEVER
              // published. That is not a healthy zero, so it is not ok.
              ok: lm !== null,
              status: res.status,
              lastModified: lm,
              ageHours: ageH,
              stale: ageH === null ? null : ageH > 48,
              ...links,
            };
          } catch (e) {
            return {
              family: fam,
              ok: false,
              error: e instanceof Error ? e.message : String(e),
              ...links,
            };
          }
        }),
      );
      // `base` is a raw URL into a private repo: a browser cannot fetch it
      // without a token. Callers that render report BODIES need a proxied
      // route here; the module header still claims the repo is public.
      return { families: out, base: RAW_BASE, baseRequiresAuth: true };
    },
  );

  // ── Recent runs for both workflows ──
  app.get(
    "/reports/runs",
    { schema: { tags: ["reports"], summary: "Recent report workflow runs" } },
    async (_req, reply) => {
      const token = process.env.GITHUB_TOKEN;
      const runs: unknown[] = [];
      for (const [runner, wf] of Object.entries(REPORT_RUNNERS)) {
        try {
          const res = await fetch(
            `${GH_API}/repos/${OWNER_REPO}/actions/workflows/${wf}/runs?per_page=10`,
            { headers: ghHeaders(token), signal: AbortSignal.timeout(10000) },
          );
          if (!res.ok) continue;
          const body = (await res.json()) as any;
          for (const r of body.workflow_runs ?? []) {
            runs.push({
              runner,
              id: r.id,
              status: r.status,
              conclusion: r.conclusion,
              createdAt: r.created_at,
              updatedAt: r.updated_at,
              event: r.event,
              url: r.html_url,
            });
          }
        } catch {
          // A single workflow being unreachable must not fail the whole listing.
        }
      }
      runs.sort((a: any, b: any) => (a.createdAt < b.createdAt ? 1 : -1));
      return reply.send({ runs });
    },
  );

  // ── Single run status (for polling after a dispatch) ──
  app.get<{ Params: { id: string } }>(
    "/reports/runs/:id",
    {
      schema: {
        tags: ["reports"],
        summary: "Status of one report run",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", pattern: "^[0-9]+$" } },
        },
      },
    },
    async (req, reply) => {
      const res = await fetch(
        `${GH_API}/repos/${OWNER_REPO}/actions/runs/${req.params.id}`,
        {
          headers: ghHeaders(process.env.GITHUB_TOKEN),
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!res.ok)
        return reply.code(res.status).send({ error: `github: ${res.status}` });
      const r = (await res.json()) as any;
      return reply.send({
        id: r.id,
        status: r.status,
        conclusion: r.conclusion,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        url: r.html_url,
      });
    },
  );

  // ── #1978 R1: one published report body (cloud-data is PRIVATE: proxied with this API's token) ──
  app.get<{ Params: { family: string } }>(
    "/reports/data/:family",
    {
      schema: {
        tags: ["reports"],
        summary: "One published report body (c3-report/v1 or the engine's JSON), proxied from cloud-data",
        params: {
          type: "object",
          required: ["family"],
          properties: { family: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,96}$" } },
        },
      },
    },
    async (req, reply) => {
      const family = req.params.family;
      if (!dataFamilyOk(family))
        return reply.code(400).send({ error: `not a report family: ${family}` });
      const token = process.env.GITHUB_TOKEN;
      if (!token)
        return reply.code(501).send({ error: "GITHUB_TOKEN not configured on c3-infra-api: cloud-data is private" });
      const res = await fetch(
        `${GH_API}/repos/${DATA_REPO}/contents/${dataPath(DATA_PATH, family)}?ref=main`,
        {
          headers: { ...ghHeaders(token), accept: "application/vnd.github.raw+json" },
          signal: AbortSignal.timeout(15000),
        },
      );
      if (res.status === 404)
        return reply.code(404).send({ error: `NOT_FOUND: ${family} is not published yet` });
      if (!res.ok)
        return reply.code(502).send({ error: `github: ${res.status}` });
      const text = await res.text();
      return reply.header("content-type", "application/json; charset=utf-8").send(text);
    },
  );

  // ── #1978 G1-G3: graph routes over one published c3-report/v1 body (the same cloud-data body R1 proxies; nothing is probed or stored here) ──
  // The body is read with this API's token (cloud-data is PRIVATE); the pure view functions live in shared/libs/reports-graph.ts.
  const loadReport = async (family: string, reply: any): Promise<Report | null> => {
    if (!graphFamilyOk(family)) {
      reply.code(400).send({ error: `not a c3-report/v1 family: ${family}` });
      return null;
    }
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      reply.code(501).send({ error: "GITHUB_TOKEN not configured on c3-infra-api: cloud-data is private" });
      return null;
    }
    const res = await fetch(
      `${GH_API}/repos/${DATA_REPO}/contents/${dataPath(DATA_PATH, family)}?ref=main`,
      {
        headers: { ...ghHeaders(token), accept: "application/vnd.github.raw+json" },
        signal: AbortSignal.timeout(15000),
      },
    ).catch(() => null);
    if (res === null) {
      reply.code(502).send({ error: "github: unreachable" });
      return null;
    }
    if (res.status === 404) {
      reply.code(404).send({ error: `NOT_FOUND: ${family} is not published yet` });
      return null;
    }
    if (!res.ok) {
      reply.code(502).send({ error: `github: ${res.status}` });
      return null;
    }
    const parsed = parseReport(await res.text());
    if ("error" in parsed) {
      reply.code(422).send({ error: parsed.error });
      return null;
    }
    return parsed.report;
  };
  const familyParam = {
    type: "object",
    required: ["family"],
    properties: { family: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,96}$" } },
  } as const;

  // G1: the whole dependency graph (nodes, needs edges, roots, layers); ?layer= keeps one layer, ?failing=1 only failing checks
  app.get<{ Params: { family: string }; Querystring: { layer?: string; failing?: string } }>(
    "/reports/graph/:family",
    {
      schema: {
        tags: ["reports"],
        summary: "G1 dependency graph of one published c3-report/v1 report (nodes, needs edges, roots, layers)",
        params: familyParam,
        querystring: {
          type: "object",
          properties: {
            layer: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,48}$" },
            failing: { type: "string", enum: ["0", "1"] },
          },
        },
      },
    },
    async (req, reply) => {
      const r = await loadReport(req.params.family, reply);
      if (r === null) return reply;
      return reply.send(graphOf(req.params.family, r, { layer: req.query.layer, failingOnly: req.query.failing === "1" }));
    },
  );

  // G2: one check: its needs, who needs it, the causal chain to its root and what that root explains
  app.get<{ Params: { family: string; id: string } }>(
    "/reports/graph/:family/check/:id",
    {
      schema: {
        tags: ["reports"],
        summary: "G2 one check of a published report: needs, needed_by, chain to its root, what the root explains",
        params: {
          type: "object",
          required: ["family", "id"],
          properties: {
            family: familyParam.properties.family,
            id: { type: "string", pattern: "^[A-Za-z0-9_.:/@{}-]{1,160}$" },
          },
        },
      },
    },
    async (req, reply) => {
      if (!CHECK_ID_RE.test(req.params.id)) return reply.code(400).send({ error: "not a check id" });
      const r = await loadReport(req.params.family, reply);
      if (r === null) return reply;
      const v = checkView(req.params.family, r, req.params.id);
      if (v === null) return reply.code(404).send({ error: `NOT_FOUND: no check ${req.params.id} in ${req.params.family}` });
      return reply.send(v);
    },
  );

  // G3: one light per layer with the six counts (health-core layer_light rules)
  app.get<{ Params: { family: string } }>(
    "/reports/graph/:family/layers",
    {
      schema: {
        tags: ["reports"],
        summary: "G3 layer lights of a published report: light and ok/warn/down/caused/blocked/not_served per layer",
        params: familyParam,
      },
    },
    async (req, reply) => {
      const r = await loadReport(req.params.family, reply);
      if (r === null) return reply;
      return reply.send(layersView(req.params.family, r));
    },
  );

  // ── Trigger a report run ──
  app.post<{ Body: { report?: string; runner?: string; subject?: string } }>(
    "/reports/run",
    {
      schema: {
        tags: ["reports"],
        summary: "Dispatch a report workflow (default runner: gha)",
        body: {
          type: "object",
          properties: {
            report: { type: "string", enum: [...REPORT_KINDS, ...XRAY_KINDS] as string[] },
            // #1978: the declared VM id (xray-vm) or service name (xray-service); xray-full takes none or "fleet"
            subject: { type: "string", maxLength: 64 },
            runner: {
              type: "string",
              enum: Object.keys(REPORT_RUNNERS),
              default: "gha",
            },
          },
        },
      },
    },
    async (req, reply) => {
      const report = req.body?.report ?? "all";
      const runner = req.body?.runner ?? "gha";

      // Validate against allowlists before anything leaves this process. #1978: an X-ray kind carries its subject
      // inside the one `report` input (xray-vm:<id>); the reports entrypoint gates the subject again.
      const planned = reportInput(REPORT_KINDS, report, req.body?.subject);
      if ("error" in planned)
        return reply.code(400).send({ error: planned.error });
      const workflow = REPORT_RUNNERS[runner];
      if (!workflow)
        return reply.code(400).send({ error: `unknown runner: ${runner}` });

      const token = process.env.GITHUB_TOKEN;
      if (!token)
        return reply.code(501).send({
          error: "GITHUB_TOKEN not configured on c3-infra-api",
          hint:
            "Add GITHUB_TOKEN (scope: actions:write) to this app's sops secrets.yaml, " +
            "or dispatch from the browser with a user-supplied PAT.",
        });

      const res = await fetch(
        `${GH_API}/repos/${OWNER_REPO}/actions/workflows/${workflow}/dispatches`,
        {
          method: "POST",
          headers: { ...ghHeaders(token), "content-type": "application/json" },
          body: JSON.stringify({ ref: "main", inputs: { report: planned.input } }),
          signal: AbortSignal.timeout(15000),
        },
      );

      // 204 No Content is the documented success for workflow dispatches.
      if (res.status !== 204) {
        const detail = await res.text().catch(() => "");
        return reply
          .code(502)
          .send({ error: `dispatch failed: ${res.status}`, detail: detail.slice(0, 400) });
      }

      return reply.send({ ok: true, report, input: planned.input, runner, workflow });
    },
  );
};
