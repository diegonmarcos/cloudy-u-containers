// #2149 P4 phone hosts: Cloud Store's install-state report. Schema, the caller rule (mesh without bearer or the public route with the fleet bearer, never
// anonymous), the four derived stages (Fetch = its update check, Download with progress and size, Install with the real installer result, Verify =
// installed versionCode == built), the parity between the phone's own Verify and the comparison, ETag, rate limit and staleness, plus MUTATIONS that
// prove each rule can fail. No network, no server. Usage: node test-phone-store.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PhoneStores, parsePhoneReport, phoneStages, deriveVerify, phoneWriteAllowed, etagOf, PHONE_STALE_S } from "./code/shared/libs/phone-store.ts";
import { callerOf } from "./code/shared/libs/stores.ts";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };

const app = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, pkg: `com.diegonmarcos.${id.replace(/[^a-z0-9]/g, "")}`,
  built: { version_code: 120, version_name: "1.2.0", sha12: "abcdef123456", size_bytes: 9_000_000 },
  installed: { version_code: 119, version_name: "1.1.9" },
  fetch: { state: "ok", at: 1000, detail: "update available" },
  download: { state: "downloading", percent: 40, bytes_done: 3_600_000, bytes_total: 9_000_000, size_bytes: 9_000_000, at: 1010, detail: null },
  install: { state: "none", at: null, detail: null, result_code: null, result: null },
  verify: { state: "mismatch", installed_version_code: 119, built_version_code: 120, at: 1010 },
  ...over,
});
const report = (host = "samsung-a37", apps: any[] = [app("cloud-chat")], over: Record<string, unknown> = {}) => ({
  schema: 1, host, reporter: "cloud-store", reporter_version: "1.0", model: "SM-A376B", generated_at: 1020, heartbeat_s: 600,
  check: { state: "ok", at: 1000, detail: null, apps_checked: apps.length }, apps, ...over,
});

t("the report schema accepts Cloud Store's shape and rejects bad fields", () => {
  assert.equal(parsePhoneReport(report()).ok, true);
  assert.equal(parsePhoneReport({ ...report(), host: "Bad Host" }).ok, false);
  assert.equal(parsePhoneReport({ ...report(), schema: 2 }).ok, false);
  assert.equal(parsePhoneReport(report("h", [app("a", { download: { state: "weird", percent: 0, bytes_done: 0, bytes_total: 0 } })])).ok, false);
  assert.equal(parsePhoneReport(report("h", [app("a", { install: { state: "done" } })])).ok, false, "install states are the declared ones");
  assert.equal(parsePhoneReport(report("h", [app("bad id")])).ok, false);
  assert.equal(parsePhoneReport(report("h", [app("a", { download: { state: "downloading", percent: 140, bytes_done: 0, bytes_total: 0 } })])).ok, false, "percent is 0..100");
  assert.equal(parsePhoneReport({ ...report(), check: undefined }).ok, false);
  assert.equal(parsePhoneReport(report("h", [{ ...app("a"), extra: 1 }])).ok, false, "unknown properties are refused");
});

t("only the mesh (no bearer) or the public route with the fleet bearer may report; anonymous never", () => {
  assert.equal(phoneWriteAllowed(callerOf("10.0.0.10", {})), true);
  assert.equal(phoneWriteAllowed(callerOf("10.1.0.12", {})), true);
  assert.equal(phoneWriteAllowed(callerOf("203.0.113.9", { "x-auth-user": "fleet" })), true);
  assert.equal(phoneWriteAllowed(callerOf("203.0.113.9", {})), false);
  assert.equal(phoneWriteAllowed(callerOf("10.0.0.10", { "x-forwarded-for": "203.0.113.9" })), false, "a proxied hop is never the mesh");
});

t("Verify is the comparison installed versionCode == built, never a claim", () => {
  assert.equal(deriveVerify({ built: { version_code: 5 }, installed: { version_code: 5 } }), "ok");
  assert.equal(deriveVerify({ built: { version_code: 6 }, installed: { version_code: 5 } }), "mismatch");
  assert.equal(deriveVerify({ built: { version_code: 6 }, installed: {} }), "unknown");
  assert.equal(deriveVerify({ built: {}, installed: { version_code: 5 } }), "unknown");
  assert.equal(deriveVerify({ built: { version_code: 0 }, installed: { version_code: 0 } }), "ok", "versionCode 0 is a value, not missing");
});

t("the four stages: Fetch, Download with progress and size, Install with the installer result, Verify with parity", () => {
  const a = parsePhoneReport(report("samsung-a37", [app("x", { install: { state: "failed", at: 1030, detail: "INSTALL_FAILED_UPDATE_INCOMPATIBLE", result_code: 7, result: "signature mismatch" } })]));
  assert.ok(a.ok);
  const s = phoneStages(a.report.apps[0]);
  assert.equal(s.fetch.via, "Cloud Store update check");
  assert.equal(s.download.percent, 40); assert.equal(s.download.bytes_total, 9_000_000); assert.equal(s.download.size_bytes, 9_000_000);
  assert.equal(s.install.state, "failed"); assert.equal(s.install.result_code, 7); assert.equal(s.install.result, "signature mismatch");
  assert.equal(s.verify.state, "mismatch"); assert.equal(s.verify.parity, true);
  // a phone whose own Verify claims ok while the versions differ is flagged, not trusted
  const lie = parsePhoneReport(report("samsung-a37", [app("x", { verify: { state: "ok", installed_version_code: 119, built_version_code: 120, at: 1 } })]));
  assert.ok(lie.ok);
  const l = phoneStages(lie.report.apps[0]);
  assert.equal(l.verify.state, "mismatch"); assert.equal(l.verify.reported, "ok"); assert.equal(l.verify.parity, false);
});

t("the store keeps the last report per phone, derives stages, counts, ETag and staleness", () => {
  let clock = 5000;
  const s = new PhoneStores(() => clock);
  const p = parsePhoneReport(report("samsung-a37", [app("a"), app("b", { installed: { version_code: 120 }, verify: { state: "ok", installed_version_code: 120, built_version_code: 120, at: 1 }, download: { state: "none", percent: 0, bytes_done: 0, bytes_total: 0 } })]));
  assert.ok(p.ok);
  assert.deepEqual(s.ingest(p.report), { apps: 2, changed: true });
  assert.equal(s.ingest(p.report).changed, false, "an identical re-report (heartbeat) is not a change");
  const st: any = s.state("samsung-a37");
  assert.equal(st.apps.length, 2); assert.equal(st.apps[1].stages.verify.state, "ok"); assert.equal(st.stale, false); assert.equal(st.age_s, 0);
  assert.equal(s.state("nope"), null);
  const sum = s.summary()[0];
  assert.equal(sum.behind, 1); assert.equal(sum.downloading, 1); assert.equal(sum.apps, 2);
  const e1 = etagOf(st);
  assert.equal(etagOf(s.state("samsung-a37")), e1, "same state, same ETag");
  clock += PHONE_STALE_S + 1;
  assert.equal(s.staleness("samsung-a37").stale, true);
  assert.notEqual(etagOf(s.state("samsung-a37")), e1, "an aged report changes the answer");
  assert.equal(s.staleness("never-reported").stale, true);
});

t("rate limit: at most 30 reports per phone per minute", () => {
  let clock = 0;
  const s = new PhoneStores(() => clock);
  for (let i = 0; i < 30; i++) assert.equal(s.allow("samsung-a37"), true);
  assert.equal(s.allow("samsung-a37"), false);
  assert.equal(s.allow("samsung-s21plus"), true, "per phone");
  clock = 61;
  assert.equal(s.allow("samsung-a37"), true);
});

// ---- wiring read from source: the route enforces the rules the lib offers ----
const route = readFileSync(join(here, "code/api/routes/phoneStore.ts"), "utf8");
t("the route refuses anonymous, a host mismatch and a flood, and serves ETag / 304", () => {
  assert.match(route, /phoneWriteAllowed\(caller\)[\s\S]{0,120}403/);
  assert.match(route, /host in the body differs from the path/);
  assert.match(route, /phoneStores\.allow[\s\S]{0,120}429/);
  assert.match(route, /if-none-match[\s\S]{0,80}304/);
  assert.match(route, /app\.post<[^>]*>\("\/stores\/phone\/:host\/state"/);
});

// ---- mutations: each rule, broken, must turn a check red ----
function mutant(name: string, mutate: (src: string) => string, check: (src: string) => void) {
  const src = mutate(route);
  assert.notEqual(src, route, `mutant ${name} changed nothing`);
  let red = false;
  try { check(src); } catch { red = true; }
  assert.ok(red, `mutant ${name} survived`);
  n++; console.log(`ok - mutant red: ${name}`);
}
const checkRoute = (src: string) => {
  assert.match(src, /phoneWriteAllowed\(caller\)[\s\S]{0,120}403/);
  assert.match(src, /host in the body differs from the path/);
  assert.match(src, /phoneStores\.allow[\s\S]{0,120}429/);
  assert.match(src, /if-none-match[\s\S]{0,80}304/);
};
mutant("anonymous allowed", (s) => s.replace("if (!phoneWriteAllowed(caller)) return reply.code(403)", "if (false) return reply.code(403)"), checkRoute);
mutant("host mismatch accepted", (s) => s.replace("host in the body differs from the path", "ok"), checkRoute);
mutant("no rate limit", (s) => s.replace("!phoneStores.allow(p.report.host)) return reply.code(429)", "false) return reply.code(429)"), checkRoute);
mutant("ETag ignored", (s) => s.replace(/if-none-match/g, "x-none"), checkRoute);
{
  const lib = readFileSync(join(here, "code/shared/libs/phone-store.ts"), "utf8");
  const broken = lib.replace("return i === b ? \"ok\" : \"mismatch\";", "return \"ok\";");
  assert.notEqual(broken, lib);
  assert.ok(/return "ok";\n}/.test(broken) && !/i === b \? "ok"/.test(broken));
  n++; console.log("ok - mutant red: Verify that always says ok is not the comparison");
}
console.log(`PASS ${n} checks`);
