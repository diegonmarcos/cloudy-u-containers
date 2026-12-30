#!/usr/bin/env node
// #2485 generated-name guard with mutants, and the resolution of every old and new name.
import assert from "node:assert/strict";
import { check, containersOf, hostNetwork, idOf, load } from "./container-names.mjs";

const real = load();
assert.deepEqual(check(real), []);

// Resolution: every container's new name is its docker name; its old name stays a docker alias (checked against
// src/compose.nix) and the config identity (build-<old>.json and <old>.mesh names). No two containers answer one name.
const all = containersOf(real.services);
const answers = new Map();
for (const { c, nix } of all) {
  for (const n of new Set([c.container_name, idOf(c)])) {
    assert.ok(!answers.has(n), `two containers answer ${n}`);
    answers.set(n, c.container_name);
  }
  if (c.old_name && !hostNetwork(nix)) assert.match(nix, /networks\.[\w-]+\.aliases|aliases\s*=/, `${c.old_name} has no alias`);
}
for (const { c } of all) assert.equal(answers.get(idOf(c)), c.container_name, `${idOf(c)} does not resolve`);
const renamed = all.filter((x) => x.c.old_name);
assert.ok(renamed.length, "no renamed container");

const mutant = (what, fn) => {
  const d = structuredClone(real);
  const target = containersOf(d.services).find((x) => x.c.old_name && !hostNetwork(x.nix));
  fn(target, d);
  assert.notDeepEqual(check(d), [], `mutant not caught: ${what}`);
};
const svc = (d, t) => d.services.find((s) => s.dir === t.dir);
mutant("hand-typed name", (t) => { t.c.container_name = "my-grist"; delete t.c.short_name; delete t.c.old_name; });
mutant("wrong segment", (t) => { t.c.container_name = t.c.container_name.replace(/^[^_]+/, "Infra"); });
mutant("name not following a category move", (t, d) => { d.tree.containers.leaf[t.c.old_name] = "agi"; });
mutant("missing alias", (t, d) => { svc(d, t).nix = svc(d, t).nix.replace(/aliases = [^\n]*\n/, ""); });
mutant("missing old_name", (t) => { delete t.c.old_name; });
mutant("old name claimed twice", (t, d) => { d.services.push({ dir: "x", b: { containers: { app: { container_name: t.c.old_name } } }, nix: "" }); d.rules.pending.push(t.c.old_name); });
mutant("disk budget still declares the old name", (t, d) => {
  for (const v of Object.values(d.disk.vms)) { const e = v.services?.[t.dir]; if (e) e.containers = e.containers.map((n) => (n === t.c.container_name ? t.c.old_name : n)); }
});
mutant("disk budget lost the old name", (t, d) => { for (const v of Object.values(d.disk.vms)) delete v.services?.[t.dir]?.old_names; });
mutant("a networked container cannot claim the host-network exemption", (t, d) => { svc(d, t).nix = svc(d, t).nix.replace(/aliases = [^\n]*\n/, 'network_mode = "host";\n      networks = [ "default" ];\n'); });
mutant("pending does not shrink", (t, d) => { d.rules.pending.push(t.c.old_name); });
console.log(`test-container-names: OK (${renamed.length} renamed, ${real.rules.pending.length} pending, ${answers.size} names resolve)`);
