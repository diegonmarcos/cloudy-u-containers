// Build step of src/Dockerfile (#2483). Upstream's node_modules is a pnpm virtual store holding the dependencies of
// every workspace project, including devDependencies and extensions the image does not ship. Kept: every store
// entry reachable by symlinks from a shipped package. Also removed: qa/ and docs/ except the workspace templates
// the agent copies at first start. Fails when a declared dependency that resolved before no longer resolves.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const root = realpathSync(process.argv[2] || "/app");
const store = join(root, "node_modules", ".pnpm");
const list = (d) => { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } };

// every package directory outside node_modules, three levels down (root, extensions/*, dist/extensions/*, packages/*)
const projects = [];
const walk = (d, depth) => {
  if (existsSync(join(d, "package.json"))) projects.push(d);
  if (depth) for (const e of list(d)) if (e.isDirectory() && e.name !== "node_modules") walk(join(d, e.name), depth - 1);
};
walk(root, 3);

const links = (nm) => list(nm).flatMap((e) => {
  const p = join(nm, e.name);
  if (e.name.startsWith("@") && e.isDirectory()) return links(p);
  return e.isSymbolicLink() ? [p] : [];
});
const target = (p) => { try { return realpathSync(p); } catch { return null; } };

const keep = new Set(), seen = new Set();
const queue = projects.map((p) => join(p, "node_modules"));
while (queue.length) {
  const nm = queue.pop();
  if (seen.has(nm)) continue;
  seen.add(nm);
  for (const l of links(nm)) {
    const t = target(l);
    if (!t) continue;
    if (t.startsWith(store + "/")) {
      const entry = t.slice(store.length + 1).split("/")[0];
      keep.add(entry);
      queue.push(join(store, entry, "node_modules"));
    } else queue.push(join(t, "node_modules"));
  }
}

const resolves = (from, dep) => {
  for (let d = from; ; d = dirname(d)) {
    if (existsSync(join(d, "node_modules", dep, "package.json"))) return true;
    if (d === dirname(d)) return false;
  }
};
const declared = () => projects.concat([...keep].flatMap((e) => {
  const nm = join(store, e, "node_modules");
  return list(nm).flatMap((x) => (x.name.startsWith("@") ? list(join(nm, x.name)).map((y) => join(nm, x.name, y.name)) : [join(nm, x.name)]))
    .filter((p) => lstatSync(p).isDirectory());
})).flatMap((p) => {
  let j; try { j = JSON.parse(readFileSync(join(p, "package.json"), "utf8")); } catch { return []; }
  return Object.keys(j.dependencies || {}).filter((d) => resolves(p, d)).map((d) => `${p} -> ${d}`);
});

const before = declared();
let removed = 0;
for (const e of list(store)) if (e.isDirectory() && e.name !== "node_modules" && !keep.has(e.name)) { rmSync(join(store, e.name), { recursive: true, force: true }); removed++; }
for (const nm of [join(store, "node_modules"), join(root, "node_modules", ".bin")]) for (const l of links(nm)) if (!target(l)) rmSync(l);

rmSync(join(root, "qa"), { recursive: true, force: true });
const docs = join(root, "docs");
for (const e of list(docs)) if (e.name !== "reference") rmSync(join(docs, e.name), { recursive: true, force: true });
for (const e of list(join(docs, "reference"))) if (e.name !== "templates") rmSync(join(docs, "reference", e.name), { recursive: true, force: true });

const after = new Set(declared());
const lost = before.filter((x) => !after.has(x));
if (lost.length) { console.error(`lost dependencies:\n${lost.join("\n")}`); process.exit(1); }
console.log(`kept ${keep.size} store entries, removed ${removed}, ${before.length} declared dependencies still resolve`);
