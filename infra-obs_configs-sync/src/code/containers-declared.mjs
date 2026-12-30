#!/usr/bin/env node
// containers-declared.mjs - the ONE derivation of the C3 Containers page data.
// Reads every <service>/build.json of cloud-u-containers plus _shared/containers-taxonomy.json
// and writes containers-declared.json. No dependencies (plain node).
//   node containers-declared.mjs <cloud-u-containers-root> <out-file>
// Canonical home: here (the configs-sync engine). cloud-t-infra 1_cloud-configs only wraps it.
import fs from "node:fs";
import path from "node:path";

// #2485 the config identity of a container: its name before the rename (tree leaves, build-<id>.json, mesh names).
export const idOf = (e) => e.c.old_name ?? e.name;

export function loadServices(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, "build.json")))
    .map((e) => ({ dir: e.name, b: JSON.parse(fs.readFileSync(path.join(root, e.name, "build.json"), "utf8")) }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

// A service's containers: containers{} entries, or the service itself when it ships a compose
// with no containers{} (alerts-api). Everything else (worker, image-only, static site) is an artifact.
export function entriesOf({ dir, b }) {
  const out = [];
  const svcTax = b.taxonomy || null;
  if (b.containers && typeof b.containers === "object") {
    for (const [role, c] of Object.entries(b.containers)) {
      if (!c || typeof c !== "object" || !c.container_name) continue;
      out.push({ kind: "container", name: c.container_name, role, c, tax: c.taxonomy || svcTax });
    }
  } else if (b.compose) {
    out.push({ kind: "container", name: b.name, role: "app", c: {}, tax: svcTax });
  } else {
    out.push({ kind: "artifact", name: b.name, role: "", c: {}, tax: svcTax });
  }
  return out.map((e) => ({ ...e, dir, b }));
}

// Public address of a container: proxy.domain (or parent_domain) plus base_path, from the container's own proxy block or
// the service's primary one. "" = not published. auth is the declared string; auth_type is the C3 tier derived from it.
function publicOf(c, b) {
  const p = c.proxy || (b.proxy && (b.proxy.primary || b.proxy)) || null;
  if (!p || typeof p !== "object") return { url: "", auth: "" };
  const host = p.domain || p.parent_domain || "";
  if (!host) return { url: "", auth: String(p.auth || "") };
  return { url: host + (p.base_path || ""), auth: String(p.auth || "") };
}
function authTier(url, auth) {
  if (!url) return "mesh";
  const a = auth.toLowerCase();
  if (a === "two_factor") return "woauth";
  if (a === "bearer") return "bearer";
  return "open";
}

// #2459 what the Declared page reads beyond the catalog; a field the build.json does not declare is left out (never defaulted).
// run_class and idle_after_min are #2460's: the build.json value (service level, a container may override) once that service's rollout
// added it, else its row of _shared/run-classes.json, marked by run_class_source (a declaration nothing enforces yet).
export function declaredOps({ c, b, dir }, table = {}) {
  const out = {};
  const row = table[dir] || {};
  const put = (k, v) => { if (v !== undefined && v !== null && v !== "") out[k] = String(v); };
  put("run_class", c.run_class ?? b.run_class ?? row.run_class);
  put("idle_after_min", c.idle_after_min ?? b.idle_after_min ?? row.idle_after_min);
  if (out.run_class) out.run_class_source = c.run_class ?? b.run_class ? "build.json" : "run-classes.json";
  put("mem_limit", (c.resources && c.resources.mem_limit) ?? (b.resources && b.resources.mem_limit));
  // #2464 the CPU limit and framework columns of the Cloud C3 container pages
  put("cpus", (c.resources && c.resources.cpus) ?? (b.resources && b.resources.cpus));
  put("framework", c.framework ?? b.framework);
  put("volumes", (c.volumes || []).map((v) => String((typeof v === "string" ? v : v && (v.name || v.source)) || "").split(":")[0]).filter(Boolean).join(", "));
  put("depends_on", (Array.isArray(c.depends_on) ? c.depends_on : Object.keys(c.depends_on || {})).join(", "));
  if (b.backup && b.backup.enabled !== false) put("backup", (b.backup.volumes || []).join(", ") || "enabled");
  return out;
}

// #2482 the one category tree: the node of a container is its explicit leaf, else the node its taxonomy.category maps to.
export function loadTree(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "_shared", "category-tree.json"), "utf8"));
}
export const nodeOf = (tree, name, category) => tree.containers.leaf[name] ?? tree.containers.map[category] ?? null;

export function derive(root) {
  const vocab = JSON.parse(fs.readFileSync(path.join(root, "_shared", "containers-taxonomy.json"), "utf8"));
  const classes = path.join(root, "_shared", "run-classes.json");
  const table = fs.existsSync(classes) ? JSON.parse(fs.readFileSync(classes, "utf8")).services : {};
  const tree = loadTree(root);
  const items = loadServices(root).flatMap(entriesOf).map((e) => ({
    name: e.name, ...(e.c.old_name ? { old_name: e.c.old_name } : {}), kind: e.kind, service: e.b.name, role: e.role, dir: e.dir,
    group: e.tax ? e.tax.group : null, category: e.tax ? e.tax.category : null, node: e.tax ? nodeOf(tree, idOf(e), e.tax.category) : null,
    description: e.b.description || "",
    image: e.c.image || (e.b.docker ? `${e.b.docker.registry || ""}/${e.b.docker.image || ""}`.replace(/^\//, "") : ""),
    host: (e.b.deploy && e.b.deploy.host) || "",
    dns: e.c.dns || e.b.dns || "",
    port: e.c.port ?? e.b.port ?? null,
    public: e.c.public === true,
    protocol: e.c.protocol || "",
    db_engine: e.c.db_engine || "",
    legacy_category: e.b.category || "",
    ...(() => { const p = publicOf(e.c, e.b); return { public_url: p.url, auth: p.auth, auth_type: authTier(p.url, p.auth) }; })(),
    ...declaredOps(e, table),
  }));
  const containers = items.filter((i) => i.kind === "container");
  const artifacts = items.filter((i) => i.kind === "artifact");
  const groups = vocab.groups.map((g) => ({
    id: g.id, label: g.label,
    categories: g.categories.map((cat) => ({
      label: cat,
      containers: containers.filter((c) => c.group === g.label && c.category === cat).map((c) => c.name),
    })),
  }));
  return {
    _warning: "DO NOT EDIT - generated by the configs-sync engine from cloud-u-containers */build.json taxonomy",
    schema: "containers-declared/v1",
    ...(process.env.SOURCE_COMMIT ? { source_commit: process.env.SOURCE_COMMIT } : {}),
    groups, containers, artifacts,
    tree: tree.nodes, external: tree.external, jobs: tree.jobs,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const [root, out] = process.argv.slice(2);
  if (!root || !out) { console.error("usage: containers-declared.mjs <root> <out>"); process.exit(2); }
  fs.writeFileSync(out, JSON.stringify(derive(root), null, 2) + "\n");
  console.log("wrote", out);
}
