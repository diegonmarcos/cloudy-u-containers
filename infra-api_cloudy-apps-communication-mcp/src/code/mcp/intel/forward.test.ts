// #2214 the intel forward: an allowed path passes (mesh, token-free), a path off the allowlist is 404, the public path
// without a valid bearer is 401, the caller's identity is forwarded, and a widened allowlist is refused.
// Run: node --test forward.test.ts   (no node_modules needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowed, handleIntelForward, loadRules, validateRules, type ForwardRule } from "./forward.ts";

const here = dirname(fileURLToPath(import.meta.url));
const declared: ForwardRule[] = JSON.parse(readFileSync(join(here, "..", "..", "..", "..", "build.json"), "utf-8")).mail_intel.forward;

const hits: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
const intel = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    hits.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});
const verifier = createServer((req, res) => { res.writeHead(req.headers.authorization === "Bearer good" ? 200 : 401); res.end(); });
let front: ReturnType<typeof createServer>;

async function listen(s: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
}

test.before(async () => {
  const ip = await listen(intel);
  const vp = await listen(verifier);
  front = createServer(async (req, res) => {
    const done = await handleIntelForward(req, res, { rules: loadRules(JSON.stringify(declared)), base: `http://127.0.0.1:${ip}`, verifyUrl: `http://127.0.0.1:${vp}/auth`, log: () => {} });
    if (!done) { res.writeHead(418); res.end(); }
  });
  await listen(front);
});
test.after(() => { intel.close(); verifier.close(); front.close(); });

function call(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: (front.address() as AddressInfo).port, method, path, headers }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("an allowed path passes on the mesh without a token, with the caller's identity", async () => {
  const r = await call("GET", "/v1/intel/graph/neighbors?node=bob%40beta.org&depth=2");
  assert.equal(r.status, 200);
  const h = hits.at(-1)!;
  assert.equal(h.url, "/v1/graph/neighbors?node=bob%40beta.org&depth=2");
  assert.match(String(h.headers["x-c3-caller"]), /^mesh:127\.0\.0\.1$/);
  assert.equal(h.headers.authorization, undefined, "no bearer invented on the mesh");
  assert.equal((await call("GET", "/v1/intel/graph/thread/T1")).status, 200);
  assert.equal(hits.at(-1)!.url, "/v1/graph/thread/T1");
  assert.equal((await call("GET", "/v1/other")).status, 418, "other routes are not the forward's");
});

test("a path or method off the allowlist is 404 and never reaches the service", async () => {
  const before = hits.length;
  for (const [m, p] of [["POST", "/v1/intel/reindex"], ["PUT", "/v1/intel/switches"], ["GET", "/v1/intel/switches"], ["GET", "/v1/intel/graph/../switches"],
    ["DELETE", "/v1/intel/feedback"], ["GET", "/v1/intel/feedback"], ["GET", "/v1/intel/graph/thread/a/b"], ["GET", "/v1/intel/nope"]]) {
    const r = await call(m, p);
    assert.equal(r.status, 404, `${m} ${p}`);
  }
  assert.equal(hits.length, before);
});

test("the public path needs a valid fleet bearer; with one it passes and the bearer reaches the POST only", async () => {
  const pub = { "x-forwarded-for": "203.0.113.9", "x-forwarded-host": "mcp.diegonmarcos.com" };
  assert.equal((await call("GET", "/v1/intel/status", pub)).status, 401);
  assert.equal((await call("GET", "/v1/intel/status", { ...pub, "x-fleet-authorization": "Bearer bad" })).status, 401);
  const ok = await call("GET", "/v1/intel/status", { ...pub, "x-fleet-authorization": "Bearer good" });
  assert.equal(ok.status, 200);
  assert.match(String(hits.at(-1)!.headers["x-c3-caller"]), /^bearer:[0-9a-f]{12}$/);
  assert.equal(hits.at(-1)!.headers.authorization, undefined, "a GET carries no bearer to the service");
  const post = await call("POST", "/v1/intel/feedback", { ...pub, "x-fleet-authorization": "Bearer good", "content-type": "application/json" }, '{"email_id":"e1","keyword":"$c3s_1a1"}');
  assert.equal(post.status, 200);
  assert.equal(hits.at(-1)!.headers.authorization, "Bearer good");
  assert.equal(hits.at(-1)!.body, '{"email_id":"e1","keyword":"$c3s_1a1"}');
});

test("the declared allowlist is exact, and any widening of it is refused", () => {
  assert.deepEqual(declared.map((r) => `${r.method} ${r.path}`).sort(), [
    "GET /v1/costs", "GET /v1/graph/neighbors", "GET /v1/graph/path", "GET /v1/graph/stats", "GET /v1/graph/thread/:id",
    "GET /v1/graph/threads", "GET /v1/messages/:id/classification", "GET /v1/search", "GET /v1/status", "GET /v1/taxonomy",
    "POST /v1/feedback", "POST /v1/tier1/resume", "POST /v1/tier1/rollback",
  ]);
  // mutants: a wildcard, a forbidden path, another method
  for (const bad of [{ method: "GET", path: "/v1/*" }, { method: "GET", path: "/v1/graph/*rest" }, { method: "POST", path: "/v1/reindex" },
    { method: "GET", path: "/v1/switches" }, { method: "PUT", path: "/v1/status" }, { method: "GET", path: "/health" }] as ForwardRule[]) {
    assert.throws(() => validateRules([...declared, bad]), `${bad.method} ${bad.path}`);
  }
  assert.ok(!allowed(declared, "GET", "/v1/graph/thread/.."));
  assert.ok(!allowed(declared, "GET", "/v1/graph/thread/"));
  const compose = readFileSync(join(here, "..", "..", "..", "compose.nix"), "utf-8");
  assert.match(compose, /MAIL_INTEL_FORWARD\s*=/);
  const http = readFileSync(join(here, "..", "http.ts"), "utf-8");
  assert.match(http, /handleIntelForward\(/, "mounted in front of the MCP transport");
});
