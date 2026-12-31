// #2119 the per-app / per-site alert channels, on fixtures and on the real declarations (no network, no server):
//   C  catalogue generator: every declared app, Pages site, website and web service has exactly one channel; the
//      committed api/alert-channels.json is what the generator emits now (drift = red); the guard names a missing one
//   T  topics: unguessable (HMAC of the channel id with the server key), pattern-valid, none without the key, never in a repo
//   S  probe state machine: a post happens ONLY on a change of state (down / recovered), never while it holds
//   R  redaction: no secret and no personal data leaves in a post (crash traces keep their frames)
//   G  post gate: de-duplication and rate limit per channel, the held-back count rides on the next post
//   P  consolidated report; W  wiring read from source
// Each block runs again against planted mutants of the libs, and every mutant must turn it red.
// Usage: node test-alert-channels.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { render, readInputs } from "./code/gen-alert-channels.ts";

const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const CAT_LIB = "./code/shared/libs/alert-catalogue.ts";
const CH_LIB = "./code/shared/libs/alert-channels.ts";
type CatM = typeof import("./code/shared/libs/alert-catalogue.ts");
type ChM = typeof import("./code/shared/libs/alert-channels.ts");
let n = 0;

function runner(quiet: boolean) {
  let fails = 0;
  const c = (name: string, fn: () => void) => {
    try { fn(); if (!quiet) { n++; console.log(`ok - ${name}`); } } catch (e) { fails++; if (!quiet) { console.error(`FAIL - ${name}`); throw e; } }
  };
  return { c, fails: () => fails };
}

// ── C: catalogue ───────────────────────────────────────────────────────────────────────────────────────────────────
const svc = (dir: string, build: Record<string, any>) => ({ dir, build });
const FIX = {
  apks: [
    { label: "cloud-c3", package: "com.diegonmarcos.cloudc3", dir: "ac_cloud-c3", release_url: "https://github.com/o/r/releases/download/latest/Cloud-C3.apk", backends: [{ id: "c3-infra-api", url: "http://c3.mesh.diegonmarcos.com:8081/health" }, { id: "gone", url: null, why: "not in ac_cloud-account fleet_endpoints" }] },
    { label: "cloud-camera", package: "cld.camera", dir: "ac_cloud-camera", release_url: null, backends: [] },
  ],
  services: [
    svc("user-prod_grist", { name: "grist", proxy: { primary: { domain: "sheets.diegonmarcos.com", wg_only: true } }, dns: "grist.mesh.diegonmarcos.com", ports: { app: 3011 }, health: { path: "/" }, containers: { app: { container_name: "grist", port: 3011 } } }),
    svc("infra-ops_c3-execd", { name: "c3-execd", containers: { app: { container_name: "c3-execd", port: 4187, protocol: "http", healthcheck: "/health" } } }),
    svc("infra-db_redis", { name: "redis", containers: { app: { dns: "redis.mesh.diegonmarcos.com", port: 6379, protocol: "tcp" } } }),
    svc("user-comm_tools-maddy", { name: "maddy", proxy: { primary: { domain: "mail.diegonmarcos.com" } }, ports: { app: 993 }, dns: "maddy.mesh.diegonmarcos.com" }),
    svc("user-prod_revealmd", { name: "revealmd", enabled: false, proxy: { primary: { domain: "slides.diegonmarcos.com" } } }),
    svc("user-web_front-end", { name: "front-end", proxy: { type: "special", github_pages_proxies: [{ domain: "diegonmarcos.com, www.diegonmarcos.com", github_path: "landpage" }, { domain: "maps.diegonmarcos.com", github_path: "mymaps" }] } }),
  ],
  ntfy: { proxy: { primary: { domain: "rss.diegonmarcos.com" } }, containers: { app: { dns: "ntfy.mesh.diegonmarcos.com", port: 8090 } },
    topics: [{ name: "all" }, { name: "health_resources", category: "health", title: "Resources", desc: "VM disk/memory/CPU usage" }, { name: "health_targets", category: "health", title: "Health (targets)" }],
    alert_channels: { topic_prefix: { app: "al-app", website: "al-web", pages: "al-web", "web-service": "al-svc" }, topic_pattern: "^al-(app|web|svc)-[a-z0-9-]{1,30}-[0-9a-f]{20}$", health_report_topic: "health_targets",
      infra_extra: [{ name: "infra_mail-health", category: "health", title: "Mail health" }], probe: { down_after: 2 }, post: {} } },
};

function catalogueSuite(m: CatM, quiet = false): number {
  const { c, fails } = runner(quiet);
  const cat = m.buildCatalogue(FIX as any);
  const ids = cat.channels.map((x) => x.id);
  c("C1 one channel per declared app, with its backends, newest release and crash-rate probes", () => {
    assert.deepEqual(ids.filter((i) => i.startsWith("app:")), ["app:cloud-c3", "app:cloud-camera"]);
    const a = cat.channels.find((x) => x.id === "app:cloud-c3")!;
    assert.equal(a.section, "apps");
    assert.deepEqual(a.probes.map((p) => p.kind), ["http", "release", "crash_rate"]);
    assert.equal(a.probes[0].url, "http://c3.mesh.diegonmarcos.com:8081/health");
    assert.match(a.desc, /gone \(unresolved: not in ac_cloud-account fleet_endpoints\)/, "an unresolved backend is kept and says why");
    assert.deepEqual(cat.channels.find((x) => x.id === "app:cloud-camera")!.probes.map((p) => p.kind), ["crash_rate"]);
  });
  c("C9 a retired app keeps its channel and is never probed; a live app keeps its release probe", () => {
    const dead = { label: "cloud-dead", package: "d", dir: "ac_cloud-dead", release_url: "https://github.com/o/r/releases/download/latest/Dead.apk", backends: [{ id: "c3-infra-api", url: "http://c3.mesh.diegonmarcos.com:8081/health" }], retired: true };
    const k = m.buildCatalogue({ ...(FIX as any), apks: [...FIX.apks, dead] });
    assert.deepEqual(k.channels.find((x) => x.id === "app:cloud-dead")!.probes, []);
    const live = k.channels.find((x) => x.id === "app:cloud-c3")!;
    assert.equal(live.probes.filter((p) => p.kind === "release").length, 1);
    const missing = chM.releaseVerdict(new Map(), "Cloud-C3.apk", 0);
    assert.equal(missing.ok, false);
    assert.equal(chM.nextProbe(undefined, missing.ok, "no apk", 0, { down_after: 1 }).post, "down", "a live app with a missing APK still alerts");
  });
  c("C8 every c3 layout channel and every declared peer is in the catalogue, in its page-hierarchy group, with its legacy topics as aliases and its former ids (#2201 #2215)", () => {
    const layout = { channels: {
      "c3-infra-host-<peer>": { description: "One channel per declared mesh peer.", legacy_names: ["c3_infra_<peer>", "host-<peer>"], legacy_topics: [] },
      "c3-obsv-engines-backups": { legacy_names: ["c3_infra_backups"], legacy_topics: ["ops_backups"] }, "c3-network-mesh": { legacy_names: ["c3_network_mesh"], legacy_topics: ["health_mesh"] },
      "c3-stores-2-build-gha": { legacy_names: ["c3_stores_gha"], legacy_topics: ["ci_gha"] },
      "c3-obsv-alerts-critical": { legacy_names: ["c3_obsv_health"], legacy_topics: ["health_targets"] }, "c3-obsv-sec-tls": { legacy_names: ["c3_obsv_sec_tls"], legacy_topics: ["sec_tls"] }, "c3-obsv-engines-digest": { legacy_topics: [] },
      "c3-svc-app-<name>": { legacy_names: ["app-<name>"], legacy_topics: ["cloud-sa-notifications"] }, "c3-svc-web-<name>": { legacy_names: ["web-<name>"], legacy_topics: [] }, "all": { legacy_topics: ["all"] } } };
    const peers = [{ id: "oci-mail", class: "vm", status: "active" }, { id: "termux", class: "device", status: "active" }, { id: "old", class: "device", status: "retired" }];
    const k = m.buildCatalogue({ ...(FIX as any), layout, peers });
    const c3 = k.channels.filter((x) => x.section === "c3");
    assert.deepEqual(c3.map((x) => x.name).sort(), ["c3-infra-host-oci-mail", "c3-infra-host-termux", "c3-network-mesh", "c3-obsv-alerts-critical", "c3-obsv-engines-backups", "c3-obsv-engines-digest", "c3-obsv-sec-tls", "c3-stores-2-build-gha"], "every c3 channel and every non-retired peer, nothing else (the c3-svc-* templates are the app and web rows)");
    const g = (n: string) => c3.find((x) => x.name === n)!;
    assert.equal(g("c3-infra-host-oci-mail").group, "Infra"); assert.equal(g("c3-network-mesh").group, "Network"); assert.equal(g("c3-stores-2-build-gha").group, "Stores");
    assert.equal(g("c3-obsv-alerts-critical").group, "Obsv-Health"); assert.equal(g("c3-obsv-sec-tls").group, "Obsv-Sec"); assert.equal(g("c3-obsv-engines-digest").group, "Obsv-Engines"); assert.equal(g("c3-obsv-engines-backups").group, "Obsv-Engines");
    assert.deepEqual(g("c3-stores-2-build-gha").aliases, ["ci_gha"]); assert.equal(g("c3-infra-host-termux").aliases, undefined);
    assert.deepEqual(g("c3-obsv-alerts-critical").legacy_ids, ["c3:c3_obsv_health"], "#2215 the former catalogue id follows the rename");
    assert.deepEqual(g("c3-infra-host-oci-mail").legacy_ids, ["c3:c3_infra_oci-mail"], "a host channel's former id, per peer (host-<peer> was never a catalogue id)");
    assert.deepEqual(g("c3-obsv-engines-digest").legacy_ids, [], "#2243 legacy_ids is on every row, empty when never renamed");
    assert.ok(c3.every((x) => x.id === `c3:${x.name}` && x.topic_key === `c3:${x.name}` && x.kind === "c3-channel" && x.probes.length === 0), "id, topic_key, kind, no probe");
    assert.ok(c3.every((x) => x.topic === x.name), "#2398 the ntfy topic of a c3 channel is its declared name");
    assert.equal(k.counts.c3, 8);
    assert.equal(m.buildCatalogue(FIX as any).counts.c3, 0, "without the layout there is no c3 channel");
  });
  c("C9 #2215 every row carries its Cloud Chat channel and its folder path in the declared chat_tree; the tree is served with the rows", () => {
    const tree = { separator: " / ", unfiled: { id: "unfiled", label: "UNFILED" }, nodes: [
      { id: "c3", label: "C3", children: [
        { id: "svc", label: "C3-SERVICES", children: [
          { id: "apps", label: "SVC-APPS", members: [{ prefix: "c3-svc-app-", source: "catalogue:apps" }] },
          { id: "web", label: "SVC-WEBSITES", members: [{ prefix: "c3-svc-web-", source: "catalogue:websites" }] }] },
        { id: "net", label: "C3-NETWORK", members: [{ prefix: "c3-network-" }] },
        { id: "obsv", label: "C3-OBSV", children: [{ id: "chk", label: "CHECKS", members: [{ prefix: "c3-obsv-check-" }] }, { id: "al", label: "ALERTS", members: [{ prefix: "c3-obsv-alerts-" }] }] }] }] };
    const layout = { channels: { "c3-network-mesh": { legacy_topics: ["health_mesh"] }, "c3-obsv-alerts-critical": { legacy_topics: [] }, "c3-svc-app-<name>": { legacy_topics: ["cloud-sa-notifications"] } } };
    const k = m.buildCatalogue({ ...(FIX as any), layout, peers: [], tree });
    assert.deepEqual(k.tree, tree, "the tree is served with the catalogue");
    const app = k.channels.find((x) => x.id === "app:cloud-c3")!;
    assert.equal(app.channel, "c3-svc-app-cloud-c3"); assert.deepEqual(app.path, ["C3", "C3-SERVICES", "SVC-APPS"]);
    const site = k.channels.find((x) => x.id === "site:grist")!;
    assert.equal(site.channel, "c3-svc-web-sheets-diegonmarcos-com", "#2243 a website is named by its address (no sheets.mesh alias: the public domain)"); assert.deepEqual(site.path, ["C3", "C3-SERVICES", "SVC-WEBSITES"]);
    assert.deepEqual(k.channels.find((x) => x.name === "c3-network-mesh")!.path, ["C3", "C3-NETWORK"]);
    assert.deepEqual(k.channels.find((x) => x.name === "c3-obsv-alerts-critical")!.path, ["C3", "C3-OBSV", "ALERTS"], "the longest prefix wins");
    assert.ok(k.channels.every((x) => Array.isArray(x.path) && x.path.length > 0 && typeof x.channel === "string"), "every row has a path, none is dropped");
    assert.deepEqual(m.treePath("zz_unknown", tree as any), ["UNFILED"], "a channel no rule places is UNFILED, never hidden");
    assert.equal(m.treePlace("c3-obsv-misc", tree as any), null);
    const seven = { nodes: [{ id: "1", label: "L1", children: [{ id: "2", label: "L2", children: [{ id: "3", label: "L3", children: [{ id: "4", label: "L4", children: [{ id: "5", label: "L5", children: [{ id: "6", label: "L6", children: [{ id: "7", label: "L7", members: [{ prefix: "d-" }] }] }] }] }] }] }] }] };
    assert.deepEqual(m.treePath("d-x", seven as any), ["L1", "L2", "L3", "L4", "L5", "L6", "L7"], "seven levels: no depth constant");
    assert.equal(m.channelSlug("C3-Svc-App-My_App.x"), "c3-svc-app-my-app-x", "the provisioner's sanitize, no underscore");
    assert.equal(m.buildCatalogue(FIX as any).tree, undefined); assert.equal(m.buildCatalogue(FIX as any).channels[0].path, undefined, "no tree declared: no path");
  });
  c("C10 #2243 every row has a project and a group (chat_tree.assignment), a website is named by its address (mesh alias first), legacy_ids on every row", () => {
    const tree = { separator: " / ", unfiled: { id: "unfiled", label: "UNFILED" }, outside: ["all"],
      assignment: { project_of: "top_level_node", group_of: "filing_node", outside_project: "general", outside_group: "GENERAL" }, nodes: [
      { id: "c3", label: "C3", project: "c3", children: [
        { id: "svc", label: "C3-SERVICES", children: [
          { id: "apps", label: "SVC-APPS", members: [{ prefix: "c3-svc-app-", source: "catalogue:apps" }] },
          { id: "web", label: "SVC-WEBSITES", members: [{ prefix: "c3-svc-web-", source: "catalogue:websites" }] }] },
        { id: "net", label: "C3-NETWORK", members: [{ prefix: "c3-network-" }] },
        { id: "inf", label: "C3-INFRA", children: [{ id: "vps", label: "VPS", members: [{ prefix: "c3-infra-vps-" }] }] },
        { id: "obsv", label: "C3-OBSV", children: [{ id: "al", label: "ALERTS", members: [{ prefix: "c3-obsv-alerts-" }] }] }] }] };
    const layout = { channels: { "c3-network-mesh": { legacy_topics: ["health_mesh"] }, "c3-obsv-alerts-critical": { legacy_topics: [], legacy_names: ["c3_obsv_health"] }, "c3-infra-vps-oci": { legacy_topics: [], legacy_names: [], created: "2243" } } };
    const k = m.buildCatalogue({ ...(FIX as any), layout, peers: [], tree });
    assert.ok(k.channels.length > 5 && k.channels.every((x) => Array.isArray(x.legacy_ids)), "legacy_ids on every row");
    const filed = k.channels.filter((x) => x.path![0] !== "UNFILED");
    assert.ok(filed.length >= 5 && filed.every((x) => x.chat_project === "c3" && typeof x.chat_group === "string" && x.chat_group === x.path![x.path!.length - 1]), "every filed row: project c3, group = the filing node");
    assert.ok(k.channels.filter((x) => x.path![0] === "UNFILED").every((x) => x.chat_project === undefined && x.chat_group === undefined), "an UNFILED row has neither (the layout test fails on it)");
    assert.equal(k.channels.find((x) => x.name === "c3-infra-vps-oci")!.chat_group, "VPS", "a created channel is filed at creation");
    assert.deepEqual(m.treeAssignment("all", tree as any), { project: "general", group: "GENERAL" }, "an outside channel takes the declared pair");
    assert.equal(m.treeAssignment("zz-unknown", tree as any), null, "an unfiled channel has no group or project (the guards fail on it)");
    assert.equal(m.treeAssignment("c3-network-x", { ...tree, nodes: [{ ...tree.nodes[0], project: undefined }] } as any), null, "a top-level node without its project assigns nothing");
    assert.equal(m.siteAddress({ dns: "mattermost.mesh.diegonmarcos.com", dns_aliases: ["chat-mattermost.mesh.diegonmarcos.com", "chat.mesh.diegonmarcos.com"] }, ["chat.diegonmarcos.com"]), "chat.mesh.diegonmarcos.com", "mesh alias of the public first label first");
    assert.equal(m.siteAddress({ dns: "maddy.mesh.diegonmarcos.com" }, ["mail.diegonmarcos.com"]), "mail.diegonmarcos.com", "else the public domain");
    assert.equal(m.rowChannel({ id: "site:chat-mattermost", kind: "website", address: "chat.mesh.diegonmarcos.com" } as any, tree as any, {}), "c3-svc-web-chat-mesh-diegonmarcos-com");
    assert.equal(m.rowChannel({ id: "svc:x-api", kind: "web-service" } as any, tree as any, {}), "c3-svc-web-x-api", "a web service without a domain keeps its name");
  });
  c("C2 one channel per website (public domain: HTTP + TLS + mesh health) and per Pages site", () => {
    const g = cat.channels.find((x) => x.id === "site:grist")!;
    assert.equal(g.section, "websites"); assert.equal(g.kind, "website");
    assert.deepEqual(g.probes, [{ kind: "http", url: "https://sheets.diegonmarcos.com/", via: "wg_only" }, { kind: "tls", host: "sheets.diegonmarcos.com" }, { kind: "http", url: "http://grist.mesh.diegonmarcos.com:3011/", via: "mesh-health" }]);
    assert.deepEqual(g.containers, ["grist"]);
    const lp = cat.channels.find((x) => x.id === "pages:landpage")!;
    assert.equal(lp.kind, "pages"); assert.equal(lp.label, "diegonmarcos.com, www.diegonmarcos.com");
    assert.ok(ids.includes("pages:mymaps"));
  });
  c("C3 one channel per web service (HTTP port, no own domain); a non-HTTP port or protocol is not probed over HTTP", () => {
    const e = cat.channels.find((x) => x.id === "svc:c3-execd")!;
    assert.equal(e.kind, "web-service");
    assert.deepEqual(e.probes, [{ kind: "http", url: "http://c3-execd.mesh.diegonmarcos.com:4187/health", via: "derived-mesh-name" }]);
    assert.ok(!ids.includes("svc:redis"));
    const lo = m.buildCatalogue({ ...FIX, services: [{ dir: "lo", build: { name: "lo", bind_host: "127.0.0.1", deploy: { host: "oci-apps" }, containers: { app: { container_name: "lo", port: 4187, healthcheck: "/health" } } } }] } as any);
    assert.deepEqual(lo.channels.find((x) => x.id === "svc:lo")!.probes, [{ kind: "http", url: "http://127.0.0.1:4187/health", via: "loopback", vm: "oci-apps" }], "a loopback-only service keeps its channel with a host-local probe on its VM");
    // #2178: a loopback-bound service that ALSO declares a mesh name (hermes-agent, openclaw) is still probed on loopback: the port is not on the mesh address, so the name can never answer it
    const lod = m.buildCatalogue({ ...FIX, services: [{ dir: "lod", build: { name: "lod", bind_host: "127.0.0.1", dns: "lod.mesh.diegonmarcos.com", deploy: { host: "oci-apps" }, containers: { app: { container_name: "lod", port: 8642, dns: "lod.mesh.diegonmarcos.com" } } } }] } as any);
    assert.deepEqual(lod.channels.find((x) => x.id === "svc:lod")!.probes, [{ kind: "http", url: "http://127.0.0.1:8642/", via: "loopback", vm: "oci-apps" }], "#2178 loopback bind_host wins over a declared mesh name");
    assert.deepEqual(cat.skipped.find((s) => s.id === "svc:redis")?.why, "no public domain and no HTTP port (not a website or web service)");
    const md = cat.channels.find((x) => x.id === "site:maddy")!;
    assert.ok(!md.probes.some((p) => p.url?.includes(":993")), "IMAPS 993 is never an HTTP probe");
  });
  c("C4 a disabled service has no channel and is listed as skipped with its reason (nothing silently dropped)", () => {
    assert.ok(!ids.includes("site:revealmd"));
    assert.equal(cat.skipped.find((s) => s.id === "svc:revealmd")?.why, "service disabled (enabled: false)");
  });
  c("C5 infra channels are the registry topics minus `all`, plus the declared extras, and keep their topic", () => {
    assert.deepEqual(cat.channels.filter((x) => x.section === "infra").map((x) => [x.id, x.topic]), [["infra:health_resources", "health_resources"], ["infra:health_targets", "health_targets"], ["infra:infra_mail-health", "infra_mail-health"]]);
  });
  c("C6 keyed channels carry topic_key and NO topic (no topic in any repo); counts add up", () => {
    for (const x of cat.channels) if (x.section !== "infra") { assert.equal(x.topic, undefined); assert.equal(x.topic_key, x.id); }
    assert.equal(cat.counts.total, cat.channels.length);
    assert.equal(cat.counts.apps + cat.counts.websites + cat.counts.infra, cat.counts.total);
    assert.equal(cat.rss_base, "https://rss.diegonmarcos.com/feed");
    assert.equal(cat.ntfy_base, "http://ntfy.mesh.diegonmarcos.com:8090");
  });
  c("C8 an app's group is its APK kind, never a folder path (a pure shared-lib path in the Android copy would be a build input of Cloud C3)", () => {
    assert.equal(cat.channels.find((x) => x.id === "app:cloud-c3")!.group, "Apps");
    assert.equal(m.appGroup("ab_cloud-libs-shared/lib-apks/x"), "Lib APKs"); assert.equal(m.appGroup("aa_cloud-superapp"), "SuperApp");
    const lib = m.buildCatalogue({ ...FIX, apks: [{ label: "cloud-lib-x", package: "p", dir: "ab_cloud-libs-shared/libs/x", release_url: null, backends: [] }] } as any);
    assert.ok(!/"(?:\.\.\/)*ab_cloud-libs-shared\/[^"\s]*"/.test(JSON.stringify(lib)), "a value is a pure shared-lib path");
  });
  c("C9 a mesh name with no owned DNS row is probed at its VM (falls to the hub wildcard otherwise); an owned row is dialled by name; ship_hold is never probed", () => {
    const sv = (dir: string, b: any) => ({ dir, build: b });
    const inp = { ...FIX, owned: ["grist.mesh.diegonmarcos.com"], services: [
      sv("a", { name: "grist", dns: "grist.mesh.diegonmarcos.com", ports: { app: 3011 }, deploy: { host: "oci-apps" }, containers: { app: { container_name: "grist", port: 3011 } } }),
      sv("b", { name: "foo-go", deploy: { host: "oci-apps" }, containers: { app: { container_name: "foo-go", port: 4190 + 1, healthcheck: "/health" } } }),
      sv("c", { name: "held-api", deploy: { host: "oci-apps" }, build: { ship_hold: "disk gate" }, containers: { app: { container_name: "held-api", port: 8093 } } }),
    ] };
    const k = m.buildCatalogue(inp as any);
    const pr = (id: string) => k.channels.find((x) => x.id === id)!.probes[0];
    assert.deepEqual(pr("svc:grist"), { kind: "http", url: "http://grist.mesh.diegonmarcos.com:3011/", via: "mesh-health" });
    assert.deepEqual(pr("svc:foo-go"), { kind: "http", url: "http://foo-go.mesh.diegonmarcos.com:4191/health", via: "derived-mesh-name", owned: false, vm: "oci-apps" });
    assert.deepEqual(pr("svc:held-api"), { kind: "http", url: "http://held-api.mesh.diegonmarcos.com:8093/", via: "derived-mesh-name", held: true, owned: false, vm: "oci-apps" });
  });
  c("C7 the guard: nothing missing on a fresh catalogue; a dropped app, site or web service is named", () => {
    assert.deepEqual(m.missingChannels(cat, FIX as any), []);
    const holed = { ...cat, channels: cat.channels.filter((x) => !["app:cloud-camera", "site:grist", "pages:mymaps", "svc:c3-execd"].includes(x.id)) };
    assert.deepEqual(m.missingChannels(holed, FIX as any).sort(), ["app cloud-camera", "pages site mymaps (user-web_front-end)", "web service c3-execd (infra-ops_c3-execd)", "website grist (user-prod_grist)"]);
  });
  return fails();
}

// ── T, S, R, G, P: the channel core ───────────────────────────────────────────────────────────────────────────────
function coreSuite(m: ChM, cat: CatM, quiet = false): number {
  const { c, fails } = runner(quiet);
  const K = m.alertKey({ ALERT_TOPIC_KEY: "k".repeat(32) })!;
  const P = { app: "al-app", website: "al-web", pages: "al-web", "web-service": "al-svc" };
  const re = /^al-(app|web|svc)-[a-z0-9-]{1,30}-[0-9a-f]{20}$/;
  c("T1 keyed topics: deterministic, pattern-valid, distinct per channel and per key; infra keeps its topic", () => {
    const a = m.topicFor({ kind: "app", name: "cloud-c3", topic_key: "app:cloud-c3" }, K, P)!;
    assert.equal(a, m.topicFor({ kind: "app", name: "cloud-c3", topic_key: "app:cloud-c3" }, K, P));
    assert.match(a, re); assert.ok(a.startsWith("al-app-cloud-c3-"));
    assert.notEqual(a, m.topicFor({ kind: "app", name: "cloud-c3", topic_key: "app:cloud-c4" }, K, P));
    assert.notEqual(a, m.topicFor({ kind: "app", name: "cloud-c3", topic_key: "app:cloud-c3" }, m.alertKey({ ALERT_TOPIC_KEY: "z".repeat(32) }), P));
    assert.match(m.topicFor({ kind: "website", name: "a-very-long-service-name-that-goes-past-thirty", topic_key: "site:x" }, K, P)!, re);
    assert.equal(m.topicFor({ kind: "infra", name: "health_resources", topic: "health_resources" }, null, P), "health_resources");
  });
  c("T2 no key held = no keyed topic (fail closed); the key falls back to a one-way derivation of the OIDC secret", () => {
    assert.equal(m.topicFor({ kind: "app", name: "x", topic_key: "app:x" }, null, P), null);
    assert.equal(m.alertKey({}), null);
    assert.equal(m.alertKey({ ALERT_TOPIC_KEY: "short" }), null);
    const d = m.alertKey({ AUTHELIA_OIDC_CLIENT_SECRET: "s".repeat(40) })!;
    assert.equal(d.length, 32); assert.ok(!d.toString("utf8").includes("ssss"));
  });
  c("T3 the two slug() copies agree", () => {
    for (const s of ["Cloud C3", "capital-stack-finterminal", "a__b", "-x-", "", "ÄÖ", "x".repeat(50)]) assert.equal(m.slug(s), cat.slug(s));
  });

  const H = 3_600_000, T0 = 1_765_000_000_000;
  const seq = (oks: Array<boolean | null>, cfg = { down_after: 2, up_after: 1 }) => {
    let st: any; const posts: Array<string | null> = [];
    oks.forEach((ok, i) => { const r = m.nextProbe(st, ok, ok === false ? "HTTP 503" : ok === null ? "dns" : null, T0 + i * H, cfg); st = r.next; posts.push(r.post); });
    return { st, posts };
  };
  c("S10 #2178 a held channel resets a carried-over down to unknown, never posts; a non-held null keeps the down", () => {
    const down = seq([false, false]).st;
    const h = m.nextProbe(down, null, "held on purpose", T0 + 3 * H, { down_after: 2, up_after: 1 }, true);
    assert.equal(h.next.state, "unknown"); assert.equal(h.post, null);
    const k = m.nextProbe(down, null, "dns", T0 + 3 * H, { down_after: 2, up_after: 1 }, false);
    assert.equal(k.next.state, "down");
  });
  c("S11 #2343 inside a declared ship window a service is graced, at most 10 minutes; before, after its end or overdue it is not", () => {
    const now = Date.parse("2026-12-25T06:12:00Z"), at = (m: number) => new Date(now - m * 60_000).toISOString();
    const ev = (step: string, m: number, service = "user-comm_chat-mattermost") => ({ service, step, ts: at(m) });
    const left = (e: any[], max?: number) => m.shipWindowLeft(e, "user-comm_chat-mattermost", now, max);
    assert.equal(left([]), 0, "no marker: no grace");
    assert.equal(left([ev("ship-window-start", 2)]), 8);
    assert.equal(left([ev("ship-window-start", 11)]), 0, "overdue: the outage is real");
    assert.equal(left([ev("ship-window-start", 11)], 60), 0, "a declared 60 min is capped at 10");
    assert.equal(left([ev("ship-window-start", 5)], 4), 0, "a shorter declared window holds");
    assert.equal(left([ev("ship-window-start", 3), ev("ship-window-end", 1)]), 0, "ended: no grace");
    assert.equal(left([ev("ship-window-start", 9), ev("ship-window-end", 8), ev("ship-window-start", 1)]), 9, "a new ship opens a new window");
    assert.equal(left([ev("ship-window-start", 2, "infra-obs_ntfy")]), 0, "another service's ship never graces this one");
    assert.equal(left([ev("deploy", 2)]), 0, "an ordinary deploy row is not a marker");
    const chan = { name: "chat-mattermost", source: "cloudy-u-containers user-comm_chat-mattermost/build.json proxy.primary.domain" };
    assert.equal(m.shipServiceOf(chan, [ev("ship-window-start", 1, "infra-obs_ntfy"), ev("ship-window-start", 1)]), "user-comm_chat-mattermost");
    assert.equal(m.shipServiceOf({ name: "cloud-wallet", source: "cloudy-u-android ac_cloud-wallet" }, [ev("ship-window-start", 1)]), null);
  });
  c("S12 #2343 a release asset mid-swap is unknown; a truly missing or an old leftover twin is down; a gap is not cached for 15 min", () => {
    const now = Date.parse("2026-12-24T11:45:00Z"), at = (min: number) => new Date(now - min * 60_000).toISOString();
    const v = (e: Array<[string, string]>) => m.releaseVerdict(new Map(e), "A.apk", now).ok;
    assert.equal(v([["A.apk", at(60)]]), true);
    assert.equal(v([]), false, "missing is down");
    assert.equal(v([["A.apk.swap-12", at(1)], ["A.apk.old-12", at(600)]]), null, "mid-swap");
    assert.equal(v([["A.apk.old-12", at(600)]]), false, "a leftover of a cancelled run does not hide the outage");
    assert.equal(v([["A.apk.swap-12", at(11)]]), false, "a swap older than 10 min is not in flight");
    assert.equal(v([["A.apk.sha256", at(1)], ["B.apk.swap-1", at(1)], ["A.apk.swap-x", at(1)]]), false);
    assert.equal(m.releaseCacheTtlMs(true), 900_000); assert.equal(m.releaseCacheTtlMs(false), 60_000);
  });
  c("S1 first good observation: up, no post; steady up: never a post", () => {
    assert.deepEqual(seq([true, true, true, true]).posts, [null, null, null, null]);
  });
  c("S2 down only after down_after consecutive failures, ONE post, never repeated while it stays down", () => {
    const r = seq([true, false, false, false, false, false]);
    assert.deepEqual(r.posts, [null, null, "down", null, null, null]);
    assert.equal(r.st.state, "down"); assert.equal(r.st.reason, "HTTP 503");
  });
  c("S3 a single failure between goods is no state change (no post)", () => {
    assert.deepEqual(seq([true, false, true, false, true]).posts, [null, null, null, null, null]);
  });
  c("S4 recovered: one post on the first good after down, then silence", () => {
    assert.deepEqual(seq([false, false, false, true, true, true]).posts, [null, "down", null, "recovered", null, null]);
  });
  c("S5 unknown never posts and never clears a down; down -> unknown -> good = recovered once", () => {
    assert.deepEqual(seq([null, null, null]).posts, [null, null, null]);
    const r = seq([false, false, null, null, true]);
    assert.deepEqual(r.posts, [null, "down", null, null, "recovered"]);
  });
  c("S6 a flapping target posts exactly once per real change (down, recovered, down, recovered)", () => {
    const r = seq([false, false, true, false, false, true, true]);
    assert.deepEqual(r.posts.filter(Boolean), ["down", "recovered", "down", "recovered"]);
  });
  c("S7 down_after 1 and up_after 2 are honoured", () => {
    assert.deepEqual(seq([false, true, true], { down_after: 1, up_after: 2 }).posts, ["down", null, "recovered"]);
  });

  c("R1 secrets are removed: bearer, authorization header, tokens, keys, JWT, passwords, signed URLs, private keys", () => {
    // secret-shaped fixtures are assembled at run time so the source holds no literal a leak scanner reads as a credential
    const J = ["ey", "JhbGciOiJIUzI1NiJ9"].join("") + "." + ["ey", "JzdWIiOiIxMjM0NTY3ODkwIn0"].join("") + ".c2lnbmF0dXJlc2lnbmF0dXJl";
    const PK = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("") + "\nMIIE\n" + ["-----END RSA ", "PRIVATE KEY-----"].join("");
    const AK = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
    const raw = [
      "Authorization: Bearer abcdefghijklmnopqrstu", "token " + ["tk", "AAAAAAAAAAAAAAAAAAAA"].join("_"), ["ghp", "0123456789abcdefghijABCDEFGHIJ0123"].join("_"),
      J, "db password=hunter2 and api_key: \"k-123\"",
      "GET https://x.io/a?access_token=abc123&ok=1", PK, "Cookie: sid=abc",
      ["sk", "abcdefghijklmnopqrstuvwx"].join("-"), AK, "retried with bearer QWERTYUIOPASDFGHJKLZ",
    ].join("\n");
    const out = m.redact(raw);
    for (const leak of ["abcdefghijklmnopqrstu", "tk_AAAA", "ghp_0123", "eyJhbGci", "hunter2", "k-123", "access_token=abc123", "MIIE", "sid=abc", "sk-abcdef", "AKIAABCD", "QWERTYUIOP"]) assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
    assert.ok(out.includes("ok=1"));
  });
  c("R2 personal data is removed: email, phone, public IP, MAC, user home, content URI; mesh/private IPs stay", () => {
    const out = m.redact("user owner@example.org phone +34 612 345 678 from 81.2.69.160 mac aa:bb:cc:dd:ee:ff /home/diego/notes /data content://com.x.provider/contacts/42 mesh 10.0.0.6 lan 192.168.1.4");
    for (const leak of ["owner@example.org", "612 345 678", "81.2.69.160", "aa:bb:cc", "/home/diego", "contacts/42"]) assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
    assert.ok(out.includes("10.0.0.6") && out.includes("192.168.1.4"));
  });
  c("R3 a crash trace keeps its frames, versions and times; the post is capped and redact() is idempotent", () => {
    const trace = "java.lang.IllegalStateException: sync failed\n\tat com.diegonmarcos.drive.Sync.run(Sync.kt:42)\n\tat android.os.Handler.dispatch(Handler.java:99)\nversion 1.2.3 at 12:30:45";
    assert.equal(m.redact(trace), trace);
    const big = m.redact("x ".repeat(5000), 200);
    assert.ok(big.length <= 200 && big.endsWith("(truncated)"));
    const once = m.redact("Bearer abcdefghijklmnop me@x.io 8.8.8.8");
    assert.equal(m.redact(once), once);
    assert.equal(m.headerSafe("a\r\nInjected: 1 me@x.io"), "a Injected: 1 <email>");
  });

  c("G1 same title on one channel inside the window posts once; the held-back count rides on the next post", () => {
    const g = new m.PostGate(3600, 20);
    assert.equal(g.decide("app:x", "crash NPE at line 42", T0).post, true);
    assert.equal(g.decide("app:x", "crash NPE at line 43", T0 + 1000).post, false, "numbers are folded");
    assert.equal(g.decide("app:x", "crash NPE at line 44", T0 + 2000).post, false);
    const next = g.decide("app:x", "crash NPE at line 45", T0 + 3600_001);
    assert.deepEqual([next.post, next.repeats], [true, 2]);
    assert.equal(g.decide("app:y", "crash NPE at line 42", T0).post, true, "per channel");
  });
  c("G3 a post ntfy did not take is forgotten by the gate, so the next run's retry goes out", () => {
    const g = new m.PostGate(3600, 20);
    assert.equal(g.decide("site:s", "down DOWN: s", T0).post, true);
    g.forget("site:s", "down DOWN: s", T0);
    assert.equal(g.decide("site:s", "down DOWN: s", T0 + 300_000).post, true);
  });
  c("G2 rate limit per channel per hour", () => {
    const g = new m.PostGate(3600, 3);
    const r = [1, 2, 3, 4, 5].map((i) => g.decide("site:s", `distinct ${"abcde"[i - 1]}`, T0 + i).post);
    assert.deepEqual(r, [true, true, true, false, false]);
    assert.equal(g.decide("site:s", "distinct f", T0 + 3_600_010).post, true);
  });

  c("M1 the batched curl line of the probe VM: an HTTP answer, a name that does not resolve (exit 6), refused (7), timeout (28)", () => {
    assert.deepEqual(m.parseCurlLine("http://a.mesh.x:80/health 200 0.042 0"), { url: "http://a.mesh.x:80/health", r: { status: 200, ms: 42 } });
    assert.deepEqual(m.parseCurlLine("http://b.mesh.x:80/ 000 0.001 6"), { url: "http://b.mesh.x:80/", r: { error: "name does not resolve", code: "ENOTFOUND" } });
    assert.equal((m.parseCurlLine("http://c/ 000 0.0 7")!.r as any).error, "connection refused");
    assert.equal((m.parseCurlLine("http://c/ 000 10.0 28")!.r as any).error, "timeout");
    assert.equal(m.parseCurlLine("garbage"), null);
  });
  c("P1 consolidated report: per-section counts, every down target with its reason, TLS, slowest, crash rates, unknowns", () => {
    const row = (id: string, section: string, state: any, extra: any = {}) => ({ id, section, kind: "website", label: id, state, reason: null, latency_ms: null, http: null, tls_days: null, release_at: null, crashes: null, ...extra });
    const rep = m.buildReport([row("a", "websites", "up", { latency_ms: 900, tls_days: 5 }), row("b", "websites", "down", { reason: "HTTP 502" }), row("c", "apps", "up", { crashes: 3 }), row("d", "apps", "unknown")], "2026-12-14T10:00:00Z");
    assert.equal(rep.title, "Health: 1 down, 2 up"); assert.equal(rep.priority, 4);
    for (const s of ["apps: 1 up, 0 down, 1 unknown", "websites: 1 up, 1 down, 0 unknown", "- b [website]: HTTP 502", "- a: 5 d", "- a: 900 ms", "- c: 3", "Unknown (1): d"]) assert.ok(rep.body.includes(s), `missing ${s}`);
    const ok = m.buildReport([row("a", "websites", "up")], "t");
    assert.equal(ok.priority, 2); assert.equal(ok.title, "Health: all 1 judged targets up");
  });
  c("P1b errors only: an all-up report is dropped unless a down is open (then the info topic, tagged from the health topic), a report with something down to the health topic", () => {
    assert.deepEqual(m.reportTarget({ priority: 2, tags: "white_check_mark" }, "health_targets", "info_digest", true), { topic: "info_digest", tags: "white_check_mark,from-health_targets" });
    assert.equal(m.reportTarget({ priority: 2, tags: "white_check_mark" }, "health_targets", "info_digest"), null);
    assert.deepEqual(m.reportTarget({ priority: 4, tags: "warning" }, "health_targets", "info_digest"), { topic: "health_targets", tags: "warning" });
  });
  return fails();
}

// ── run on the real libs ─────────────────────────────────────────────────────────────────────────────────────────
const catM: CatM = await import(CAT_LIB);
const chM: ChM = await import(CH_LIB);
catalogueSuite(catM);
coreSuite(chM, catM);

// ── the real declarations ────────────────────────────────────────────────────────────────────────────────────────
{
  const inp = readInputs();
  const fresh = render();
  const committed = src("./code/api/alert-channels.json");
  const cat = JSON.parse(committed);
  const ok = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
  ok("D1 the committed catalogue is exactly what the generator emits from today's declarations (no drift)", () => assert.equal(committed, fresh, "run: node code/gen-alert-channels.ts"));
  ok("D2 GUARD: every declared Android app, Pages site, website and web service has a channel", () => assert.deepEqual(catM.missingChannels(cat, inp), []));
  ok("D2b the APK declaration takes retired apps from the Store's retired list, even while the fleet manifest still lists them", () => {
    const tmp = mkdtempSync(join(tmpdir(), "alert-apks-"));
    const put = (p: string, v: unknown) => { mkdirSync(dirname(join(tmp, p)), { recursive: true }); writeFileSync(join(tmp, p), JSON.stringify(v)); };
    const app = (label: string) => ({ label, package: `p.${label}`, release_url: `https://github.com/o/r/releases/download/latest/${label}.apk` });
    put("fleet.json", { apps: [app("live"), app("listed")] });
    put("api/declared-apks.json", { apks: [app("gone")] });
    put("ab_cloud-libs-shared/libs/appstore/src/main/assets/appstore-retired-apps.json", { apps: [{ package: "p.listed" }, { package: "p.gone" }] });
    copyFileSync(new URL("./code/gen-declared-apks.mjs", import.meta.url), join(tmp, "gen.mjs"));
    execFileSync(process.execPath, [join(tmp, "gen.mjs"), join(tmp, "fleet.json"), tmp], { stdio: "pipe" });
    const out = JSON.parse(readFileSync(join(tmp, "api/declared-apks.json"), "utf8")).apks;
    assert.deepEqual(out.map((a: any) => [a.label, a.retired ?? false, !!a.release_url]), [["gone", true, false], ["listed", true, false], ["live", false, true]]);
  });
  ok("D3 every declared apk is an app channel, one each", () => {
    assert.deepEqual(cat.channels.filter((x: any) => x.kind === "app").map((x: any) => x.name).sort(), inp.apks.map((a: any) => a.label).sort());
  });
  ok("D4 every channel id is unique, every keyed channel has no topic in the repo, every infra registry topic is a channel", () => {
    assert.equal(new Set(cat.channels.map((x: any) => x.id)).size, cat.channels.length);
    assert.ok(!/"topic": "al-/.test(committed));
    for (const t of inp.ntfy.topics) if (t.name !== "all") assert.ok(cat.channels.some((x: any) => x.id === `infra:${t.name}`), t.name);
  });
  ok("D5 the Health report topic and the spec's infra channels exist (VM resources, mail, DNS, SSH/sudo, backups, auth log, releases)", () => {
    for (const t of ["health_targets", "health_resources", "infra_mail-health", "health_dns", "sec_connections", "ops_backups", "sec_audit", "dev_releases"]) assert.ok(cat.channels.some((x: any) => x.id === `infra:${t}`), t);
  });
  ok("D7 PARITY: the catalogue never loses a channel (every id of the previous commit is still there, c3-execd included)", () => {
    const ids = new Set(cat.channels.map((x: any) => x.id));
    const floor = JSON.parse(src("./code/api/alert-channels.floor.json")).ids as string[];
    assert.deepEqual(floor.filter((i) => !ids.has(i)), [], "a channel was removed: rule 16 forbids it");
    assert.ok(ids.has("svc:c3-execd") && cat.channels.find((x: any) => x.id === "svc:c3-execd").probes.some((p: any) => p.via === "loopback"));
    assert.ok(cat.counts.total >= floor.length);
  });
  ok("D6 the guard is live: a declared app added without regenerating is named as missing", () => {
    assert.deepEqual(catM.missingChannels(cat, { ...inp, apks: [...inp.apks, { label: "cloud-new-app", package: "com.diegonmarcos.cloudnewapp" }] }), ["app cloud-new-app"]);
  });
  console.log(`# catalogue: apps ${cat.counts.apps}, websites ${cat.counts.websites}, infra ${cat.counts.infra}, total ${cat.counts.total} ${JSON.stringify(cat.counts.by_kind)}`);
}

// ── W: wiring read from source ───────────────────────────────────────────────────────────────────────────────────
{
  const ok = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
  ok("W1 the routes are registered (GET /alerts/channels, messages, synthetic, probe)", () => {
    assert.match(src("./code/api/app.ts"), /await app\.register\(registerAlertChannelsRoutes\)/);
    const r = src("./code/api/routes/alertChannels.ts");
    for (const p of ['"/alerts/channels"', '"/alerts/channels/:id/messages"', '"/alerts/channels/:id/synthetic"', '"/alerts/channels/probe"']) assert.ok(r.includes(p), p);
  });
  ok("W2 the poller runs the catalogue probes and feeds their observations into the incident store", () => {
    const p = src("./code/shared/libs/poller.ts");
    assert.match(p, /void runAlertProbes\(\)/); assert.match(p, /\.\.\.probeObs\]/);
    assert.match(p, /postToChannel\(channelForContainer\(rule\.target\)/, "alert rules reach the service channel");
    assert.match(p, /postToChannel\(channelForContainer\(e\.name\)/, "OOM / restart / gone reach the service channel");
  });
  ok("W3 the app/container log ingest forwards crash, alert and error to the channel; alert and error are accepted kinds", () => {
    assert.match(src("./code/api/routes/appLogs.ts"), /forwardEvent\(req\.params\.kind, name, body\)/);
    assert.match(src("./code/api/routes/publicLogs.ts"), /EVENT_KINDS = new Set\(\[[^\]]*"alert", "error"\]\)/);
  });
  ok("W5 a held probe is never dialled (unknown) and an un-owned mesh name is dialled at its VM's wg0 address", () => {
    const e = src("./code/shared/libs/alert-engine.ts");
    assert.match(e, /p\.kind === "http" && p\.url && p\.held\) return \{ ok: null/); assert.match(e, /!p\.held && isMeshUrl\(p\.url\)/);
    assert.match(e, /p\.owned === false && p\.vm/); assert.match(e, /u\.hostname = ip/);
  });
  ok("W6 the channel read cannot drain ntfy's request limit: 429 honours Retry-After and serves the posts read earlier, the read is incremental (since=<unix> per topic), one request per 25 topics, and ?posts=0 answers the list with no ntfy read", () => {
    const e = src("./code/shared/libs/alert-engine.ts");
    assert.match(e, /if \(r\.status === 429\) throw new NtfyRateLimited\(retryAfterSeconds\(r\.headers\.get\("retry-after"\)\)\)/);
    assert.match(e, /if \(nowMs < _blockedUntil\) return \{ by: _acc/); assert.match(e, /_blockedUntil = nowMs \+ e\.retryAfterS \* 1000/);
    assert.match(e, /\? "168h" : String\(Math\.max\(0, Math\.floor\(Math\.min\(\.\.\.\(seen as number\[\]\)\) - CURSOR_OVERLAP_S\)\)\)/);
    assert.match(e, /const POLL_BATCH = 25;/); assert.match(e, /STATS_FLOOR_MS = 90_000/);
    assert.match(e, /withPosts \? await stats\(nowMs\)/);
    const r = src("./code/api/routes/alertChannels.ts");
    assert.match(r, /channelRows\(Date\.now\(\), req\.query\.posts !== "0"\)/);
    assert.match(r, /NtfyRateLimited/); assert.match(r, /\.header\("retry-after"/);
  });
  ok("W7 ntfy exempts the WireGuard mesh, loopback and the docker bridge gateway (the source of a published-port read) from its request limit", () => {
    const t = readFileSync(new URL("../../infra-obs_ntfy/src/templates/server.yml.tpl", import.meta.url), "utf8");
    assert.match(t, /^visitor-request-limit-exempt-hosts: "127\.0\.0\.1,10\.0\.0\.0\/24,10\.1\.0\.0\/24,172\.16\.0\.0\/12"$/m);
  });
  ok("W8 #2243 GET /alerts/channels serves what mm-provision names and files a channel by (channel, path, chat_project, chat_group, address)", () => {
    const e = src("./code/shared/libs/alert-engine.ts");
    for (const f of ["channel", "path", "chat_project", "chat_group", "address"]) assert.ok(e.includes(`${f}: c.${f} ?? null`), f);
  });
  ok("W9 #2343 every probe verdict passes the ship window before the state machine; only a failure is graced, a synthetic one never", () => {
    const e = src("./code/shared/libs/alert-engine.ts");
    assert.match(e, /const j = inShipWindow\(c, await judge\(c, nowMs, http1\), ships, nowMs/);
    assert.match(e, /if \(j\.ok !== false \|\| \(forced\.get\(c\.id\) \?\? 0\) > nowMs\) return j;/);
    assert.match(e, /none applied/);
    assert.match(e, /releaseVerdict\(r\.assets, want, nowMs/);
    assert.match(e, /releaseCacheTtlMs\(hit\.assets\?\.has\(want\) \?\? true\)/);
  });
  ok("W4 every post goes through redact() and the gate; probes post only on a state change", () => {
    const e = src("./code/shared/libs/alert-engine.ts");
    assert.match(e, /const d = gate\.decide\(/); assert.match(e, /const body = redact\(/);
    assert.match(e, /if \(post === "down"\)/); assert.match(e, /else if \(post === "recovered"\)/);
    assert.match(e, /const topic = \(p\.priority \?\? 3\) <= 2 \? \(cfg\(\)\.info_topic \|\| "alert_resolve"\) : channelTopic\(c\);/, "#2398 a channel carries errors only: a recovery is never posted to it");
    assert.match(e, /if \(low && !\/recovered\|resolved\/\.test\(p\.kind\)\) return/, "an informational event is not posted");
    assert.match(e, /low \? `\$\{p\.tags \?\? p\.kind\},from-\$\{c\.topic \?\? c\.id\}`/, "a recovery on the control topic is from- tagged");
    assert.ok(!/publish\(topic, [^)]*p\.message[^)]*\)/.test(e), "never publishes an unredacted message");
    // #2119 mesh URLs are probed with curl over ssh on the declared probe VM (the API container cannot reach the mesh names);
    // the probe VM not answering is unknown, never down; the state file is v2 (the false downs of the first deploy never post "recovered")
    assert.match(e, /const meshAll = meshProbes\(mesh,/); assert.match(e, /sshExecAsync\(vm, cmd,/); assert.match(e, /if \(r\.code === "NOPROBE"\) return \{ ok: null/);
    assert.match(e, /state\.v2\.json/);
    assert.match(e, /if \(!ok\) gate\.forget\(/); assert.match(e, /if \(r\.why === "ntfy publish failed"\) pend\[c\.id\] = \{ state: next\.state, post: msg \}/);
    // the ntfy origin: the WireGuard address of ntfy's declared VM first (the mesh name did not resolve inside the API container)
    assert.match(e, /getConfig\(\)\.vms\?\.\[resolveVmId\(c\.ntfy_vm\)\]\?\.wg_ip/); assert.match(e, /\$\{await chooseBase\(\)\}\/\$\{topic\}/);
  });
}

// ── mutants: each must turn a block red ──────────────────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "alert-ch-"));
async function mutant(lib: string, from: string | RegExp, to: string, tag: string): Promise<any> {
  const text = src(lib);
  const out = text.replace(from, to);
  if (out === text) throw new Error(`mutant ${tag} did not apply`);
  const f = join(dir, `${tag}.ts`);
  writeFileSync(f, out);
  return import(pathToFileURL(f).href);
}
copyFileSync(new URL(CAT_LIB, import.meta.url), join(dir, "alert-catalogue.ts"));
const MUT: Array<[string, string | RegExp, string, "cat" | "core"]> = [
  [CAT_LIB, "if (!a.retired) {", "if (true) {", "cat"],
  [CAT_LIB, "if (!a.retired) {", "if (false) {", "cat"],
  [CAT_LIB, "for (const a of [...inp.apks]", "for (const a of [...inp.apks].slice(1)", "cat"],
  [CAT_LIB, "      c.path = treePath(c.channel, tree);", "      c.path = [];", "cat"],
  [CAT_LIB, "if (a) { c.chat_project = a.project; c.chat_group = a.group; }", "", "cat"],
  [CAT_LIB, "return label && mesh.includes(alias) ? alias : first;", "return first;", "cat"],
  [CAT_LIB, "c.address ? c.address.replace(/\\./g, \"-\") : rest", "rest", "cat"],
  [CAT_LIB, "topic_key: `app:${a.label}`, legacy_ids: [], probes,", "topic_key: `app:${a.label}`, probes,", "cat"],
  [CAT_LIB, "if (k > key) { best", "if (k >= key && false) { best", "cat"],
  [CAT_LIB, '.filter((n) => n.startsWith("c3_")).map((n) => `c3:${sub(n)}`)', '.filter((n) => false).map((n) => `c3:${sub(n)}`)', "cat"],
  [CAT_LIB, "for (const p of pagesSites) {", "for (const p of pagesSites.slice(0, 1)) {", "cat"],
  [CAT_LIB, "if (!port || NON_HTTP_PORTS.has(port)) return null;", "if (!port) return null;", "cat"],
  [CAT_LIB, '} else if (mesh) {', '} else if (mesh && false) {', "cat"],
  [CAT_LIB, "group: appGroup(a.dir),", "group: a.dir ?? \"apps\",", "cat"],
  [CAT_LIB, 'if (!n || n === "all") continue;', 'if (!n) continue;', "cat"],
  [CAT_LIB, 'if (b.enabled === false) { skipped.push', 'if (false) { skipped.push', "cat"],
  [CAT_LIB, "if (!ids.has(`app:${a.label}`)) miss.push", "if (false) miss.push", "cat"],
  [CH_LIB, ".digest(\"hex\").slice(0, 20)", ".digest(\"hex\").slice(0, 8)", "core"],
  [CH_LIB, "if (!key || !c.topic_key) return null;", "if (!c.topic_key) return null;", "core"],
  [CH_LIB, "if (p.state !== \"down\" && fails >= downAfter)", "if (fails >= downAfter)", "core"],
  [CH_LIB, "if (oks >= upAfter) return { next: { state: \"up\", since: nowMs, fails: 0, oks, reason: null, last_check: nowMs }, post: \"recovered\" };", "if (oks >= upAfter) return { next: { state: \"up\", since: nowMs, fails: 0, oks, reason: null, last_check: nowMs }, post: null };", "core"],
  [CH_LIB, 'state: p.state === "down" ? "down" : "unknown"', 'state: "unknown"', "core"],
  [CH_LIB, "const fails = p.fails + 1;", "const fails = downAfter;", "core"],
  [CH_LIB, /\[\/\\b\[A-Za-z0-9\._%\+-\]\+@[^\n]*\n/, "\n", "core"],
  [CH_LIB, /\[\/\\b\(bearer\|basic\|token\)[^\n]*\n/, "\n", "core"],
  [CH_LIB, /\[\/\\b\(\?!10\\\.\)[^\n]*\n/, "\n", "core"],
  [CH_LIB, "if (prev && nowMs - prev.at < this.dedupWindowS * 1000)", "if (false)", "core"],
  [CH_LIB, "if (times.length >= this.ratePerHour)", "if (false)", "core"],
  [CH_LIB, "if (e && e.at === nowMs) this.last.delete(fp);", "", "core"],
  [CH_LIB, ".replace(/\\d+/g, \"#\")", "", "core"],
  [CH_LIB, 'exit === 6 ? "name does not resolve"', 'exit === 999 ? "name does not resolve"', "core"],
  [CH_LIB, "if (down.length) lines.push(`DOWN", "if (false) lines.push(`DOWN", "core"],
  [CH_LIB, "return left > 0 ? Math.ceil(left / 60_000) : 0;", "return Math.max(1, Math.ceil(left / 60_000));", "core"],
  [CH_LIB, 'Math.min(maxMin, SHIP_WINDOW_CAP_MIN) * 60_000 - nowMs', 'maxMin * 60_000 - nowMs', "core"],
  [CH_LIB, ' || mine("ship-window-end") >= start', "", "core"],
  [CH_LIB, "e.service === service && e.step === step", "e.step === step", "core"],
  [CH_LIB, "return { ok: null, swapping: n };", "return { ok: false };", "core"],
  [CH_LIB, "if (nowMs - Date.parse(updated) <= Math.min(maxMin, SHIP_WINDOW_CAP_MIN) * 60_000) return", "if (true) return", "core"],
  [CH_LIB, "return holdsAsset ? 15 * 60_000 : 60_000;", "return 15 * 60_000;", "core"],
];
let caught = 0, i = 0;
for (const [lib, from, to, kind] of MUT) {
  i++;
  let m: any;
  try { m = await mutant(lib, from, to, `m${i}`); } catch (e) { console.error(String(e)); process.exit(1); }
  const red = kind === "cat" ? catalogueSuite(m, true) : coreSuite(m, catM, true);
  if (red === 0) { console.error(`FAIL - mutant ${i} survived: ${String(from).slice(0, 80)}`); process.exit(1); }
  caught++;
}
console.log(`ok - ${caught} planted mutants, every one caught`);
console.log(`PASS ${n + 1} checks`);
