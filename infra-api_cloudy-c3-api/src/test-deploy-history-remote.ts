// #2201 contract test: obs.debug.db_deploy returns the live rows the c3 API route serves (it read its own empty sqlite and answered []).
//  U  the request URL carries service and limit; B  the rows come back exactly as served; E  an unreachable / refusing API throws, never []
//  W  both MCP registrations (observability-read.ts and meta.ts) call remoteDeployHistory and no longer read the local table
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deployHistoryUrl, remoteDeployHistory, deployEventBody, parseDeployEvent, postDeployEvent } from "./code/shared/libs/deploy-history-remote.ts";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log("ok   " + name); };
const ROWS = [{ id: 115, ts: "2026-12-19T11:16:58Z", service: "ship-run", step: "run 1", success: true, duration_ms: 145000, output: "Ship | success" }, { id: 114, ts: "2026-12-19T11:10:46Z", service: "chat-mattermost", step: "run 1", success: true, duration_ms: null, output: "" }];
const seen: string[] = [];
const posted: unknown[] = [];
const srv = createServer((req, res) => {
  seen.push(req.url ?? "");
  if (req.method === "POST" && req.url === "/db/deploy/history") { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { posted.push(JSON.parse(b)); res.writeHead(200); res.end("{}"); }); return; }
  if (req.url?.startsWith("/db/deploy/history")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(ROWS)); }
  res.writeHead(500); res.end("x");
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
try {
  await t("U1 the URL carries service and limit and nothing else", () => {
    assert.equal(deployHistoryUrl("http://a:8081/", {}), "http://a:8081/db/deploy/history");
    assert.equal(deployHistoryUrl("http://a:8081", { service: "cloudy-c3-api", limit: 5 }), "http://a:8081/db/deploy/history?service=cloudy-c3-api&limit=5");
  });
  await t("B1 the rows are exactly what the route serves", async () => {
    assert.deepEqual(await remoteDeployHistory({ limit: 2 }, { base }), ROWS);
    assert.equal(seen.at(-1), "/db/deploy/history?limit=2");
  });
  await t("E1 a refusing or unreachable API throws instead of answering an empty list", async () => {
    await assert.rejects(remoteDeployHistory({}, { base, fetchImpl: (async () => new Response("nope", { status: 502 })) as typeof fetch }), /HTTP 502/);
    await assert.rejects(remoteDeployHistory({}, { base, fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch }), /did not answer a list/);
    await assert.rejects(remoteDeployHistory({}, { base: "http://127.0.0.1:1" }));
  });
  await t("P1 field parity: every field recordDeploy wrote locally reaches the route's writer unchanged", async () => {
    const ev = deployEventBody("cloudy-c3-api", "ship", false, 1234.6, "log tail");
    assert.deepEqual(ev, { service: "cloudy-c3-api", step: "ship", success: false, duration_ms: 1235, output: "log tail" });
    await postDeployEvent(ev, { base });
    assert.deepEqual(posted.at(-1), ev);
    assert.deepEqual(parseDeployEvent(posted.at(-1)), ev, "the route accepts exactly what the tool posts");
    assert.deepEqual(parseDeployEvent(deployEventBody("s", "docker", true)), { service: "s", step: "docker", success: true, duration_ms: null, output: null }, "optional fields are null, as the local insert wrote them");
    const route = readFileSync(join(here, "code/api/routes/observability.ts"), "utf8");
    assert.match(route, /recordDeploy\(ev\.service, ev\.step, ev\.success, ev\.duration_ms \?\? undefined, ev\.output \?\? undefined\)/, "the route writes through the same recordDeploy (same table, same output slice)");
  });
  await t("P2 the route refuses a malformed event and the post throws on a refusal", async () => {
    for (const bad of [{}, { service: "a b", step: "x", success: true }, { service: "a", step: "", success: true }, { service: "a", step: "x", success: "yes" }, { service: "a", step: "x", success: true, duration_ms: -1 }]) assert.throws(() => parseDeployEvent(bad));
    await assert.rejects(postDeployEvent(deployEventBody("a", "x", true), { base, fetchImpl: (async () => new Response("no", { status: 400 })) as typeof fetch }), /HTTP 400/);
  });
  await t("W2 the MCP deploy tool posts to the c3 API and no longer writes its own sqlite", () => {
    const d = readFileSync(join(here, "..", "..", "infra-api_cloud-infra-mcp/src/code/mcp/tools/delivery.ts"), "utf8");
    assert.match(d, /postDeployEvent\(deployEventBody\(service, step, success, durationMs, output\)\)/);
    assert.doesNotMatch(d, /recordDeploy\(|libs\/db\.js/, "the local write is retired");
  });
  await t("W1 both MCP registrations read the route and neither reads the local deploy table", () => {
    for (const f of ["observability-read.ts", "meta.ts"]) {
      const s = readFileSync(join(here, "..", "..", "infra-api_cloud-infra-mcp/src/code/mcp/tools", f), "utf8");
      assert.match(s, /remoteDeployHistory\(\{/, f);
      assert.doesNotMatch(s, /getDeployHistory\(/, f + " must not read its own sqlite");
    }
  });
} finally { srv.close(); }
console.log(`PASS ${n}`);
