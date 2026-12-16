// #2152 Health reads on the private mesh need NO token: every Health read route (uptime, probe, health, report, tests) is allowed for a WireGuard
// source address with no Authorization and no Caddy header, and stays gated off the mesh. Same decision as /ai/usage, /fleet/resources, /ship/progress.
// Usage: node test-health-mesh-trust.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAllowed } from "./code/shared/libs/auth-decision.ts";

const HEALTH_READS = [
  "/health/status", "/health/tier1", "/health/tier3/oci-apps", "/health/declared", "/v2/health/uptime?hours=24", "/v2/health/services/uptime?days=7",
  "/v2/health/snapshot", "/v2/health/endpoints", "/v2/health/history", "/tests/checks", "/tests/checks?suite=dns", "/tests/probe/targets",
  "/reports/status", "/reports/runs", "/reports/runners", "/reports/data/cloud_health_layers", "/configs/containers", "/alerts/channels",
];
for (const url of HEALTH_READS) {
  for (const ip of ["10.0.0.5", "10.1.0.4", "fd0c:1d00::5", "fd0c:1d01::7", "::ffff:10.1.0.4"]) assert.equal(isAllowed(url, ip, {}), true, `${url} from the mesh ${ip} needs no token`);
  assert.equal(isAllowed(url, "203.0.113.9", {}), false, `${url} off the mesh stays gated`);
  assert.equal(isAllowed(url, "203.0.113.9", { "x-auth-user": "ft_token" }), true, `${url}: a bearer verified by Caddy passes on the public leg`);
}

// every Health read route is a GET registered by the API (not a route added by a name this test does not know)
const obs = readFileSync(new URL("./code/api/routes/observability.ts", import.meta.url), "utf8");
for (const r of ["/v2/health/uptime", "/v2/health/services/uptime", "/v2/health/snapshot", "/health/status"]) assert.ok(obs.includes(`"${r}"`), `${r} is a registered route`);
const probes = readFileSync(new URL("./code/api/routes/probes.ts", import.meta.url), "utf8");
assert.ok(probes.includes('"/tests/checks"') && probes.includes('"/tests/probe/targets"'), "the probe routes are registered");
// the auth hook is the one global decision: no route opts out of it with its own token check
const routes = ["observability.ts", "probes.ts", "reports.ts"].map((f) => readFileSync(new URL(`./code/api/routes/${f}`, import.meta.url), "utf8")).join("\n");
assert.ok(!/headers\.authorization/i.test(routes.replace(/ghHeaders[\s\S]*?\n}/, "")), "no Health route demands its own Authorization header");
console.log("PASS test-health-mesh-trust");
