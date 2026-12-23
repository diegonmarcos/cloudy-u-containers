// Contract test for the #1875 shadow hook: only read-only commands replay, a divergence is
// reported, errors never throw, and with no URL nothing is sent. Mutation checks at the end.
import assert from "node:assert/strict";
import { SUMMARY_EVERY, execdToken, isShadowSafe, shadowDiff, shadowSsh, shadowStats, shadowSummary, summaryLine, type ShadowResult } from "./code/shared/libs/execd-shadow.ts";

const ok = (stdout = ""): ShadowResult => ({ stdout, stderr: "", exitCode: 0, ok: true, timedOut: false });

for (const c of ["echo ok", "docker ps", "docker ps -a", 'docker ps --format "{{.Names}}"', "docker info", "docker inspect caddy", "uptime", "hostname"]) {
  assert.ok(isShadowSafe(c), `should replay: ${c}`);
}
for (const c of ["docker restart caddy", "docker stop x", "docker ps; docker rm x", "docker ps && id", "echo ok; id", "docker exec c sh -c 'x'",
  "docker inspect a b", "docker inspect `id`", "rm -rf /", "docker compose up -d", "docker ps | sh", 'docker ps --format "$(id)"', "sudo reboot"]) {
  assert.ok(!isShadowSafe(c), `must NOT replay: ${c}`);
}

assert.deepEqual(shadowDiff("echo ok", ok("ok\n"), ok("ok\n")), []);
assert.deepEqual(shadowDiff("docker ps", ok("a"), ok("b")), [], "volatile stdout is not compared");
assert.ok(shadowDiff("echo ok", ok("ok\n"), ok("no\n")).includes("stdout differs"));
assert.ok(shadowDiff("echo ok", ok(), { ...ok(), ok: false, exitCode: 255 }).length >= 2);

const logs: string[] = [];
const calls: string[] = [];
const fakeFetch = (res: ShadowResult | Error | number) => async (url: string, init: { body: string }) => {
  calls.push(url + " " + init.body);
  if (res instanceof Error) throw res;
  if (typeof res === "number") return { ok: false, status: res, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => res };
};
const opts = (f: ReturnType<typeof fakeFetch>) => ({ url: "http://127.0.0.1:4187", token: "t", fetch: f as never, log: (l: string) => logs.push(l) });

await shadowSsh("oci-apps", "echo ok", 1000, ok("ok\n"), opts(fakeFetch(ok("ok\n"))));
assert.match(logs.at(-1)!, /MATCH oci-apps/);
await shadowSsh("oci-apps", "echo ok", 1000, ok("ok\n"), opts(fakeFetch(ok("DIFFERENT"))));
assert.match(logs.at(-1)!, /MISMATCH.*stdout differs/);
await shadowSsh("oci-apps", "echo ok", 1000, ok("ok\n"), opts(fakeFetch(new Error("ECONNREFUSED"))));
assert.match(logs.at(-1)!, /ERROR.*ECONNREFUSED/);
await shadowSsh("oci-apps", "echo ok", 1000, ok("ok\n"), opts(fakeFetch(503)));
assert.match(logs.at(-1)!, /ERROR.*HTTP 503/);
const n = calls.length;
await shadowSsh("oci-apps", "docker restart caddy", 1000, ok(), opts(fakeFetch(ok())));
assert.equal(calls.length, n, "a mutating command must never be replayed");
delete process.env.C3_EXECD_URL;
await shadowSsh("oci-apps", "echo ok", 1000, ok("ok\n"), { fetch: fakeFetch(ok("ok\n")) as never, log: (l) => logs.push(l) });
assert.equal(calls.length, n, "no URL, no replay");
assert.deepEqual(shadowStats, { replayed: 4, match: 1, mismatch: 1, error: 2 });
assert.ok(!logs.some((l) => l.includes("SUMMARY")), "no summary line before SUMMARY_EVERY completed replays");
assert.deepEqual({ ...shadowSummary(), since: "", last_fail_at: "" }, { since: "", replayed: 4, match: 1, mismatch: 1, error: 2, completed: 4, last_fail_at: "" });
assert.match(shadowSummary().last_fail_at!, /^\d{4}-\d\d-\d\dT/);
assert.match(shadowSummary().since, /^\d{4}-\d\d-\d\dT/);
for (let i = 4; i < SUMMARY_EVERY; i++) await shadowSsh("oci-apps", "echo ok", 1000, ok("ok\n"), opts(fakeFetch(ok("ok\n"))));
assert.equal(logs.filter((l) => l.includes("SUMMARY")).length, 1, "exactly one summary line at the SUMMARY_EVERY-th completed replay");
assert.equal(logs.at(-1), summaryLine());
assert.match(logs.at(-1)!, /replayed=25 match=22 mismatch=1 error=2$/);
assert.ok(!/command|alias|oci-apps/.test(JSON.stringify(shadowSummary())), "the tally carries counts only");
assert.match(calls[0], /\/v1\/ssh \{"alias":"oci-apps","command":"echo ok","timeout_ms":1000\}/);

assert.equal(execdToken({ C3_EXECD_TOKEN: " t1 " }), "t1");
assert.equal(execdToken({ C3_EXECD_TOKEN_FILE: "/x" }, () => "filetok\n"), "filetok");
assert.equal(execdToken({ C3_EXECD_TOKEN_FILE: "/x" }, () => { throw new Error("ENOENT"); }), "");
assert.equal(execdToken({}), "");
assert.equal(execdToken({ C3_EXECD_TOKEN: "env", C3_EXECD_TOKEN_FILE: "/x" }, () => "file"), "env", "env wins over file");

// /health carries the tally only when the sidecar is wired (health.ts imports .js paths, so it is checked as source).
const healthSrc = (await import("node:fs")).readFileSync(new URL("./code/shared/libs/health.ts", import.meta.url), "utf8");
assert.match(healthSrc, /process\.env\.C3_EXECD_URL\s*\?\s*\{[^}]*execdShadow: shadowSummary\(\)[^}]*\}\s*:\s*\{ status: "ok", version: "3\.0\.0" \}/);

// The tally survives a restart: every run below is its own node process on one state file.
const { execFileSync } = await import("node:child_process");
const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const state = join(mkdtempSync(join(tmpdir(), "execd-shadow-")), "state.json");
const run = (side: string) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
  const m = await import(${JSON.stringify(new URL("./code/shared/libs/execd-shadow.ts", import.meta.url).href)});
  const legacy = { stdout: "ok", stderr: "", exitCode: 0, ok: true, timedOut: false };
  ${side ? `await m.shadowSsh("a", "echo ok", 1000, legacy, { url: "u", token: "t", log: () => {}, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ...legacy, stdout: ${JSON.stringify(side)} }) }) });` : ""}
  console.log(JSON.stringify(m.shadowSummary()));
`], { env: { ...process.env, C3_EXECD_SHADOW_STATE: state }, encoding: "utf8" }));
run("ok");
const before = run("different");
writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), since: "2026-01-01T00:00:00.000Z" }));
const after = run("");
assert.deepEqual(after, { since: "2026-01-01T00:00:00.000Z", replayed: 2, match: 1, mismatch: 1, error: 0, completed: 2, last_fail_at: before.last_fail_at });
assert.match(after.last_fail_at, /^\d{4}-/);
assert.match(readFileSync(new URL("./compose.nix", import.meta.url), "utf8"), /C3_EXECD_SHADOW_STATE = "\/app\/data\/[^"]+"[\s\S]*"c3_data:\/app\/data"/, "the state file sits on the declared data volume");

// Mutation proof: a gate that admits mutating commands is caught by the lists above.
const mutantSafe = (c: string) => /^docker /.test(c);
assert.ok(mutantSafe("docker restart caddy") && !isShadowSafe("docker restart caddy"), "the real gate must differ from the loose mutant");
console.log("execd-shadow: all assertions passed");
