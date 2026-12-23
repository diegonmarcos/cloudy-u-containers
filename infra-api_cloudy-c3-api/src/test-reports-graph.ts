// #1978 G1-G3 graph routes over a published c3-report/v1 body: the pure views (shared/libs/reports-graph.ts) against a fixture shaped like the
// gcp_proxy_oom report of health-core (one inferred root, caused checks in other layers), the route wiring in routes/reports.ts (read from
// source), and a mutation proof: each planted defect in the library makes at least one assertion fail. No network, no server.
// Usage: node test-reports-graph.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const LIB_URL = new URL("./code/shared/libs/reports-graph.ts", import.meta.url);
const LIB_SRC = readFileSync(LIB_URL, "utf8");
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

const chk = (id: string, layer: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, layer, entity: { kind: "", id: "" }, name: id, passed: status === "ok", status, details: "", needs: [], evidence: [], explained_by: null, confidence: "measured", vantage: "fleet", code: null, ...extra });

// vms.alive:hub is the root; mesh.hub and svc.api need it; lights.gitea needs mesh.hub (blind: caused two hops down); vms.ok is fine;
// containers.up is down with NO failing need (a second root); weird.x is a layer the engine does not rank; pend is pending.
const BODY = {
  schema: "c3-report/v1", engine: "cloud-xray", run: { id: "r1", finished: "2026-12-12T10:00:00Z", vantage: "fleet:oci" }, status: "RED",
  attribution: { roots: ["vms.alive:hub", "containers.up:a"], chains: {} },
  sections: [{ id: "vms", title: "VMs (mesh tcp, ssh)", layer: "vms", status: "red", rows: [] }, { id: "X1", title: "Identity", layer: "vms", status: "ok", rows: [] }],
  checks: [
    chk("vms.alive:hub", "vms", "down"),
    chk("vms.ok", "vms", "ok"),
    chk("mesh.hub:wg0", "mesh", "down", { needs: ["vms.alive:hub"], explained_by: "vms.alive:hub" }),
    chk("services.api", "services", "down", { needs: ["vms.alive:hub", "containers.up:gone"], explained_by: "vms.alive:hub", code: 502 }),
    chk("services.lights", "services", "blind", { needs: ["mesh.hub:wg0"], explained_by: "vms.alive:hub" }),
    chk("services.gated", "services", "gated", { needs: ["containers.up:a"], explained_by: "containers.up:a" }),
    chk("containers.up:a", "containers", "down"),
    chk("containers.warn", "containers", "warn"),
    chk("containers.ns", "containers", "not_served"),
    chk("weird.x", "weird", "unknown"),
    chk("pend", "weird", "pending"),
  ],
};
const TEXT = JSON.stringify(BODY);

type Lib = typeof import("./code/shared/libs/reports-graph.ts");
let asserts = 0;
const a = {
  eq: (x: unknown, y: unknown, m?: string) => { asserts++; assert.deepEqual(x, y, m); },
  ok: (x: unknown, m?: string) => { asserts++; assert.ok(x, m); },
};

/** Every assertion about the library; throws on the first failure. */
function suite(L: Lib): void {
  const parsed = L.parseReport(TEXT);
  assert.ok("report" in parsed, "the fixture parses");
  const r = (parsed as any).report;

  // parse
  a.eq(r.checks.length, 11);
  a.eq(r.checks.find((c: any) => c.id === "weird.x").status, "blind", "unknown reads as blind (health-core Status::parse)");
  a.eq(r.checks.find((c: any) => c.id === "pend").status, "pending");
  a.eq(r.roots, ["vms.alive:hub", "containers.up:a"]);
  a.eq(r.layerTitles, { vms: "VMs (mesh tcp, ssh)" }, "a layer title comes only from the section whose id is the layer");
  a.eq(L.parseReport("{nope"), { error: "the published body is not JSON" });
  a.eq(L.parseReport(JSON.stringify({ schema: "x", checks: [] })), { error: "the published body is not a c3-report/v1 report" });
  a.eq(L.parseReport(JSON.stringify([1])), { error: "the published body is not a c3-report/v1 report" });
  a.eq(L.parseReport(JSON.stringify({ schema: "c3-report/v1" })), { error: "the c3-report/v1 body has no checks[]" });
  a.eq(L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [{ status: "ok" }] })), { error: "a check without an id" });
  a.eq(L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [chk("a", "x", "ok"), chk("a", "x", "ok")] })), { error: "duplicate check id a" });
  const bare = L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [{ id: "z", status: "weird-status" }] })) as any;
  a.eq(bare.report.checks[0], { id: "z", layer: "", entity: { kind: "", id: "" }, name: "z", status: "pending", confidence: "measured", vantage: "", code: null, needs: [], explained_by: null });
  a.eq(bare.report.roots, []);

  // families and ids
  for (const f of ["cloud_xray_full", "cloud_health_layers", "cloud_xray_vm_oci-apps", "cloud_xray_service_cloud-me_api", "cloud_xray_device_A37"]) a.ok(L.graphFamilyOk(f), f);
  for (const f of ["", "cloud_url_health", "cloud_health_daily", "cloud_mail_full", "cloud_xray_vm_", "cloud_xray_vm_a/b", "cloud_xray_vm_..", "../cloud_xray_full", "cloud_xray_full.json"]) a.ok(!L.graphFamilyOk(f), JSON.stringify(f));
  for (const id of ["vms.alive:hub", "containers.up:oci-apps/caddy", "lights.private:gitea@v6", "a{b}"]) a.ok(L.CHECK_ID_RE.test(id), id);
  for (const id of ["", "a b", "a;b", "x".repeat(161), "$(id)"]) a.ok(!L.CHECK_ID_RE.test(id), JSON.stringify(id));

  // G1
  const g = L.graphOf("cloud_xray_full", r);
  a.eq(g.schema, "c3-graph/v1");
  a.eq(g.source, { schema: "c3-report/v1", engine: "cloud-xray", run_id: "r1", finished: "2026-12-12T10:00:00Z", status: "RED", vantage: "fleet:oci" });
  a.eq(g.nodes.length, 11);
  a.eq(g.nodes.find((n: any) => n.id === "services.api"), { id: "services.api", layer: "services", entity: { kind: "", id: "" }, name: "services.api", status: "down", confidence: "measured", vantage: "fleet", code: 502, explained_by: "vms.alive:hub", root: false });
  a.eq(g.nodes.filter((n: any) => n.root).map((n: any) => n.id), ["vms.alive:hub", "containers.up:a"]);
  a.eq(g.edges, [
    { from: "mesh.hub:wg0", to: "vms.alive:hub", kind: "needs", failing: true },
    { from: "services.api", to: "vms.alive:hub", kind: "needs", failing: true },   // the need on containers.up:gone is not a check of the report: dropped
    { from: "services.lights", to: "mesh.hub:wg0", kind: "needs", failing: true },
    { from: "services.gated", to: "containers.up:a", kind: "needs", failing: true },
  ]);
  a.eq(g.layers, ["vms", "mesh", "containers", "services", "weird"], "rank order, the unranked layer last");
  a.eq(g.counts, { nodes: 11, edges: 4, failing: 7, roots: 2 });
  const gl = L.graphOf("f", r, { layer: "services" });
  a.eq(gl.nodes.map((n: any) => n.id), ["services.api", "services.lights", "services.gated"]);
  a.eq(gl.edges, [], "an edge whose end is outside the layer is dropped with it");
  a.eq(gl.roots, []);
  a.eq(gl.layers, ["services"]);
  const gf = L.graphOf("f", r, { failingOnly: true });
  a.eq(gf.nodes.map((n: any) => n.id), ["vms.alive:hub", "mesh.hub:wg0", "services.api", "services.lights", "services.gated", "containers.up:a", "weird.x"]);
  a.eq(gf.counts, { nodes: 7, edges: 4, failing: 7, roots: 2 });
  const ok = L.graphOf("f", r, { failingOnly: true, layer: "vms" });
  a.eq(ok.nodes.map((n: any) => n.id), ["vms.alive:hub"]);
  const edgeToOk = L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [chk("a", "x", "down"), chk("b", "x", "down", { needs: ["a", "c"] }), chk("c", "x", "ok")] })) as any;
  a.eq(L.graphOf("f", edgeToOk.report).edges, [{ from: "b", to: "a", kind: "needs", failing: true }, { from: "b", to: "c", kind: "needs", failing: false }], "failing is the state of the needed check");

  // G2
  a.eq(L.checkView("f", r, "nope"), null);
  const root = L.checkView("f", r, "vms.alive:hub") as any;
  a.eq(root.chain, ["vms.alive:hub"]);
  a.eq(root.root, "vms.alive:hub");
  a.eq(root.explains, ["mesh.hub:wg0", "services.api", "services.lights"]);
  a.eq(root.needed_by.map((n: any) => n.id), ["mesh.hub:wg0", "services.api"]);
  a.eq(root.needs, []);
  a.eq(root.check.root, true);
  const deep = L.checkView("f", r, "services.lights") as any;
  a.eq(deep.chain, ["services.lights", "mesh.hub:wg0", "vms.alive:hub"], "the path runs over the needs, through failing checks");
  a.eq(deep.root, "vms.alive:hub");
  a.eq(deep.needs.map((n: any) => n.id), ["mesh.hub:wg0"]);
  a.eq(deep.explains, ["mesh.hub:wg0", "services.api", "services.lights"], "what the same root explains, the check itself included");
  const api = L.checkView("f", r, "services.api") as any;
  a.eq(api.chain, ["services.api", "vms.alive:hub"]);
  a.eq(api.needs.map((n: any) => n.id), ["vms.alive:hub"], "a need that is no check is not listed");
  const healthy = L.checkView("f", r, "vms.ok") as any;
  a.eq([healthy.chain, healthy.root, healthy.explains], [[], null, []]);
  const warn = L.checkView("f", r, "containers.warn") as any;
  a.eq([warn.chain, warn.root], [[], null], "a warning is not failing: no chain");
  const blindNoCause = L.checkView("f", r, "weird.x") as any;
  a.eq([blindNoCause.chain, blindNoCause.root], [["weird.x"], null], "a blind check with no cause has itself as chain and no root");
  const gated = L.checkView("f", r, "services.gated") as any;
  a.eq(gated.chain, ["services.gated", "containers.up:a"]);
  const subset = L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [chk("x", "l", "down", { explained_by: "elsewhere" })] })) as any;
  a.eq((L.checkView("f", subset.report, "x") as any).chain, ["x", "elsewhere"], "a root outside the report keeps the two ends");
  // a path never runs through a check that is not failing: C needs M (ok) which needs the root R; C is still explained by R
  const viaOk = L.parseReport(JSON.stringify({ schema: "c3-report/v1", attribution: { roots: ["R"] }, checks: [chk("R", "l", "down"), chk("M", "l", "ok", { needs: ["R"] }), chk("C", "l", "down", { needs: ["M"], explained_by: "R" })] })) as any;
  a.eq((L.checkView("f", viaOk.report, "C") as any).chain, ["C", "R"], "an ok check is not a hop of the cause");
  // a malformed report that explains a check by itself never lists the check among what it explains
  const selfExplained = L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [chk("S", "l", "down", { explained_by: "S" })] })) as any;
  const sv = L.checkView("f", selfExplained.report, "S") as any;
  a.eq([sv.chain, sv.root, sv.explains], [["S"], "S", []]);
  a.eq(L.pathOver(r, "services.lights", "services.lights"), ["services.lights"]);
  a.eq(L.pathOver(r, "vms.ok", "vms.alive:hub"), []);
  a.eq(L.pathOver(r, "nope", "vms.alive:hub"), []);

  // G3
  const ly = L.layersView("f", r);
  a.eq(ly.layers.map((l: any) => l.layer), ["vms", "mesh", "containers", "services", "weird"]);
  const by = Object.fromEntries(ly.layers.map((l: any) => [l.layer, l]));
  a.eq(by.vms, { layer: "vms", title: "VMs (mesh tcp, ssh)", rank: 1, light: "red", counts: { ok: 1, warn: 0, down: 1, caused: 0, blocked: 0, not_served: 0 }, checks: 2, roots: ["vms.alive:hub"] });
  a.eq(by.mesh.light, "red_hollow", "down, all explained by a root in ANOTHER layer");
  a.eq(by.mesh.counts, { ok: 0, warn: 0, down: 0, caused: 1, blocked: 0, not_served: 0 });
  a.eq(by.containers.light, "red");
  a.eq(by.containers.counts, { ok: 0, warn: 1, down: 1, caused: 0, blocked: 0, not_served: 1 });
  a.eq(by.services.light, "red_hollow");
  a.eq(by.services.counts, { ok: 0, warn: 0, down: 0, caused: 1, blocked: 1, not_served: 0 }, "the blind check counts in none of the six");
  a.eq(by.services.title, "services", "no section title: the id");
  a.eq([by.weird.rank, by.weird.light], [null, "amber"], "blind and pending: amber from the blind one");
  const lights = (cs: any[]) => (L.layerLight("l", cs.map((c) => ({ ...(L.parseReport(JSON.stringify({ schema: "c3-report/v1", checks: [chk(c.id, "l", c.status, { explained_by: c.by ?? null })] })) as any).report.checks[0] }))) as any).light;
  a.eq(lights([{ id: "a", status: "ok" }]), "green");
  a.eq(lights([{ id: "a", status: "ok" }, { id: "b", status: "warn" }]), "amber");
  a.eq(lights([{ id: "a", status: "gated" }]), "amber");
  a.eq(lights([{ id: "a", status: "pending" }]), "grey");
  a.eq(lights([{ id: "a", status: "not_served" }]), "grey");
  a.eq(lights([{ id: "a", status: "down" }]), "red");
  a.eq(lights([{ id: "a", status: "down", by: "a" }]), "red", "a down explained by a root in the SAME layer is red");
  a.eq(L.layerLight("empty", r.checks).light, "grey");
}

const t = (name: string, fn: () => void) => { fn(); console.log(`ok - ${name}`); };
const lib = (await import(LIB_URL.href)) as Lib;

t("the pure views over a published report (parse, G1, G2, G3) hold every assertion", () => suite(lib));

t("wiring: the routes use the helpers, read the same private body, answer 422 for a body that is not c3-report/v1", () => {
  const r = src("./code/api/routes/reports.ts");
  assert.match(r, /from "\.\.\/\.\.\/shared\/libs\/reports-graph\.js"/);
  for (const route of ['"/reports/graph/:family"', '"/reports/graph/:family/check/:id"', '"/reports/graph/:family/layers"']) assert.ok(r.includes(route), route);
  assert.match(r, /if \(!graphFamilyOk\(family\)\) \{\s*reply\.code\(400\)/);
  assert.match(r, /readReportBody\(DATA_REPO, dataPath\(DATA_PATH, family\), viaProxy, viaGitHub\(process\.env\.GITHUB_TOKEN\)\)/);   // #1978 git-proxy-api first, GitHub with the token as the fallback
  assert.match(r, /reply\.code\(got\.status\)\.send\(\{ error: got\.status === 404 \? `NOT_FOUND: \$\{family\} is not published yet` : got\.error \}\)/);
  assert.match(r, /reply\.code\(422\)\.send\(\{ error: parsed\.error \}\)/);
  // #1978 a missing GITHUB_TOKEN no longer refuses the route (git-proxy-api serves the body); the refusal that is left names the allow-list and lives in the reader
  assert.ok(!/GITHUB_TOKEN not configured on c3-infra-api: cloud-data is private/.test(r));
  assert.match(src("./code/shared/libs/report-readers.ts"), /status: proxyStatus === 403 \? 501 : 502/);
  assert.match(r, /graphOf\(req\.params\.family, r, \{ layer: req\.query\.layer, failingOnly: req\.query\.failing === "1" \}\)/);
  assert.match(r, /checkView\(req\.params\.family, r, req\.params\.id\)/);
  assert.match(r, /layersView\(req\.params\.family, r\)/);
  assert.match(r, /if \(!CHECK_ID_RE\.test\(req\.params\.id\)\) return reply\.code\(400\)/);
  assert.match(r, /NOT_FOUND: no check \$\{req\.params\.id\} in \$\{req\.params\.family\}/);
  // the existing routes stay (add-only)
  for (const route of ['"/reports/runners"', '"/reports/status"', '"/reports/runs"', '"/reports/runs/:id"', '"/reports/data/:family"', '"/reports/run"']) assert.ok(r.includes(route), route);
});

// mutation proof: every planted defect must turn at least one assertion red
const MUTANTS: [string, string, string][] = [
  ["rank order reversed", "rank(a) - rank(b)", "rank(b) - rank(a)"],
  ["edge failing flag inverted", "failing: failing(t.status) }", "failing: !failing(t.status) }"],
  ["unknown status not blind", 'st === "unknown" ? "blind"', 'st === "unknown" ? "pending"'],
  ["caused counted as down", 'c.status === "down" && c.explained_by !== null', 'c.status === "down" && c.explained_by === null'],
  ["gated not blocked", 'else if (c.status === "gated") k.blocked++', 'else if (c.status === "gated") k.not_served++'],
  ["hollow light lost", 'else if (downs.length > 0) light = "red_hollow"', 'else if (downs.length > 0) light = "red"'],
  ["root in another layer is red", "layerOf.get(c.explained_by) === layer", "layerOf.get(c.explained_by) !== layer"],
  ["warn not amber", 'c.status === "warn" || c.status === "blind"', 'c.status === "blind"'],
  ["chain path ignores failing", "!failing(c.status)) continue;", "false) continue;"],
  ["a healthy check gets a chain", "if (failing(c.status)) {\n    if (root", "if (true) {\n    if (root"],
  ["explains includes the root", "o.id !== root && o.explained_by === root", "o.explained_by === root"],
  ["failing filter dropped", "if (opts.failingOnly) keep", "if (false) keep"],
  ["layer filter dropped", "if (opts.layer) keep", "if (false) keep"],
  ["duplicate ids accepted", "if (seen.has(raw.id)) return", "if (false) return"],
  ["schema not checked", 'j.schema !== "c3-report/v1"', 'false'],
  ["family guard open", "return m !== null && !m[2].includes(\"..\");", "return m !== null;"],
  ["edge to a filtered-out node kept", "if (t && kept.has(n))", "if (t)"],
  ["roots not filtered by options", "roots: r.roots.filter((x) => kept.has(x)),\n    layers", "roots: r.roots,\n    layers"],
];
const dir = mkdtempSync(join(tmpdir(), "reports-graph-mut-"));
const survived: string[] = [];
try {
  let n = 0;
  for (const [name, from, to] of MUTANTS) {
    assert.ok(LIB_SRC.includes(from), `mutant "${name}": the anchor text is not in the library any more`);
    const mutated = LIB_SRC.replace(from, to);
    assert.notEqual(mutated, LIB_SRC, `mutant "${name}" changed nothing`);
    const f = join(dir, `m${n++}.ts`);
    writeFileSync(f, mutated);
    const m = (await import(pathToFileURL(f).href)) as Lib;
    let red = false;
    try { suite(m); } catch { red = true; }
    if (!red) survived.push(name);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
assert.deepEqual(survived, [], `surviving mutants: ${survived.join(", ")}`);
console.log(`ok - mutation proof: ${MUTANTS.length} planted defects, each makes the suite red`);
console.log(`PASS test-reports-graph (${asserts} assertions on the real library, ${MUTANTS.length} mutants killed)`);
