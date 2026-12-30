#!/usr/bin/env node
// container-names.mjs - #2485 the ONE container name generator and its guard.
// A container's name is <Area>_<Category>_<Sub>_<Service>: the labels on the path to its #2482 category leaf, then the
// declared containers.<role>.short_name. containers.<role>.old_name keeps the previous name: it stays the identity of
// the config graph (build-<old>.json, <old>.mesh names, tree leaves) and a docker network alias of the container.
// containers not renamed yet are listed in container-names.json "pending", which only shrinks.
//   node _shared/container-names.mjs check            exit 1 on any violation
//   node _shared/container-names.mjs names <dir>...   print old name -> generated name
//   node _shared/container-names.mjs apply <dir>...   write short_name/old_name/container_name into those build.json files
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const idOf = (c) => c.old_name ?? c.container_name;

export function load(root = ROOT) {
  const tree = readJson(path.join(root, "_shared", "category-tree.json"));
  const rules = readJson(path.join(root, "_shared", "container-names.json"));
  const services = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("z_") && fs.existsSync(path.join(root, e.name, "build.json")))
    .map((e) => {
      const nix = path.join(root, e.name, "src", "compose.nix");
      return { dir: e.name, b: readJson(path.join(root, e.name, "build.json")), nix: fs.existsSync(nix) ? fs.readFileSync(nix, "utf8") : "" };
    });
  return { tree, rules, services };
}

export const containersOf = (services) => services.flatMap(({ dir, b, nix }) =>
  Object.entries(b.containers ?? {}).filter(([, c]) => c?.container_name)
    .map(([role, c]) => ({ dir, role, c, nix, category: (c.taxonomy ?? b.taxonomy)?.category })));

// Grouping levels the names skip have segment "" in container-names.json; every other node uses its label.
export function generate(tree, rules, id, category, short) {
  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  let n = byId.get(tree.containers.leaf[id] ?? tree.containers.map[category]);
  if (!n) throw new Error(`no category node for ${id}`);
  const segs = [short];
  for (; n; n = byId.get(n.parent)) {
    const seg = rules.segments[n.id] ?? n.label.replace(/ & /g, "-").replace(/ +/g, "-");
    if (seg) segs.unshift(seg);
  }
  return segs.join("_");
}

export function check({ tree, rules, services }) {
  const errs = [];
  const pending = new Set(rules.pending);
  const seen = new Map();
  const claim = (name, who) => {
    const k = name.toLowerCase().replace(/_/g, "-");
    if (seen.has(k) && seen.get(k) !== who) errs.push(`name "${name}" is claimed by ${seen.get(k)} and ${who}`);
    seen.set(k, who);
  };
  for (const { dir, role, c, nix, category } of containersOf(services)) {
    const who = `${dir} containers.${role}`;
    claim(c.container_name, who);
    if (c.short_name === undefined && c.old_name === undefined) {
      if (!pending.delete(c.container_name)) errs.push(`hand-typed name "${c.container_name}" (${who}): declare short_name and run container-names.mjs apply`);
      continue;
    }
    if (!c.short_name || !c.old_name) { errs.push(`${who}: a renamed container needs both short_name and old_name (the alias)`); continue; }
    claim(c.old_name, who);
    if (!/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/.test(c.short_name)) errs.push(`${who}: short_name "${c.short_name}" is not words joined by "-"`);
    const want = generate(tree, rules, c.old_name, category, c.short_name);
    if (c.container_name !== want) errs.push(`${who}: container_name "${c.container_name}" is not the generated "${want}"`);
    const alias = new RegExp(`aliases\\s*=\\s*\\[[^\\]]*(\\.old_name|"${c.old_name}")`);
    if (!alias.test(nix)) errs.push(`${who}: src/compose.nix gives "${c.old_name}" no network alias`);
  }
  for (const n of pending) errs.push(`pending lists "${n}", which is renamed or gone: remove it`);
  return errs;
}

function apply({ tree, rules }, root, dirs) {
  for (const dir of dirs) {
    const f = path.join(root, dir, "build.json");
    let text = fs.readFileSync(f, "utf8");
    const b = JSON.parse(text);
    for (const [role, c] of Object.entries(b.containers ?? {})) {
      if (!c?.container_name) continue;
      const old = idOf(c);
      const short = c.short_name ?? rules.short_names[old];
      if (!short) throw new Error(`${dir} containers.${role}: no short_name (add it to build.json)`);
      const name = generate(tree, rules, old, (c.taxonomy ?? b.taxonomy)?.category, short);
      const line = new RegExp(`^([ \\t]*)"container_name":\\s*"${c.container_name}",?[ \\t]*\\n`, "m");
      const m = line.exec(text);
      if (!m) throw new Error(`${dir}: cannot find the container_name line of ${role}`);
      text = text.replace(/"short_name":\s*"[^"]*",\s*"old_name":\s*"[^"]*",\s*/g, (x) => x.includes(`"${old}"`) ? "" : x);
      text = text.replace(line, `${m[1]}"container_name": "${name}",\n${m[1]}"short_name": "${short}",\n${m[1]}"old_name": "${old}",\n`);
      const i = rules.pending.indexOf(old);
      if (i >= 0) rules.pending.splice(i, 1);
      console.log(`${old} -> ${name}`);
    }
    JSON.parse(text);
    fs.writeFileSync(f, text);
  }
  fs.writeFileSync(path.join(root, "_shared", "container-names.json"), JSON.stringify(rules, null, 1) + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...dirs] = process.argv.slice(2);
  const d = load();
  if (cmd === "check") {
    const errs = check(d);
    if (errs.length) { console.error(errs.join("\n")); process.exit(1); }
    console.log(`container-names: OK (${d.rules.pending.length} pending)`);
  } else if (cmd === "names") {
    for (const { dir, c, category } of containersOf(d.services)) if (!dirs.length || dirs.includes(dir))
      console.log(`${idOf(c)} -> ${generate(d.tree, d.rules, idOf(c), category, c.short_name ?? d.rules.short_names[idOf(c)] ?? idOf(c))}`);
  } else if (cmd === "apply" && dirs.length) apply(d, ROOT, dirs);
  else { console.error("usage: container-names.mjs check | names [dir...] | apply <dir>..."); process.exit(2); }
}
