// #1977 incident store: the poller opens one incident per outage (VM unreachable, alert rule breached), touches it while
// it keeps failing and resolves it on the first good observation; /v2/incidents serves it, operators open/resolve by hand.
// Pure decision module on fixtures, wiring read from source, mutants must fail. No network, no server, no sqlite.
// Usage: node test-incidents.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Incident } from "./code/shared/libs/incidents.ts";

let n = 0;
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const LIB = "./code/shared/libs/incidents.ts";
const T0 = "2026-12-12T10:00:00.000Z";
const inc = (id: number, kind: string, target: string, status: "open" | "resolved" = "open", opened_at = T0, resolved_at: string | null = null): Incident =>
  ({ id, kind, target, severity: "critical", title: `${kind}: ${target}`, detail: null, source: "poller", status, opened_at, last_seen: opened_at, resolved_at, occurrences: 1 });

async function suite(m: typeof import("./code/shared/libs/incidents.ts"), quiet = false): Promise<number> {
  let fails = 0;
  const c = (name: string, fn: () => void) => {
    try { fn(); if (!quiet) { n++; console.log(`ok - ${name}`); } } catch (e) { fails++; if (!quiet) throw e; }
  };
  const NOW = "2026-12-12T11:00:00.000Z";
  c("a failing target with no open incident opens one, with the observation's severity, title, detail and source", () => {
    const p = m.reconcile([], [{ kind: "vm-unreachable", target: "oci-apps", failing: true, severity: "critical", title: "VM unreachable: oci-apps", detail: "timeout" }], NOW);
    assert.deepEqual(p.open, [{ kind: "vm-unreachable", target: "oci-apps", severity: "critical", title: "VM unreachable: oci-apps", detail: "timeout", source: "poller", opened_at: NOW }]);
    assert.deepEqual(p.touch, []); assert.deepEqual(p.resolve, []);
  });
  c("still failing -> the open incident is touched, never a second one", () => {
    const p = m.reconcile([inc(7, "vm-unreachable", "oci-apps")], [{ kind: "vm-unreachable", target: "oci-apps", failing: true, detail: "again" }], NOW);
    assert.deepEqual(p.open, []); assert.deepEqual(p.touch, [{ id: 7, detail: "again" }]);
  });
  c("the first good observation resolves it", () => {
    const p = m.reconcile([inc(7, "vm-unreachable", "oci-apps")], [{ kind: "vm-unreachable", target: "oci-apps", failing: false }], NOW);
    assert.deepEqual(p.resolve, [7]); assert.deepEqual(p.open, []);
  });
  c("an unobserved target (VM not probed, manual incident) is left alone", () => {
    const p = m.reconcile([inc(7, "vm-unreachable", "oci-apps"), inc(8, "manual", "mail")], [{ kind: "vm-unreachable", target: "gcp-proxy", failing: false }], NOW);
    assert.deepEqual(p, { open: [], touch: [], resolve: [] });
  });
  c("identity is kind + target: the same target under another kind is a different incident", () => {
    const p = m.reconcile([inc(7, "vm-unreachable", "oci-apps")], [{ kind: "alert", target: "oci-apps", failing: true }], NOW);
    assert.equal(p.open.length, 1); assert.deepEqual(p.touch, []);
  });
  c("a resolved incident never blocks a new one", () => {
    const p = m.reconcile([inc(7, "vm-unreachable", "oci-apps", "resolved")], [{ kind: "vm-unreachable", target: "oci-apps", failing: true }], NOW);
    assert.equal(p.open.length, 1); assert.deepEqual(p.resolve, []);
  });
  c("a duplicate observation in one tick counts once", () => {
    const o = { kind: "alert", target: "r @ x", failing: true };
    assert.equal(m.reconcile([], [o, o], NOW).open.length, 1);
  });
  c("defaults: severity warning, title kind: target, source poller", () => {
    const [o] = m.reconcile([], [{ kind: "alert", target: "r @ x", failing: true }], NOW).open;
    assert.equal(o.severity, "warning"); assert.equal(o.title, "alert: r @ x"); assert.equal(o.source, "poller"); assert.equal(o.detail, null);
  });
  c("sort: open first, newest first within each status; duration runs to now while open", () => {
    const rows = m.sortIncidents([inc(1, "a", "x", "resolved", "2026-12-12T09:00:00Z", "2026-12-12T09:30:00Z"), inc(2, "a", "y", "open", "2026-12-12T08:00:00Z"), inc(3, "a", "z", "open", "2026-12-12T10:00:00Z")]);
    assert.deepEqual(rows.map((r) => r.id), [3, 2, 1]);
    assert.equal(m.durationS(rows[2], Date.parse(NOW)), 1800);
    assert.equal(m.durationS(rows[0], Date.parse(NOW)), 3600);
  });
  return fails;
}

await suite(await import(LIB));

const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
const poller = src("./code/shared/libs/poller.ts");
t("the poller feeds every tick's VM probes and alert-rule evaluations into the store, a failed write never fails the tick", () => {
  // #2119 the catalogue probes' observations (a down target = one incident) join the VM and alert-rule ones
  assert.match(poller, /safeIncidents\(\[\.\.\.vmObservations\(snap\), \.\.\.alertObs, \.\.\.probeObs\]\)/);
  assert.match(poller, /kind: "vm-unreachable", target: v\.vm, failing: !v\.reachable/);
  assert.match(poller, /kind: "alert", target: `\$\{rule\.name\} @ \$\{rule\.target\}`, failing: breached/);
  assert.match(poller, /applyIncidentPlan\(reconcile\(getIncidents\(\{ status: "open", limit: 100_000 \}\), obs, now\), now\);\n\s+\} catch/);
});
const db = src("./code/shared/libs/db.ts");
t("db: incidents table, open ones survive pruning, an open incident is in every window", () => {
  assert.match(db, /CREATE TABLE IF NOT EXISTS incidents \(/);
  assert.match(db, /DELETE FROM incidents WHERE status = 'resolved' AND resolved_at < \?/);
  assert.match(db, /\(status = 'open' OR opened_at >= \? OR resolved_at >= \?\)/);
  assert.match(db, /UPDATE incidents SET status = 'resolved', resolved_at = \?, last_seen = \? WHERE id = \? AND status = 'open'/);
});
const obs = src("./code/api/routes/observability.ts");
t("routes: GET /v2/incidents, GET /v2/incidents/:id, POST /v2/incidents (validated), POST /v2/incidents/:id/resolve", () => {
  assert.match(obs, /app\.get\("\/v2\/incidents"/);
  assert.match(obs, /app\.get\("\/v2\/incidents\/:id"/);
  assert.match(obs, /app\.post\("\/v2\/incidents"/);
  assert.match(obs, /app\.post\("\/v2\/incidents\/:id\/resolve"/);
  assert.match(obs, /if \(!b\.kind \|\| !b\.target \|\| !b\.title\) return reply\.code\(400\)/);
  assert.match(obs, /SEVERITIES\.includes\(b\.severity as Severity\)/);
});

const lib = src(LIB);
const mutants: Record<string, string> = {
  "never touches": lib.replace("plan.touch.push({ id: cur.id, detail: o.detail ?? cur.detail });", ""),
  "opens duplicates": lib.replace("if (o.failing && !cur) {", "if (o.failing) {"),
  "never resolves": lib.replace("plan.resolve.push(cur.id);", ""),
  "resolves the unobserved": lib.replace("const plan: Plan = { open: [], touch: [], resolve: [] };", "const plan: Plan = { open: [], touch: [], resolve: open.filter((i) => i.status === \"open\").map((i) => i.id) };"),
  "identity by target only": lib.replace("export const incidentKey = (kind: string, target: string) => `${kind}\\u0000${target}`;", "export const incidentKey = (_kind: string, target: string) => target;"),
  "resolved ones still block": lib.replace("open.filter((i) => i.status === \"open\")", "open"),
  "duplicates counted twice": lib.replace("if (seen.has(k)) continue;", ""),
};
const dir = mkdtempSync(join(tmpdir(), "incidents-"));
for (const [name, body] of Object.entries(mutants)) {
  assert.notEqual(body, lib, `mutant '${name}' did not apply`);
  const f = join(dir, `${name.replace(/\W+/g, "-")}.ts`);
  writeFileSync(f, body);
  const fails = await suite(await import(f), true);
  assert.ok(fails > 0, `mutant '${name}' survived`);
  n++; console.log(`ok - mutant '${name}' killed`);
}
console.log(`PASS ${n} checks`);
