// #1977 fleet per-phase timings: the poller times every phase of its tick and each VM's probe; GET /v2/health/phases
// summarises the last ticks. Pure module on fixtures, wiring read from source, mutants must fail. No network, no server.
// Usage: node test-tick-phases.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let n = 0;
const t = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log(`ok - ${name}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const LIB = "./code/shared/libs/tick-phases.ts";

async function suite(m: typeof import("./code/shared/libs/tick-phases.ts"), quiet = false): Promise<number> {
  let fails = 0;
  const c = async (name: string, fn: () => void | Promise<void>) => {
    try { await fn(); if (!quiet) { n++; console.log(`ok - ${name}`); } } catch (e) { fails++; if (!quiet) throw e; }
  };
  let clock = 1000;
  const now = () => clock;
  await c("timePhase records the phase duration and returns the value", async () => {
    const tt = { tick: 1, started: "", total_ms: 0, phases: {}, vms: {} } as import("./code/shared/libs/tick-phases.ts").TickTiming;
    const v = await m.timePhase(tt, "sample", async () => { clock += 250; return 42; }, now);
    assert.equal(v, 42); assert.equal(tt.phases.sample, 250);
  });
  await c("a phase that throws is still timed and the error propagates", async () => {
    const tt = { tick: 1, started: "", total_ms: 0, phases: {}, vms: {} } as import("./code/shared/libs/tick-phases.ts").TickTiming;
    await assert.rejects(m.timePhase(tt, "alerts", () => { clock += 30; throw new Error("boom"); }, now), /boom/);
    assert.equal(tt.phases.alerts, 30);
  });
  await c("the ring keeps the last N ticks, newest first", () => {
    const r = new m.TickRing(3);
    for (let i = 1; i <= 5; i++) r.push({ tick: i, started: "", total_ms: i, phases: {}, vms: {} });
    assert.deepEqual(r.list().map((x) => x.tick), [5, 4, 3]);
    assert.deepEqual(r.list(2).map((x) => x.tick), [5, 4]);
    assert.equal(r.list(10).length, 3, "never more than the capacity is kept");
  });
  await c("summary: per phase, per VM and total with last/p50/p95/max (nearest rank)", () => {
    const ticks = [10, 20, 30, 40, 100].map((v, i) => ({ tick: i, started: "", total_ms: v * 2, phases: { sample: v, alerts: 1 }, vms: i % 2 ? { a: v } : { a: v, b: 5 } })).reverse();
    const s = m.phaseSummary(ticks);
    assert.deepEqual(s.phases.sample, { count: 5, last: 100, p50: 30, p95: 100, max: 100 });
    assert.equal(s.phases.alerts.count, 5);
    assert.equal(s.vms.b.count, 3); assert.equal(s.vms.a.max, 100);
    assert.deepEqual(s.total, { count: 5, last: 200, p50: 60, p95: 200, max: 200 });
    assert.deepEqual(Object.keys(s.phases), ["alerts", "sample"]);
  });
  await c("no ticks -> total null, empty maps", () => {
    assert.deepEqual(m.phaseSummary([]), { total: null, phases: {}, vms: {} });
  });
  return fails;
}

await suite(await import(LIB));

const poller = src("./code/shared/libs/poller.ts");
await t("every tick phase is timed and the timing is kept even when the tick fails", () => {
  for (const p of ["sample", "broadcast", "rollup", "alerts", "incidents"]) assert.match(poller, new RegExp(`timePhase\\(timing, "${p}"`));
  assert.match(poller, /timing\.vms\[v\.vm\] = v\.latency_ms/);
  assert.match(poller, /finally \{\n\s+timing\.total_ms = Date\.now\(\) - t0;\n\s+_tickTimings\.push\(timing\);/);
});
const obs = src("./code/api/routes/observability.ts");
await t("GET /v2/health/phases serves the summary and the last ticks", () => {
  assert.match(obs, /app\.get\("\/v2\/health\/phases"/);
  assert.match(obs, /const ticks = getTickTimings\(/);
  assert.match(obs, /return \{ count: ticks\.length, summary: phaseSummary\(ticks\), ticks \}/);
});

const lib = src(LIB);
const mutants: Record<string, string> = {
  "not timed on throw": lib.replace("  try {\n    return await fn();\n  } finally {\n    t.phases[name] = now() - t0;\n  }", "  const v = await fn();\n  t.phases[name] = now() - t0;\n  return v;"),
  "ring oldest first": lib.replace(".slice(-Math.max(0, limit)).reverse()", ".slice(0, limit)"),
  "ring unbounded": lib.replace("if (this.buf.length > this.capacity)", "if (false)"),
  "p95 is the max of a wrong rank": lib.replace("Math.ceil((p / 100) * sorted.length) - 1", "Math.floor((p / 100) * (sorted.length - 1))"),
  "last is the oldest": lib.replace("last: valuesNewestFirst[0]", "last: valuesNewestFirst[valuesNewestFirst.length - 1]"),
};
const dir = mkdtempSync(join(tmpdir(), "tick-phases-"));
for (const [name, body] of Object.entries(mutants)) {
  assert.notEqual(body, lib, `mutant '${name}' did not apply`);
  const f = join(dir, `${name.replace(/\W+/g, "-")}.ts`);
  writeFileSync(f, body);
  const fails = await suite(await import(f), true);
  assert.ok(fails > 0, `mutant '${name}' survived`);
  n++; console.log(`ok - mutant '${name}' killed`);
}
console.log(`PASS ${n} checks`);
