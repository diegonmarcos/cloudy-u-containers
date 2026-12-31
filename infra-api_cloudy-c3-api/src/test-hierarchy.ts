// Hierarchy parity guard for cloudy-c3-api (#1495): every route is owned by exactly one node of the ONE declared hierarchy
// (code/shared/c3-hierarchy.json, generated from the Cloud-C3 app's build.json in cloudy-u-android and shared byte-equal with cloudy-c3-mcp),
// no mapping pattern is dead, a tree path serves the same route as its legacy path, legacy paths are untouched, the Containers
// project tabs and Filters scope the services list. No network, no server.
// Usage: node test-hierarchy.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { canonicalPath, filterServices, kindOf, leaves, loadHierarchy, ownerOfRoute, projectOf, renamedSegs, rewriteTreeUrl, routeMatches } from "./code/api/hierarchy.ts";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };

/** The pin: change it together with ac_cloud-c3/data/c3_hierarchy.json (the app's generator) and cloudy-c3-mcp's test-c3-tree.mts. */
const HIERARCHY_SHA256 = "aa041a5346c82c933ec5d83b295cefe1216dd30c71d9bb3965050914c60e4d6c";

/** Every registered route path of routes/*.ts, `/:kind(apk|containers)/...` expanded, template parts as a parameter. */
function routes(): string[] {
  const dir = new URL("./code/api/routes/", import.meta.url);
  const out = new Set<string>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const src = readFileSync(new URL(f, dir), "utf8");
    for (const m of src.matchAll(/\b(?:app|fastify)\.(?:get|post|put|delete|patch)(?:<[^()]*>)?\(\s*["'`](\/[^"'`]*)["'`]/g)) {
      const raw = m[1].replace(/\$\{[^}]*\}/g, ":p");
      const k = raw.match(/^\/:kind\(([^)]+)\)(.*)$/);
      if (k) for (const kind of k[1].split("|")) out.add(`/${kind}${k[2]}`);
      else out.add(raw);
    }
  }
  return [...out];
}

const h = loadHierarchy();
const L = leaves(h);
const all = routes();

t("the hierarchy file is the pinned one (same bytes as cloudy-c3-mcp, generated in cloudy-u-android)", () => {
  assert.equal(createHash("sha256").update(readFileSync(new URL("./code/shared/c3-hierarchy.json", import.meta.url))).digest("hex"), HIERARCHY_SHA256);
});

t("the route list is non-trivial", () => assert.ok(all.length >= 130, `only ${all.length} routes found`));

t("every route is owned by exactly one node of the tree (no unowned route)", () => {
  const unowned = all.filter((r) => ownerOfRoute(h, r) === null);
  assert.deepEqual(unowned, []);
});

t("no mapping pattern is dead: each one matches a registered route", () => {
  for (const l of L.values()) for (const p of l.api) assert.ok(all.some((r) => routeMatches(p, r)), `${l.path}: pattern ${p} matches no route`);
});

t("no two nodes own the same pattern, and a scoped project page owns nothing of its own", () => {
  const seen = new Map<string, string>();
  for (const l of L.values()) {
    for (const p of l.api) { assert.ok(!seen.has(p), `${p}: ${l.path} and ${seen.get(p)}`); seen.set(p, l.path); }
    if (l.same_as) assert.equal(l.api.length, 0, l.path);
  }
});

t("every legacy route path is untouched by the rewrite (the old paths stay)", () => {
  for (const r of all) {
    const url = r.replace(/:[A-Za-z]+/g, "x").replace(/\*/g, "x");
    assert.equal(rewriteTreeUrl(h, url, L), url, r);
    assert.equal(rewriteTreeUrl(h, `${url}?a=1&b=2`, L), `${url}?a=1&b=2`, r);
  }
});

t("every route is also served under its tree path: tree -> legacy round-trips for every route", () => {
  for (const r of all) {
    const url = r.replace(/:[A-Za-z]+/g, "x").replace(/\*/g, "x");
    const tree = canonicalPath(h, url)!;
    assert.ok(tree, r);
    assert.equal(rewriteTreeUrl(h, tree, L), url, `${tree} -> ${url}`);
    assert.equal(rewriteTreeUrl(h, `${tree}?n=5`, L), `${url}?n=5`);
  }
});

t("the tree of the owner: Infra, Containers, Ops, and the other top sections, with example canonical paths", () => {
  assert.equal(canonicalPath(h, "/workflows/gha"), "/stores/workflows/stores_workflows/workflows/gha");
  assert.equal(canonicalPath(h, "/workflows/dagu"), "/stores/workflows/stores_workflows/workflows/dagu");
  assert.equal(canonicalPath(h, "/cloud/oci/costs"), "/infra/prov_services/providers/cloud/oci/costs");
  assert.equal(canonicalPath(h, "/ai/usage"), "/infra/prov_services/api_ai/ai/usage");
  assert.equal(canonicalPath(h, "/security/scan"), "/network/home/net/security/security/scan");
  assert.equal(canonicalPath(h, "/security/wireguard"), "/network/home/net/wgmesh/security/wireguard");
  assert.equal(canonicalPath(h, "/services"), "/containers/all/table/services");
  assert.equal(canonicalPath(h, "/alerts/rules"), "/ops/alerts/infra/alerts/rules");
  assert.equal(canonicalPath(h, "/health/status"), "/ops/ops_health/summary/health/status");
  assert.equal(canonicalPath(h, "/health/tier1"), "/ops/ops_health/summary/health/tier1");
  assert.equal(canonicalPath(h, "/health/db"), "/ops/ops_health/infra/health/db");
  assert.equal(canonicalPath(h, "/fleet/profile"), "/configs/general/fleet/profile");
  assert.equal(canonicalPath(h, "/cloud/summary"), "/home/cloud/summary");
  // #2149 a nested page (Stores > Factory > By host > Catalog / Installed / History) and a deep Projects leaf keep their routes under the full tree path
  assert.equal(canonicalPath(h, "/mail/stack"), "/projects/prj-unix/prj-unix-cloudy/docs/services/svc_mail/mail/tables/mail/stack");
  assert.equal(rewriteTreeUrl(h, "/projects/prj-unix/prj-unix-cloudy/docs/services/svc_mail/mail/tables/mail/stack", L), "/mail/stack");
});

t("#2468 a tree path of the Infra layout before the regrouping keeps serving", () => {
  assert.equal(rewriteTreeUrl(h, "/infra/bare/providers/cloud/oci/costs", L), "/cloud/oci/costs");
  assert.equal(rewriteTreeUrl(h, "/infra/apis/api_ai/ai/usage?n=1", L), "/ai/usage?n=1");
});

t("#2149 the factory pages own the per-host endpoints, the c3-store routes and the phone reports, and every tree path round-trips", () => {
  const own: [string, string][] = [
    ["/hosts/oci-apps/catalog", "stores/deployments/stores_deployments"], ["/hosts/oci-apps/installed", "stores/deployments/stores_deployments"],
    ["/hosts/oci-apps/registry", "stores/releases/stores_images"], ["/hosts/oci-apps/history", "stores/deployments/stores_deployments"],
    ["/fleet/resources", "stores/deployments/stores_deployments"], ["/stores", "stores/deployments/stores_deployments"], ["/stores/oci-apps/state", "stores/deployments/stores_deployments"],
    ["/stores/phone/samsung-a37/state", "stores/deployments/stores_deployments"], ["/stores/phone", "stores/deployments/stores_deployments"], ["/mcp/stores", "stores/deployments/stores_deployments"],
  ];
  for (const [route, owner] of own) {
    assert.equal(ownerOfRoute(h, route), owner, route);
    const tree = canonicalPath(h, route)!;
    assert.equal(rewriteTreeUrl(h, tree, L), route, tree);
    assert.equal(rewriteTreeUrl(h, route, L), route, "the legacy path is untouched");
  }
});

t("a tree path the page does not own is not rewritten (404, not another page's route)", () => {
  assert.equal(rewriteTreeUrl(h, "/ops/obs/logs/services", L), "/ops/obs/logs/services");
  assert.equal(rewriteTreeUrl(h, "/stores/pipeline", L), "/stores/pipeline");
  assert.equal(rewriteTreeUrl(h, "/nope/x/y/services", L), "/nope/x/y/services");
});

t("Containers: a project tab is the same data scoped by project; the Filters row is the kind query", () => {
  assert.equal(rewriteTreeUrl(h, "/containers/all/table/services", L), "/services");
  assert.equal(rewriteTreeUrl(h, "/containers/pj-unix-cloudy/table/services", L), "/services?project=pj-unix-cloudy");
  assert.equal(rewriteTreeUrl(h, "/containers/pj-capital-finterm/topology/cloud-data/topology?kind=api", L), "/cloud-data/topology?kind=api&project=pj-capital-finterm");
  assert.equal(rewriteTreeUrl(h, "/containers/pj-unix-cloudy/table/ai/usage", L), "/containers/pj-unix-cloudy/table/ai/usage", "another page's route is not served here");
  assert.equal(rewriteTreeUrl(h, "/containers/foo/logs", L), "/containers/foo/logs", "the legacy /containers/:name/logs is not a tree path");
});

t("Containers filters and projects: kind by name rule then category, project by override, folder or name prefix, else the default", () => {
  const c = h.containers;
  assert.deepEqual(c.filters.map((f) => f.id), ["mcp", "api", "apps", "db", "repo"]);
  assert.deepEqual(c.projects.map((p) => p.id), ["pj-unix-webapps", "pj-unix-superapp", "pj-unix-linux", "pj-unix-cloudy", "pj-unix-cloudme", "pj-cg-omniverse", "pj-cg-zirkusverse", "pj-capital-cb", "pj-capital-pm", "pj-capital-finterm", "pj-hardtech-biomed", "pj-hardtech-cad", "pj-hardtech-deepxtech", "pj-wiki-modernsc", "pj-wiki-arcanum", "pj-wiki-projects", "pj-projects-endeavours", "pj-projects-duckpeng", "pj-lecole42-algo", "pj-lecole42-graphic", "pj-lecole42-system", "pj-lecole42-mylibs", "pj-lecole42-curriculum", "pj-lecole42-agentic", "pj-lecole42-datascience", "pj-lecole42-machinelearning", "pj-lecole42-cyberwarfare", "pj-lecole42-dev"]);
  assert.equal(kindOf(c, "cloudy-c3-mcp"), "mcp");
  assert.equal(kindOf(c, "cloudy-c3-api"), "api");
  assert.equal(kindOf(c, "some-postgres"), "db");
  assert.equal(kindOf(c, "caddy", "Ops-API-MCP-x"), "mcp");
  assert.equal(kindOf(c, "caddy"), "apps");
  assert.equal(projectOf(c, "x", "infra-api_cloudy-c3-api"), "pj-unix-cloudy");
  assert.equal(projectOf(c, "capital-stack-x"), "pj-capital-finterm");
  assert.equal(projectOf(c, "x", "user-fin_x"), "pj-capital-finterm");
  assert.equal(projectOf(c, "unknown-thing", "zzz"), c.default_project);
  const list = [{ name: "cloudy-c3-mcp" }, { name: "cloudy-c3-api" }, { name: "capital-stack-finterm-api" }];
  const folder = (n: string) => (n.startsWith("cloudy") ? "infra-api_" + n : "user-fin_" + n);
  assert.deepEqual(filterServices(c, list, { kind: "mcp" }, folder).map((x) => x.name), ["cloudy-c3-mcp"]);
  assert.deepEqual(filterServices(c, list, { project: "pj-capital-finterm" }, folder).map((x) => x.name), ["capital-stack-finterm-api"]);
  assert.deepEqual(filterServices(c, list, { project: "pj-unix-cloudy", kind: "api" }, folder).map((x) => x.name), ["cloudy-c3-api"]);
  assert.equal(filterServices(c, list, { project: "all", kind: "all" }, folder).length, 3);
});

t("the sections are the Cloud-C3 app's, in the app's order", () => {
  assert.deepEqual(h.sections.map((s) => s.id), ["infra", "network", "projects", "containers", "topology", "home", "agi", "stores", "ops", "configs"]  /* #2171 Containers is merged into Projects in the app but the API tree keeps /containers; Topology is the new map tab */);
  assert.deepEqual(h.sections[0].children!.map((g) => g.id), ["prov_services", "prov_domains", "prov_self", "hosts_users", "hosts_kernel", "hosts_container", "st_shared", "st_host"]);
  assert.deepEqual(h.sections.find((s) => s.id === "ops")!.children!.map((g) => g.id), ["alerts", "ops_health", "self_healing", "analytics", "obs"]);
  assert.deepEqual(h.sections.find((s) => s.id === "stores")!.children!.map((g) => g.id), ["roadmaps", "tickets", "agents", "workflows", "releases", "deployments"]);
});

t("#2137 Orch became Stores: the old tree path and the old page ids keep serving, the new ship route is owned by Stores > Progress > Builds", () => {
  assert.deepEqual(renamedSegs(["orch", "pipeline", "orch_home", "workflows", "gha"]), ["stores", "workflows", "stores_workflows", "workflows", "gha"]);
  assert.deepEqual(renamedSegs(["ops", "x"]), ["ops", "x"]);
  assert.equal(rewriteTreeUrl(h, "/orch/pipeline/orch_home/workflows/gha?x=1", L), "/workflows/gha?x=1");
  assert.equal(ownerOfRoute(h, "/ship/progress"), "stores/workflows/stores_builds");
  assert.equal(h.sections.find((s) => s.id === "stores")!.children![0].id, "roadmaps");
});

t("#2168 Stores pins: Workflows | Releases | Deployments with their pages, and every old Stores tree path still serves the page that took its place", () => {
  const st = h.sections.find((s) => s.id === "stores")!;
  assert.deepEqual(st.children!.map((g) => [g.id, g.children!.map((c) => c.id)]), [
    ["roadmaps", ["stores_roadmap_items", "stores_roadmap_project", "stores_roadmap_repo", "stores_roadmap_category", "stores_roadmap_family", "stores_roadmap_scope", "stores_roadmap_priority", "stores_roadmap_timeline"]],
    ["tickets", ["stores_tickets_summary", "stores_tickets_hold", "stores_tickets_backlog", "stores_tickets_history"]],
    ["agents", ["stores_agents_active", "stores_agents_idle", "stores_agents_history"]],
    ["workflows", ["stores_commits", "stores_workflows", "stores_queues", "stores_builds"]],
    ["releases", ["stores_releases", "stores_images", "stores_bin"]],
    ["deployments", ["stores_deploy_actions", "stores_deployments", "stores_js", "stores_wasm", "stores_bin_apk", "stores_bin_deb"]],
  ]);
  // every old way of writing a Stores page path resolves, through the rename, to the route the page owns today
  const old: [string, string][] = [
    ["/orch/pipeline/orch_home/workflows/gha", "/workflows/gha"], ["/stores/pipeline/stores_dagu/workflows/dagu", "/workflows/dagu"],
    ["/stores/progress/stores_builds/ship/progress", "/ship/progress"], ["/stores/registries/stores_ghcr/hosts/oci-apps/registry", "/hosts/oci-apps/registry"],
    ["/stores/stores_deployments/drift/hosts/oci-apps/catalog", "/hosts/oci-apps/catalog"], ["/stores/stores_releases/binaries/updates", "/updates"],
    ["/stores/stores_workflow/stores_home/workflows/gha", "/workflows/gha"], ["/stores/cicd/stores_installs/stores/oci-apps/state", "/stores/oci-apps/state"],
    // #2481 Deployed (stores_drift) is a subpage of Containers (stores_deployments)
    ["/stores/deployments/stores_drift/hosts/oci-apps/catalog", "/hosts/oci-apps/catalog"],
  ];
  for (const [tree, legacy] of old) assert.equal(rewriteTreeUrl(h, tree, L), legacy, tree);
});

console.log(`${n} passed`);
