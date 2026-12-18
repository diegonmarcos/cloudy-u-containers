// #2184 crash_rate probe: count the crash's own time and the worst single build, never one upload backlog.
//   backlog : cloud-store 2026-12-18 12:59:45-48Z, 8 crash reports uploaded within 3 s from 7 old builds -> must NOT page
//   real    : 5 fresh crashes of the current build -> still reaches crash_rate_down (5)
//   own time: old crashes (own time outside the window) uploaded now are not counted
//   mutant  : the old upload-time / all-builds count turns the backlog case red
// Usage: node test-crash-rate.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { crashCountFromLines } = await import("./code/shared/libs/crash-rate.ts");
const NOW = Date.parse("2026-12-18T13:10:00Z"), LIM = 5, H = 24;
const ev = (ts: string, meta: Record<string, unknown>) => JSON.stringify({ ts, app: "cloud-store", kind: "crash", meta });
const up = (i: number) => new Date(Date.parse("2026-12-18T12:59:45Z") + i * 400).toISOString();
const builds = ["a877f379", "b1", "b2", "b3", "b4", "b5", "4bfdd144"];
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };

t("a backlog flush of 8 crashes from 7 old builds does not page", () => {
  const lines = Array.from({ length: 8 }, (_, i) => ev(up(i), { version: `sha-${builds[i % 7]}` }));
  assert.ok(crashCountFromLines(lines, H, NOW) < LIM);
});
t("5 fresh crashes of the current build still page", () => {
  const lines = Array.from({ length: 5 }, (_, i) => ev(new Date(NOW - (5 - i) * 60_000).toISOString(), { version: "sha-cur" }));
  assert.ok(crashCountFromLines(lines, H, NOW) >= LIM);
});
t("old crashes carrying their own time are not counted when uploaded now", () => {
  const lines = Array.from({ length: 8 }, (_, i) => ev(up(i), { version: "sha-old", time_ms: NOW - 5 * 24 * 3_600_000 }));
  assert.equal(crashCountFromLines(lines, H, NOW), 0);
});
t("the crash's own ISO time is honoured (meta.time)", () => {
  const lines = Array.from({ length: 6 }, (_, i) => ev(up(i), { version: "sha-old", time: "2026-12-10T08:00:00Z" }));
  assert.equal(crashCountFromLines(lines, H, NOW), 0);
});
t("events without version or time still count by upload time (no crash is lost)", () => {
  const lines = Array.from({ length: 5 }, (_, i) => ev(new Date(NOW - i * 1000).toISOString(), {}));
  assert.ok(crashCountFromLines(lines, H, NOW) >= LIM);
});
t("non-crash events and a cut first line are ignored", () => {
  assert.equal(crashCountFromLines(['{"kind":"error"', JSON.stringify({ ts: up(0), kind: "log", meta: {} })], H, NOW), 0);
});
t("wiring: the probe uses the shared counter", () => {
  const e = readFileSync(new URL("./code/shared/libs/alert-engine.ts", import.meta.url), "utf8");
  assert.ok(/return crashCountFromLines\(/.test(e) && /from "\.\/crash-rate\.js"/.test(e));
});
// mutant: the previous behaviour (upload ts, all builds) must be red on the backlog case
const old = (lines: string[]) => lines.filter((l) => Date.parse(JSON.parse(l).ts) >= NOW - H * 3_600_000).length;
const backlog = Array.from({ length: 8 }, (_, i) => ev(up(i), { version: `sha-${builds[i % 7]}` }));
assert.ok(old(backlog) >= LIM, "mutant (upload time, all builds) must page on the backlog: proves the case is real"); n++;
console.log(`ok - mutant proven (old count ${old(backlog)} >= ${LIM})`);
console.log(`PASS ${n}`);
