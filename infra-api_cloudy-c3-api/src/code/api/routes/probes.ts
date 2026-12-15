import type { FastifyInstance } from "fastify";
import { probeRun, probeTargets, type ProbeReq } from "../../shared/libs/probes.js";
import { runTestSuite } from "../../shared/libs/tests.js";

// ── #2119 Cloud C3 > Obsv > Health > Probes | Checks (owned by Health > Tests `/tests/*` in the hierarchy) ──────────────────────
//   POST /tests/probe/run       {kind: url|ip|service|api, target, port?, method?, expect_status?, expect_json?, timeout_ms?} one probe now
//   GET  /tests/probe/targets   what the Probes pages offer: the catalogue's URLs and services and the declared VM addresses
//   GET  /tests/checks          every check of the Tests suites as one table (?suite=connectivity|dns|tls|routes|containers|wireguard|deploy|all,
//                               default all; cached 60 s, ?fresh=1 re-runs): suite, name, target, passed, time, details, error
// AUTH is plugins/auth.ts, unchanged.
const CHECK_SUITES = ["connectivity", "dns", "tls", "routes", "containers", "wireguard", "deploy"] as const;
let cache: { at: number; key: string; body: unknown } | null = null;

export async function registerProbesRoutes(app: FastifyInstance) {
  app.post<{ Body: ProbeReq }>("/tests/probe/run", async (req) => probeRun(req.body));

  app.get("/tests/probe/targets", async () => probeTargets());

  app.get<{ Querystring: { suite?: string; fresh?: string } }>("/tests/checks", async (req, reply) => {
    const want = req.query.suite ?? "all";
    if (want !== "all" && !(CHECK_SUITES as readonly string[]).includes(want)) return reply.code(400).send({ error: `suite must be all or one of ${CHECK_SUITES.join(", ")}` });
    if (cache && cache.key === want && req.query.fresh !== "1" && Date.now() - cache.at < 60_000) return cache.body;
    const suites = want === "all" ? [...CHECK_SUITES] : [want];
    const checks: Array<Record<string, unknown>> = [];
    let timeMs = 0;
    for (const s of suites) {
      const r = runTestSuite(s as any);
      timeMs += r.timeMs;
      r.tests.forEach((t, i) => checks.push({ id: `${s}:${i}:${t.name}:${t.target}`, suite: s, name: t.name, target: t.target, passed: t.passed, time_ms: t.timeMs, details: t.details, error: t.error ?? null }));
    }
    const passed = checks.filter((c) => c.passed).length;
    const body = { ran_at: Date.now(), suites: [...CHECK_SUITES], selected: suites, total: checks.length, passed, failed: checks.length - passed, time_ms: timeMs, checks };
    cache = { at: Date.now(), key: want, body };
    return body;
  });
}
