#!/usr/bin/env node
// containers-guard.mjs - guards for the C3 Containers data. Exit 1 on any failure.
//   node containers-guard.mjs <cloud-u-containers-root> [served-containers-declared.json]
// 1 every container has a group+category declared in build.json, both in the vocabulary
// 2 each container name is in exactly ONE group+category (no overlap, no duplicate name)
// 3 Infra Apps categories are in the declared order
// 4 the served JSON (if given) lists exactly the container names of the build.json files: no stale, none missing
import fs from "node:fs";
import path from "node:path";
import { derive, loadServices, entriesOf, idOf, loadTree, nodeOf } from "./containers-declared.mjs";

// #2482 the subset of JSON Schema category-tree.schema.json uses (no dependency: the engine image and the runner have plain node)
export function schemaErrors(s, v, at = "tree") {
  const is = (t) => t === "null" ? v === null : t === "array" ? Array.isArray(v) : t === "integer" ? Number.isInteger(v) : t === "object" ? !!v && typeof v === "object" && !Array.isArray(v) : typeof v === t;
  if (s.type && ![s.type].flat().some(is)) return [`schema: ${at} is not ${[s.type].flat().join("|")}`];
  const errs = [];
  if ("const" in s && v !== s.const) errs.push(`schema: ${at} must be ${s.const}`);
  if (s.pattern && typeof v === "string" && !new RegExp(s.pattern).test(v)) errs.push(`schema: ${at} does not match ${s.pattern}`);
  if (s.minLength && typeof v === "string" && v.length < s.minLength) errs.push(`schema: ${at} is too short`);
  if (s.minimum !== undefined && v < s.minimum) errs.push(`schema: ${at} is below ${s.minimum}`);
  if (s.anyOf && !s.anyOf.some((a) => !schemaErrors(a, v, at).length)) errs.push(`schema: ${at} matches no anyOf`);
  if (s.items && Array.isArray(v)) v.forEach((x, i) => errs.push(...schemaErrors(s.items, x, `${at}[${i}]`)));
  for (const k of s.required ?? []) if (!(v && k in v)) errs.push(`schema: ${at} lacks ${k}`);
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) {
    const sub = s.properties?.[k] ?? s.additionalProperties;
    if (sub === false) errs.push(`schema: ${at} has an unknown key ${k}`);
    else if (sub) errs.push(...schemaErrors(sub, x, `${at}.${k}`));
  }
  return errs;
}

// #2482 the category tree: well formed, every declaration on exactly one LEAF, and every container keeps its old top and second level as ancestors.
export function treeErrors(root, tree = loadTree(root)) {
  const errs = schemaErrors(JSON.parse(fs.readFileSync(path.join(root, "_shared", "category-tree.schema.json"), "utf8")), tree);
  if (errs.length) return errs;
  const byId = new Map();
  for (const n of tree.nodes) {
    if (byId.has(n.id)) errs.push(`tree: node id twice: ${n.id}`);
    byId.set(n.id, n);
  }
  const parents = new Set(tree.nodes.map((n) => n.parent));
  const chain = (id) => {
    const out = [];
    for (let n = byId.get(id); n; n = byId.get(n.parent)) {
      if (out.includes(n)) { errs.push(`tree: cycle at ${n.id}`); break; }
      out.unshift(n);
    }
    return out;
  };
  for (const n of tree.nodes) {
    if (n.parent !== null && !byId.has(n.parent)) errs.push(`tree: ${n.id} has unknown parent ${n.parent}`);
    chain(n.id);
  }
  const leaf = (id, who) => {
    if (!byId.has(id)) errs.push(`tree: unknown category "${id}": ${who}`);
    else if (parents.has(id)) errs.push(`tree: "${id}" is not a leaf: ${who}`);
  };
  const vocab = JSON.parse(fs.readFileSync(path.join(root, "_shared", "containers-taxonomy.json"), "utf8"));
  const cats = new Set(vocab.groups.flatMap((g) => g.categories));
  for (const c of cats) if (!byId.has(tree.containers.map[c])) errs.push(`tree: category "${c}" maps to no node`);
  for (const c of Object.keys(tree.containers.map)) if (!cats.has(c)) errs.push(`tree: mapped category "${c}" is not in the vocabulary`);
  const declared = new Set();
  for (const e of loadServices(root).flatMap(entriesOf)) {
    if (e.kind !== "container" || !e.tax) continue;
    declared.add(idOf(e));
    const id = nodeOf(tree, idOf(e), e.tax.category);
    leaf(id, e.name);
    const labels = chain(id).map((n) => n.label);
    const second = e.tax.group === "Project Apps" ? "Cloud Apps" : e.tax.group;
    if (labels[0] !== "Unix_Cloudy-C3" || labels[1] !== second) errs.push(`tree: parity, ${e.name} was under ${second}, now ${labels.join(" > ")}`);
  }
  for (const [n, id] of Object.entries(tree.containers.leaf)) {
    if (!declared.has(n)) errs.push(`tree: leaf for a container nothing declares: ${n}`);
    leaf(id, n);
  }
  for (const x of tree.external) {
    leaf(x.node, x.name);
    if (declared.has(x.name)) errs.push(`tree: external container is also declared by a build.json: ${x.name}`);
  }
  for (const x of tree.jobs) leaf(x.node, x.name ?? x.image);
  for (const kind of ["vm", "apk", "webapp", "deb"]) for (const [n, id] of Object.entries(tree.declare[kind])) leaf(id, `${kind} ${n}`);
  for (const r of tree.declare.dag) leaf(r.node, `dag ${r.match}`);
  const dags = path.join(root, "infra-obs_dagu", "src", "dags");
  for (const f of fs.existsSync(dags) ? fs.readdirSync(dags).filter((f) => f.endsWith(".yaml")) : []) {
    const hit = tree.declare.dag.filter((r) => new RegExp(`^${r.match.replace(/\*/g, ".*")}$`).test(f.slice(0, -5)));
    if (hit.length !== 1) errs.push(`tree: dag ${f} has ${hit.length} categories, needs exactly one`);
  }
  return errs;
}

export function check(root, served) {
  const errs = [];
  const vocab = JSON.parse(fs.readFileSync(path.join(root, "_shared", "containers-taxonomy.json"), "utf8"));
  const groups = new Map(vocab.groups.map((g) => [g.label, g.categories]));
  const names = new Map();
  for (const e of loadServices(root).flatMap(entriesOf)) {
    if (e.kind !== "container") continue;
    if (!e.tax) { errs.push(`no taxonomy: ${e.name} (${e.dir})`); continue; }
    if (!groups.has(e.tax.group)) errs.push(`unknown group "${e.tax.group}": ${e.name}`);
    else if (!groups.get(e.tax.group).includes(e.tax.category)) errs.push(`unknown category "${e.tax.category}" in ${e.tax.group}: ${e.name}`);
    if (names.has(e.name)) errs.push(`container name declared twice: ${e.name} (${names.get(e.name)} and ${e.dir})`);
    names.set(e.name, e.dir);
  }
  const d = derive(root);
  const seen = new Map();
  for (const g of d.groups) for (const c of g.categories) for (const n of c.containers) {
    if (seen.has(n)) errs.push(`overlap: ${n} in ${seen.get(n)} and ${g.label}/${c.label}`);
    seen.set(n, `${g.label}/${c.label}`);
  }
  const infra = vocab.groups.find((g) => g.id === "infra").categories;
  const got = d.groups.find((g) => g.id === "infra").categories.map((c) => c.label);
  if (JSON.stringify(infra) !== JSON.stringify(got)) errs.push(`infra category order differs: ${got.join(",")}`);
  if (infra[0] !== "Net-Routing & Security" || infra[infra.length - 1] !== "Ops-dBs-projects") errs.push("infra vocabulary order changed");
  if (served) {
    const s = JSON.parse(fs.readFileSync(served, "utf8"));
    const have = new Set((s.containers || []).map((c) => c.name));
    for (const n of have) if (!names.has(n)) errs.push(`stale in served JSON (no build.json declares it): ${n}`);
    for (const n of names.keys()) if (!have.has(n)) errs.push(`missing from served JSON: ${n}`);
  }
  errs.push(...treeErrors(root));
  return errs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const errs = check(process.argv[2], process.argv[3]);
  if (errs.length) { console.error(errs.join("\n")); process.exit(1); }
  console.log("containers-guard: OK");
}
