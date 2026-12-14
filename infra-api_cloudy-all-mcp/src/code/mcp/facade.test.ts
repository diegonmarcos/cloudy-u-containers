// Run: node --test mcp/facade.test.ts   (Node >= 22.18, no dependencies) — #2110 search-only router.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Router, type Backend } from "./router.ts";
import { Facade, validate } from "./facade.ts";
import { SearchIndex, LIMIT_MAX } from "./search.ts";
import { loadCatalogue, DEFAULT_CATALOG } from "./catalog.ts";
import { SURFACE, SURFACE_NAMES, SURFACE_BUDGET_BYTES, surfaceBytes } from "./surface.ts";
import { verdict, type ProbeReport } from "./probe.ts";

const cat = loadCatalogue();

function fakeRouter() {
  const calls: Array<{ s: string; t: string; a: any }> = [];
  const tools: Record<string, string[]> = {};
  for (const t of cat.tools) (tools[t.backend.server] ??= []).push(t.backend.tool);
  const backend: Backend = {
    async listTools(e) { return [...new Set([...(tools[e.name] ?? []), "c3_ops", "superapp"])].map((name) => ({ name })); },
    async callTool(e, t, a) { calls.push({ s: e.name, t, a }); return { content: [{ type: "text", text: "ok" }] }; },
  };
  return { router: new Router(DEFAULT_CATALOG, backend, { selfName: "cloudy-all-mcp" }), calls };
}

test("a fresh agent finds 'grant a GCP IAM role' in one search (top hit)", () => {
  const f = new Facade(cat, fakeRouter().router);
  const r: any = f.search("grant a GCP IAM role", 5);
  assert.equal(r.results[0].name, "gcp.iam.grant_role");
  assert.equal(r.results[0].access, "admin");
  assert.ok(r.results[0].input_schema.properties.role);
});

test("a fresh agent finds 'list phone apps' in one search (top hit)", () => {
  const f = new Facade(cat, fakeRouter().router);
  const r: any = f.search("list phone apps", 5);
  assert.equal(r.results[0].name, "phone.apps.list");
});

test("search returns at most limit (default 5, max 10) trimmed hits", () => {
  const ix = new SearchIndex(cat);
  assert.equal(ix.search("docker").results.length, 5);
  assert.equal(ix.search("docker", 50).results.length, LIMIT_MAX);
  for (const h of ix.search("mail", 10).results) {
    assert.deepEqual(Object.keys(h).sort(), ["access", "input_schema", "name", "summary"]);
    assert.ok(!h.summary.includes("\n") && h.summary.length <= 162, h.name);
  }
});

test("a broad query returns a category overview with counts, never the tools", () => {
  const f = new Facade(cat, fakeRouter().router);
  for (const q of ["*", "", "all", undefined]) {
    const r: any = f.search(q, 10);
    assert.equal(r.overview, true);
    assert.equal(r.total_tools, cat.tools.length);
    assert.ok(!("results" in r));
    assert.ok(JSON.stringify(r).length < 4096);
  }
});

test("router surface is exactly search/describe/call/list_servers and under the byte budget", () => {
  assert.deepEqual(SURFACE.map((t) => t.name), [...SURFACE_NAMES]);
  assert.ok(surfaceBytes() < SURFACE_BUDGET_BYTES, `${surfaceBytes()} B`);
  assert.match(SURFACE[0].description, /search_tools.*describe_tool.*call_tool/);
});

test("describe_tool gives the full entry; call_tool maps each params mode", async () => {
  const { router, calls } = fakeRouter();
  const f = new Facade(cat, router);
  const d: any = f.describe("gcp.run_cli");
  assert.match(d.description, /Access: ADMIN/);
  assert.match(d.description, /Runs as:/);
  assert.ok(d.input_schema.properties.command);
  await f.call("gcp.run_cli", { command: "projects list" });
  assert.deepEqual(calls.at(-1), { s: "cloudy-c3-mcp", t: "infra_obs", a: { method: "vps_gcloud", params: { command: "projects list" } } });
  await f.call("workspace.calendar.list_calendars", { user_google_email: "x@y.z" });
  assert.equal(calls.at(-1)!.a.params, JSON.stringify({ user_google_email: "x@y.z" }));
  await f.call("gpersonal.gmail_search", { query: "is:unread" });
  assert.deepEqual(calls.at(-1)!.a, { query: "is:unread", method: "gmail_search" });
  await f.call("code.pub.graph.search", { query: "caddy" });
  assert.deepEqual(calls.at(-1), { s: "cloudy-cgc-pub-mcp", t: "cgc.codegraph.search", a: { query: "caddy" } });
});

test("wrappers build the CLI command and refuse injection", async () => {
  const { router, calls } = fakeRouter();
  const f = new Facade(cat, router);
  await f.call("gcp.iam.grant_role", { project: "my-proj-1", member: "user:a@b.com", role: "roles/editor" });
  assert.equal(calls.at(-1)!.a.params.command, "projects add-iam-policy-binding my-proj-1 --member=user:a@b.com --role=roles/editor --condition=None --format=json");
  const bad: any = await f.call("gcp.iam.grant_role", { project: "my-proj-1", member: "user:a@b.com --impersonate-service-account=x", role: "roles/editor" });
  assert.equal(bad.isError, true);
  assert.equal(validate({ properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }, {}), "missing required param 'a'");
});

test("legacy names and raw <server>/<tool> stay callable (aliases kept)", async () => {
  const { router, calls } = fakeRouter();
  const f = new Facade(cat, router);
  await f.call("cloud-infra-mcp/infra_obs#vps_gcloud", { command: "auth" });
  assert.equal(calls.at(-1)!.a.method, "vps_gcloud");
  await f.call("obs.debug.vps_gcloud", { command: "auth" });
  assert.equal(calls.at(-1)!.t, "infra_obs");
  await f.call("cloud-infra-mcp/c3_ops", { method: "x" });
  assert.deepEqual(calls.at(-1), { s: "cloudy-c3-mcp", t: "c3_ops", a: { method: "x" } });
  const u: any = f.describe("no.such.tool");
  assert.equal(u.isError, true);
});

test("probe verdict fails on a dead server, a fifth router tool, an over-budget surface and snapshot drift", () => {
  const ok: ProbeReport = { at: "", surface: { names: [...SURFACE_NAMES], bytes: 100, budget: 2048 },
    servers: { a: { urls: [{ url: "http://a", ok: true, tools: 1, names: ["t"], ms: 1 }] } }, snapshot_missing: {} };
  assert.deepEqual(verdict(ok), []);
  const dead = structuredClone(ok); dead.servers.a.urls.push({ url: "https://c3-pvt/a/mcp", ok: false, error: "initialize HTTP 404", ms: 1 });
  assert.equal(verdict(dead).length, 1);
  const extra = structuredClone(ok); extra.surface.names.push("list_tools");
  assert.equal(verdict(extra).length, 1);
  const big = structuredClone(ok); big.surface.bytes = 4096;
  assert.equal(verdict(big).length, 1);
  const drift = structuredClone(ok); drift.snapshot_missing = { a: ["new_tool"] };
  assert.equal(verdict(drift).length, 1);
});
