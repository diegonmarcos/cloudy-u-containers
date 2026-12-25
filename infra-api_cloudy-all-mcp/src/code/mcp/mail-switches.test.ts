// node --test mail-switches.test.ts — every refusal, OFF-always, the no-op, the mesh gate, the drift report,
// and a planted mutant that allows ON for folders_tier2 (the policy check must reject it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mailSwitches, POLICY, type Policy } from "./mail-switches.ts";
import { drift, declaredSwitches } from "./mail-switch-drift.ts";
import { meshDirect } from "./gate.ts";
import { Facade } from "./facade.ts";
import { Router } from "./router.ts";
import { DEFAULT_CATALOG, loadCatalogue, SELF } from "./catalog.ts";

const BEARER = "test-bearer-never-echoed";

function service(switches: Record<string, boolean>, index: unknown = { active_model: "local/e5-small", building_model: null }) {
  const calls: Array<{ method: string; url: string; auth?: string; body?: string }> = [];
  const f = (async (url: string, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, auth: init.headers?.Authorization, body: init.body });
    if (url.endsWith("/v1/status")) return Response.json({ modules: { search_semantic: { index } } });
    if (method === "PUT") Object.assign(switches, JSON.parse(init.body));
    return Response.json(switches);
  }) as typeof fetch;
  return { f, calls, switches, puts: () => calls.filter((c) => c.method === "PUT") };
}

const state = () => ({ folders_tier1: true, folders_tier2: false, search_semantic: false, search_graph: true });

async function run(args: Record<string, unknown>, opts: { sw?: Record<string, boolean>; index?: unknown; policy?: Policy; meshDirect?: boolean; bearer?: string } = {}) {
  const s = service(opts.sw ?? state(), "index" in opts ? opts.index : undefined);
  const r: any = await mailSwitches(args, { meshDirect: opts.meshDirect ?? true, bearer: "bearer" in opts ? opts.bearer : BEARER, fetch: s.f, policy: opts.policy });
  assert.ok(!JSON.stringify(r).includes(BEARER), "the bearer is never in an answer");
  return { r, s };
}

/** What any policy must refuse; the real one passes, the mutant must not. */
async function assertRefusesPaid(policy: Policy) {
  const { r, s } = await run({ module: "folders_tier2", on: true }, { policy });
  assert.equal(r.isError, true, "ON for folders_tier2 is refused");
  assert.equal(s.puts().length, 0, "nothing is written");
}

test("every switch attempt is audited, reads are not, and no other argument reaches the line", async () => {
  const lines: string[] = [];
  const s = service(state());
  const deps = { meshDirect: true, bearer: BEARER, fetch: s.f, audit: (l: string) => void lines.push(l) };
  await mailSwitches({}, deps);
  assert.equal(lines.length, 0, "a read is not a change");
  await mailSwitches({ module: "search_graph", on: false }, deps);
  await mailSwitches({ module: "search_graph", on: false }, deps);
  await mailSwitches({ module: "folders_tier2", on: true }, deps);
  await mailSwitches({ module: BEARER, on: BEARER, bearer: BEARER }, deps);
  assert.deepEqual(lines.map((l) => JSON.parse(l.slice(l.indexOf("{")))), [
    { module: "search_graph", on: false, outcome: "changed" },
    { module: "search_graph", on: false, outcome: "unchanged" },
    { module: "folders_tier2", on: true, outcome: "refused_or_failed" },
    { module: null, on: null, outcome: "refused_or_failed" },
  ]);
  assert.ok(!lines.join("").includes(BEARER));
});

test("ON for folders_tier2 is refused", () => assertRefusesPaid(POLICY));

test("mutant: a policy that allows ON for folders_tier2 fails the check", async () => {
  const mutant: Policy = { ...POLICY, onAllowed: [...POLICY.onAllowed, "folders_tier2"] };
  await assert.rejects(assertRefusesPaid(mutant), assert.AssertionError);
});

test("ON is refused for paid or unreadable embeddings, active or building", async () => {
  for (const index of [{ active_model: "openai/text-embedding-3-small" }, { active_model: "local/e5-small", building_model: "openai/text-embedding-3-large" }, {}, null]) {
    const { r, s } = await run({ module: "search_semantic", on: true }, { index });
    assert.equal(r.isError, true, JSON.stringify(index));
    assert.equal(s.puts().length, 0);
  }
  const { r } = await run({ module: "search_semantic", on: true });
  assert.equal(r.changed, true, "the local embedder costs 0 USD");
});

test("tier1 mode, unknown modules, extra or half arguments and a bearer argument are refused", async () => {
  for (const args of [
    { module: "folders_tier1", on: true, mode: "apply" }, { mode: "shadow" }, { module: "paid_embeddings", on: true },
    { module: "paid_embeddings", on: false }, { module: "folders_tier1" }, { on: true }, { module: "folders_tier1", on: "true" },
    { module: "search_graph", on: false, bearer: "x" }, { module: "search_graph", on: false, url: "http://elsewhere" },
  ]) {
    const { r, s } = await run(args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.equal(s.puts().length, 0);
  }
});

test("OFF is always allowed: every module, with the bearer from the environment", async () => {
  for (const module of POLICY.modules) {
    const on = Object.fromEntries(POLICY.modules.map((m) => [m, true]));
    const { r, s } = await run({ module, on: false }, { sw: on, index: { active_model: "paid/model" } });
    assert.equal(r.changed, true, module);
    assert.equal(s.puts()[0].auth, `Bearer ${BEARER}`);
    assert.deepEqual(JSON.parse(s.puts()[0].body!), { [module]: false });
    assert.match(r.mirror, /build\.json/);
  }
});

test("OFF is still sent when the current switches cannot be read", async () => {
  let put = 0;
  const f = (async (_u: string, init: any = {}) => {
    if (init.method !== "PUT") return new Response("down", { status: 503 });
    put++;
    return Response.json({ search_graph: false });
  }) as typeof fetch;
  const r: any = await mailSwitches({ module: "search_graph", on: false }, { meshDirect: true, bearer: BEARER, fetch: f });
  assert.equal(r.changed, true);
  assert.equal(put, 1);
});

test("a read and OFF on an already-off module write nothing and need no bearer", async () => {
  const read = await run({}, { bearer: undefined });
  assert.deepEqual(read.r.switches, state());
  const noop = await run({ module: "folders_tier2", on: false }, { bearer: undefined });
  assert.equal(noop.r.changed, false);
  assert.equal(noop.s.puts().length, 0);
});

test("a change without a bearer in the environment is refused", async () => {
  const { r, s } = await run({ module: "search_graph", on: false }, { bearer: undefined });
  assert.equal(r.isError, true);
  assert.equal(s.puts().length, 0);
});

test("mesh only: the public door, a foreign peer and a call without a request are refused", async () => {
  assert.equal(meshDirect({ remoteAddress: "10.0.0.6", headers: {} }, {}), true);
  assert.equal(meshDirect({ remoteAddress: "::ffff:10.0.0.1", headers: {} }, {}), true);
  assert.equal(meshDirect({ remoteAddress: "10.0.0.1", headers: { "x-forwarded-for": "203.0.113.9" } }, {}), false);
  assert.equal(meshDirect({ remoteAddress: "10.0.0.1", headers: { authorization: "Bearer x" } }, {}), false);
  assert.equal(meshDirect({ remoteAddress: "203.0.113.9", headers: {} }, {}), false);
  const { r, s } = await run({}, { meshDirect: false });
  assert.equal(r.isError, true);
  assert.equal(s.calls.length, 0);
  const f = new Facade(loadCatalogue(), new Router(DEFAULT_CATALOG, { listTools: async () => [], callTool: async () => ({}) }, { selfName: SELF }));
  const c: any = await f.call("mail.intel.switches", {});
  assert.match(c.content[0].text, /mesh only/, "no request context = refused");
});

test("catalogued once, as write access", () => {
  const t = loadCatalogue().tools.filter((x) => x.backend.params_mode === "local");
  assert.deepEqual(t.map((x) => [x.name, x.access]), [["mail.intel.switches", "write"]]);
});

test("the policy's modules and local models are the service's own", () => {
  const src = (f: string) => readFileSync(new URL(`../../../../user-comm_cloud-mail-intel-api/src/crate/src/${f}`, import.meta.url), "utf8");
  const list = (text: string, name: string) => [...new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(text)![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(POLICY.modules, list(src("lib.rs"), "MODULES"));
  assert.deepEqual(POLICY.localModels, list(src("search.rs"), "LOCAL_MODELS"));
});

test("drift reports every running switch that differs from build.json", () => {
  const declared = declaredSwitches(readFileSync(new URL("../../../../user-comm_cloud-mail-intel-api/build.json", import.meta.url), "utf8"));
  assert.deepEqual(drift(declared, { ...declared }), []);
  for (const m of POLICY.modules) assert.equal(drift(declared, { ...declared, [m]: !declared[m] }).length, 1, m);
  assert.throws(() => declaredSwitches("{}"));
});
