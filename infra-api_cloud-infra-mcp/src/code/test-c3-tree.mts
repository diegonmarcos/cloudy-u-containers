// Hierarchy parity guard for cloudy-c3-mcp (#1495): every registered tool is owned by exactly one node of the ONE declared hierarchy
// (shared/c3-hierarchy.json, generated from the Cloud-C3 app's build.json in cloudy-u-android and shared byte-equal with cloudy-c3-api),
// no mapping pattern is dead, tree method ids are unique, the peers-control group is complete. No network, no SDK.
// Run: node --experimental-strip-types test-c3-tree.mts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { arrange, dispatcherOf, leaves, legacyOrchMethod, legacyInfraMethod, legacyInfraNode, LEGACY_ORCH_DISPATCHER, loadHierarchy, ownerOfTool, toolMatches, treeMethod } from "./mcp/tree.ts";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };

/** The pin: change it together with ac_cloud-c3/data/c3_hierarchy.json (the app's generator), in the same release. */
const HIERARCHY_SHA256 = "18f62dfa473aad64bb3198c48763b85c75932b7b1a3cf90106b3b4cb08f9088f";

/** The tool names of every register*Tools in mcp/tools (meta.ts is the retired stdio server's, not in the registry). */
function toolNames(): string[] {
  const dir = new URL("./mcp/tools/", import.meta.url);
  const out: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && x !== "meta.ts")) {
    const src = readFileSync(new URL(f, dir), "utf8");
    for (const m of src.matchAll(/\btool\(\s*["'`]([A-Za-z0-9_.\-]+)["'`]/g)) out.push(m[1]);
  }
  return out;
}

const h = loadHierarchy();
const names = toolNames();
const L = leaves(h);

t("the hierarchy file is the pinned one (same bytes as cloudy-c3-api, generated in cloudy-u-android)", () => {
  assert.equal(createHash("sha256").update(readFileSync(new URL("./shared/c3-hierarchy.json", import.meta.url))).digest("hex"), HIERARCHY_SHA256);
});

t("the sections are the Cloud-C3 app's, in the app's order", () => {
  assert.deepEqual(h.sections.map((s) => s.id), ["infra", "network", "projects", "containers", "topology", "home", "agi", "stores", "ops", "configs"]); // #2171 Containers is merged into Projects in the app but the API tree keeps /containers; Topology is the new map tab
  assert.deepEqual(h.sections[0].children!.map((g) => g.id), ["prov_services", "prov_domains", "prov_self", "hosts_users", "hosts_kernel", "hosts_container", "st_shared", "st_host"]);
  assert.deepEqual(h.sections.find((s) => s.id === "ops")!.children!.map((g) => g.id), ["alerts", "ops_health", "self_healing", "analytics", "obs"]);
  assert.deepEqual(h.containers.filters.map((f: any) => f.id), ["mcp", "api", "apps", "db", "repo"]);
});

t("the registry is non-trivial and its names are unique", () => {
  assert.ok(names.length >= 180, `only ${names.length} tools found`);
  assert.equal(new Set(names).size, names.length, "duplicate tool names");
});

t("every tool is owned by exactly one node (no unowned tool)", () => {
  const { unowned } = arrange(h, names);
  assert.deepEqual(unowned, []);
});

t("no mapping pattern is dead: each one matches a registered tool", () => {
  for (const l of L.values()) for (const p of l.mcp) assert.ok(names.some((x) => toolMatches(p, x)), `${l.path}: pattern ${p} matches no tool`);
});

t("an exact pattern beats a prefix, a longer prefix beats a shorter", () => {
  assert.equal(ownerOfTool(h, "obs.finops.cloud_summary"), "home");
  assert.equal(ownerOfTool(h, "obs.finops.oci_costs"), "infra/prov_services/providers");
  assert.equal(ownerOfTool(h, "obs.health.mail_up"), "projects/prj-unix/prj-unix-cloudy/docs/services/svc_mail/mail/tables");
  assert.equal(ownerOfTool(h, "obs.health.drift"), "containers/all/table");
  assert.equal(ownerOfTool(h, "obs.health.cloud"), "ops/ops_health/summary");
  assert.equal(ownerOfTool(h, "obs.health.tier2"), "ops/ops_health/infra");
  assert.equal(ownerOfTool(h, "devops.workflows.dagu_trigger"), "stores/workflows/stores_workflows");
  assert.equal(ownerOfTool(h, "devops.workflows.gha_trigger"), "stores/workflows/stores_workflows");
  assert.equal(ownerOfTool(h, "devops.build.secrets_status"), "network/home/net/security");
  assert.equal(ownerOfTool(h, "devops.build.ship"), "stores/releases/stores_releases");
  assert.equal(ownerOfTool(h, "devops.docker.volume_ls"), "infra/st_shared/storage");
  assert.equal(ownerOfTool(h, "devops.docker.ps"), "containers/all/table");
  assert.equal(ownerOfTool(h, "obs.debug.docker_logs_search"), "ops/obs/logs");
  assert.equal(ownerOfTool(h, "obs.debug.phone_logs"), "infra/hosts_users/gadgets");
  assert.equal(ownerOfTool(h, "no.such.tool"), null);
});

t("tree method ids are unique per section and round-trip the legacy name", () => {
  const { tools } = arrange(h, names);
  const seen = new Set<string>();
  for (const x of tools) {
    const k = `${x.section}:${x.method}`;
    assert.ok(!seen.has(k), `collision ${k}`);
    seen.add(k);
    assert.equal(x.method.endsWith(x.name.replaceAll(".", "_")), true);
  }
  assert.equal(treeMethod("stores/workflows/stores_workflows", "devops.workflows.gha_trigger"), "workflows.stores_workflows.devops_workflows_gha_trigger");
  assert.equal(treeMethod("home", "obs.finops.cloud_summary"), "obs_finops_cloud_summary");
  assert.equal(dispatcherOf("ops"), "c3_ops");
  assert.equal(dispatcherOf("stores"), "c3_stores");
  assert.equal(LEGACY_ORCH_DISPATCHER, "c3_orch");
  assert.equal(legacyOrchMethod("pipeline.orch_home.devops_workflows_gha_trigger"), "workflows.stores_workflows.devops_workflows_gha_trigger");
  assert.equal(legacyOrchMethod("registries.stores_ghcr.x"), "releases.stores_images.x");
  // #2168 every old Stores group/page id of a method keeps serving the page that took its place; a method already in the new tree is untouched
  assert.equal(legacyOrchMethod("progress.stores_builds.x"), "workflows.stores_builds.x");
  assert.equal(legacyOrchMethod("cicd.stores_installs.x"), "deployments.stores_deployments.x");
  assert.equal(legacyOrchMethod("stores_workflow.stores_workflow_queue.x"), "workflows.stores_queues.x");
  assert.equal(legacyOrchMethod("workflows.stores_commits.x"), "workflows.stores_commits.x");
  // #2469 the old Infra ids keep serving
  assert.equal(legacyInfraMethod("bare.machines.x"), "hosts_kernel.machines.x");
  assert.equal(legacyInfraMethod("personal.gadgets.x"), "hosts_users.gadgets.x");
  assert.equal(legacyInfraNode("infra/bare/machines"), "infra/hosts_kernel/machines");
  assert.equal(legacyInfraNode("infra/personal/gadgets"), "infra/hosts_users/gadgets");
  assert.equal(legacyInfraNode("infra/hosts_users/gadgets"), "infra/hosts_users/gadgets");
});

t("peers-control: the merged cloudy-android-mcp tools are all in the registry and in Infra > Personal > Control", () => {
  const peers = names.filter((x) => x.startsWith("peers.")).map((x) => x.slice(6)).sort();
  assert.deepEqual(peers, ["adb_autoconnect", "adb_pair", "adb_status", "app_action", "app_screenshot", "app_ui_tree", "apps", "call", "crashes", "docs", "force_stop", "grant", "input", "logcat", "logcat_full", "mesh_call", "mesh_health", "mesh_tools", "opendive_run_goal", "screencap", "shell", "versions", "wake",
    "webbrain_run_goal", "webview_click", "webview_fill", "webview_navigate", "webview_read", "webview_screenshot", "webview_scroll", "webview_status", "webview_stop", "webview_tabs"]);
  for (const p of peers) assert.equal(ownerOfTool(h, `peers.${p}`), "infra/hosts_users/gadgets");
  for (const p of ["phone_public", "phone_mesh", "phone_logs"]) assert.equal(ownerOfTool(h, `obs.debug.${p}`), "infra/hosts_users/gadgets");
});

t("every node a tool lives on is a real leaf of the tree, scoped containers pages inherit", () => {
  for (const l of L.values()) if (l.same_as) assert.ok(L.has(l.same_as), `${l.path} -> ${l.same_as}`);
  const { tools } = arrange(h, names);
  for (const x of tools) assert.ok(L.has(x.path) && !L.get(x.path)!.same_as, x.path);
});

console.log(`${n} passed`);
