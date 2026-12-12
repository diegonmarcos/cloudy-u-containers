// Tester: owner alerts (#2091 P9) — POST /fleet/alert, shared/fleet-alert.ts.
//
// Usage (registered in ../build.json#tests): node test-fleet-alert.ts
//   A  closed set: only a code declared in build.json#fleet_alert.codes passes; unknown, missing and inherited ("constructor") codes are refused
//   B  no free text: the forwarded text is the declared text (+ a validated device id); a device id with spaces, slashes or 41+ chars is refused
//   C  dedupe: the same code+device inside dedupe_s sends once, another device or code sends, and after the window it sends again
//   D  rate limit: rate_per_hour sends, then 429 with a Retry-After that counts down; the window slides
//   E  config: missingParts names every absent piece (never a value); compose.nix passes every declared value; app.ts registers the route
//   F  planted defects: the suite is re-run against copies of fleet-alert.ts with one guard removed each; every copy must fail
// Missing pieces FAIL; this tester never skips.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let failed = 0;
const bj = JSON.parse(readFileSync("../build.json", "utf8"));
const fa = bj.fleet_alert;
assert.ok(fa && fa.codes, "build.json has no fleet_alert block");
const SRC = "./code/shared/fleet-alert.ts";
const codes = Object.keys(fa.codes);
const cfg = (over = {}) => ({ codes: fa.codes, dedupeS: fa.dedupe_s, ratePerHour: fa.rate_per_hour, relayUrl: fa.relay_url, relayToken: "x".repeat(8), ...over });

/** Every behavioural assertion, against module [m]; returns the names that failed. */
function suite(m: any): string[] {
  const bad: string[] = [];
  const t = (name: string, fn: () => void) => { try { fn(); } catch { bad.push(name); } };
  const now = 1_000_000;
  t("A1 a declared code passes", () => assert.equal(new m.AlertGate(cfg()).admit({ code: codes[0] }, now).ok, true));
  t("A2 an unknown code is refused", () => assert.deepEqual(new m.AlertGate(cfg()).admit({ code: "rm_rf" }, now), { ok: false, status: 400, error: "unknown_code" }));
  t("A3 an inherited property name is not a code", () => assert.equal(new m.AlertGate(cfg()).admit({ code: "constructor" }, now).ok, false));
  t("A4 no body is refused", () => assert.equal(new m.AlertGate(cfg()).admit(undefined, now).ok, false));
  t("B1 the forwarded text is the declared one", () => {
    const v = new m.AlertGate(cfg()).admit({ code: codes[0] }, now);
    assert.ok(v.ok && v.text.includes(fa.codes[codes[0]].text));
  });
  t("B2 free text in the body never reaches the text", () => {
    const v = new m.AlertGate(cfg()).admit({ code: codes[0], message: "SECRET-PAYLOAD", detail: "SECRET-PAYLOAD" }, now);
    assert.ok(v.ok && !v.text.includes("SECRET-PAYLOAD"));
  });
  t("B3 a device id with a space, slash or 41 chars is refused", () => {
    for (const d of ["a b", "a/b", "x".repeat(41), 5 as any]) assert.equal(new m.AlertGate(cfg()).admit({ code: codes[0], device: d }, now).ok, false);
  });
  t("B4 a valid device id is shown", () => assert.ok(new m.AlertGate(cfg()).admit({ code: codes[0], device: "galaxy-s21" }, now).text.endsWith("(galaxy-s21)")));
  t("C1 the same code+device inside the window sends once", () => {
    const g = new m.AlertGate(cfg()); assert.equal(g.admit({ code: codes[0], device: "d" }, now).ok, true);
    const v = g.admit({ code: codes[0], device: "d" }, now + 1000); assert.ok(!v.ok && v.deduped === true && v.status === 200);
  });
  t("C2 another device or code still sends", () => {
    const g = new m.AlertGate(cfg()); g.admit({ code: codes[0], device: "d" }, now);
    assert.equal(g.admit({ code: codes[0], device: "e" }, now + 1).ok, true); assert.equal(g.admit({ code: codes[1], device: "d" }, now + 2).ok, true);
  });
  t("C3 after the window it sends again", () => {
    const g = new m.AlertGate(cfg({ ratePerHour: 1000 })); g.admit({ code: codes[0] }, now);
    assert.equal(g.admit({ code: codes[0] }, now + fa.dedupe_s * 1000 + 1).ok, true);
  });
  t("D1 rate_per_hour sends then 429 with Retry-After", () => {
    const g = new m.AlertGate(cfg({ dedupeS: 1, ratePerHour: 3 }));
    for (let i = 0; i < 3; i++) assert.equal(g.admit({ code: codes[0], device: "d" + i }, now + i * 10).ok, true);
    const v = g.admit({ code: codes[0], device: "z" }, now + 100); assert.ok(!v.ok && v.status === 429 && v.retryAfter! > 3000 && v.retryAfter! <= 3600);
  });
  t("D2 the window slides", () => {
    const g = new m.AlertGate(cfg({ dedupeS: 1, ratePerHour: 1 })); g.admit({ code: codes[0], device: "a" }, now);
    assert.equal(g.admit({ code: codes[0], device: "b" }, now + 3_600_001).ok, true);
  });
  t("D3 a refused report does not use the budget", () => {
    const g = new m.AlertGate(cfg({ ratePerHour: 1 })); g.admit({ code: "nope" }, now); g.admit({ code: "nope" }, now);
    assert.equal(g.admit({ code: codes[0] }, now).ok, true);
  });
  t("E1 missingParts names each absent piece", () => {
    assert.deepEqual(m.missingParts(cfg()), []);
    assert.deepEqual(m.missingParts(cfg({ relayToken: "", relayUrl: "", codes: {}, dedupeS: 0, ratePerHour: 0 })).sort(), ["codes", "dedupe_s", "rate_per_hour", "relay_token", "relay_url"]);
  });
  t("E1b #2103 a port-less http relay name (the hub vhost that only redirects) is not a relay address", () => {
    assert.deepEqual(m.missingParts(cfg({ relayUrl: "http://c3bot-relay-http-3119.mesh.diegonmarcos.com/send" })), ["relay_url"]);
    assert.deepEqual(m.missingParts(cfg({ relayUrl: "http://c3bot-relay.mesh.diegonmarcos.com:3119/send" })), []);
  });
  return bad;
}

const real = await import(pathToFileURL(SRC).href);
const base = suite(real);
if (base.length) { failed++; console.error("FAIL suite against the real module: " + base.join(", ")); } else console.log("PASS A-D the suite is green on shared/fleet-alert.ts");

// E: wiring declared once
const compose = readFileSync("compose.nix", "utf8"), app = readFileSync("code/api/app.ts", "utf8"), route = readFileSync("code/api/routes/fleetAlert.ts", "utf8");
for (const [name, ok] of [
  ["E2 compose.nix passes codes, windows, url and the token env NAME", ["FLEET_ALERT_CODES_JSON = builtins.toJSON fa.codes", "fa.dedupe_s", "fa.rate_per_hour", "fa.relay_url", "fa.relay_token_env"].every((x) => compose.includes(x))],
  ["E3 app.ts registers the route", app.includes("registerFleetAlert(app, cfg)")],
  ["E4 the relay is addressed by a mesh name with its port, not a public TLD", /^http:\/\/[a-z0-9-]+\.mesh\.diegonmarcos\.com:\d+\//.test(fa.relay_url)],
  ["E10 #2103 the relay fetch never follows a redirect (the bearer would be dropped or re-sent)", /redirect: "error"/.test(route)],
  ["E5 the token VALUE is not in build.json and the route never logs it", fa.relay_token_env && !JSON.stringify(fa).match(/[0-9a-f]{32,}/) && !/log\.\w+\([^)]*relayToken/.test(route)],
  ["E6 /fleet/alert is not a public path (bearer gate at Caddy)", !(bj.proxy?.primary?.public_paths ?? []).some((p: string) => p.startsWith("/fleet"))],
] as [string, boolean][]) { if (ok) console.log("PASS " + name); else { failed++; console.error("FAIL " + name); } }

// E7/E8 the relay route and the token NAME (#2091 P9 transport): the URL is the relay's POST /send on the mesh name the feed route uses; the secret is declared by name, never by value
const feedSrc = readFileSync("code/shared/c3bot-feed.ts", "utf8");
const relayWiring = (url: string, secrets: any, tokenEnv: string, feed: string): string[] => {
  const bad: string[] = [];
  const host = /^http:\/\/([a-z0-9-]+\.mesh\.diegonmarcos\.com:\d+)\/send$/.exec(url)?.[1];
  if (!host) bad.push("relay_url is not http://<mesh name>:<port>/send");
  else if (!feed.includes("http://" + host)) bad.push("relay_url host differs from the one the C3 Bot feed route addresses");
  if (!Array.isArray(secrets?.optional) || !secrets.optional.includes(tokenEnv)) bad.push("secrets does not declare " + tokenEnv + " by name");
  if (Object.values(secrets ?? {}).some((v) => typeof v === "string" && /[0-9a-f]{32,}/.test(v))) bad.push("a secret value is in build.json");
  return bad;
};
for (const [name, bad] of [["E7 the relay URL is POST /send on the mesh name the feed route uses, the token is declared by name", relayWiring(fa.relay_url, bj.secrets, fa.relay_token_env, feedSrc)]] as [string, string[]][]) {
  if (!bad.length) console.log("PASS " + name); else { failed++; console.error("FAIL " + name + ": " + bad.join("; ")); }
}
for (const [name, args] of [
  ["a public TLD relay", ["http://relay.example.com/send", bj.secrets, fa.relay_token_env, feedSrc]],
  ["the wrong path", [fa.relay_url.replace("/send", "/publish"), bj.secrets, fa.relay_token_env, feedSrc]],
  ["another mesh host than the feed route", ["http://other.mesh.diegonmarcos.com:3119/send", bj.secrets, fa.relay_token_env, feedSrc]],
  ["#2103 a port-less mesh name (the hub vhost that only redirects)", ["http://c3bot-relay-http-3119.mesh.diegonmarcos.com/send", bj.secrets, fa.relay_token_env, feedSrc]],
  ["the token name is not declared", [fa.relay_url, { optional: [] }, fa.relay_token_env, feedSrc]],
  ["a value in secrets", [fa.relay_url, { optional: [fa.relay_token_env], _doc: "a".repeat(64) }, fa.relay_token_env, feedSrc]],
] as [string, [string, any, string, string]][]) {
  if (relayWiring(...args).length) console.log(`PASS E mutant "${name}" turns the wiring check red`); else { failed++; console.error(`FAIL E mutant "${name}" stays green`); }
}

// E9 the route admits the edge's stamped identity OR a mesh call that carries a bearer (the phone is mesh first), nothing else
const routeAuth = (r: string): string[] => {
  const bad: string[] = [];
  if (!/identity\(req\.headers\) \?\? feedWho\(req\.headers, req\.socket\.remoteAddress/.test(r)) bad.push("the user is not identity ?? feedWho(socket address)");
  if (/x-forwarded-for/i.test(r)) bad.push("the route trusts a forwarded-for header");
  if (!/if \(!user\) return reply\.code\(401\)/.test(r)) bad.push("no 401 without an identity");
  return bad;
};
{ const bad = routeAuth(route); if (!bad.length) console.log("PASS E9 mesh bearer or stamped identity, else 401"); else { failed++; console.error("FAIL E9 " + bad.join("; ")); } }
for (const [name, r] of [
  ["identity only (the mesh leg would 401)", route.replace(" ?? feedWho(req.headers, req.socket.remoteAddress ?? \"\")", "")],
  ["the 401 is gone", route.replace('if (!user) return reply.code(401)', 'if (false) return reply.code(401)')],
  ["a forwarded-for header is trusted", route + "\nconst ip = req.headers['x-forwarded-for'];"],
] as [string, string][]) { if (routeAuth(r).length) console.log(`PASS E mutant "${name}" turns the route-auth check red`); else { failed++; console.error(`FAIL E mutant "${name}" stays green`); } }

// F: planted defects
const src = readFileSync(SRC, "utf8");
const dir = mkdtempSync(join(tmpdir(), "fa-"));
const mutants: [string, string, string][] = [
  ["the closed-set check is gone", "if (!def) return", "if (false) return"],
  ["inherited names count as codes", "Object.prototype.hasOwnProperty.call(this.cfg.codes, code) ? this.cfg.codes[code] : undefined", "(this.cfg.codes as any)[code]"],
  ["dedupe is gone", "if (last !== undefined && nowMs - last < this.cfg.dedupeS * 1000)", "if (false)"],
  ["the rate limit is gone", "if (this.sent.length >= this.cfg.ratePerHour)", "if (false)"],
  ["the device id is not validated", "!DEVICE.test(device)", "false"],
  ["a refused report still spends the budget", "    if (!def) return", "    this.sent.push(nowMs);\n    if (!def) return"],
  ["free text is forwarded", "def.text}${device", "def.text}${(body as any).message ?? ''}${device"],
  ["missingParts never reports the token", 'if (!cfg.relayToken) m.push("relay_token");', ""],
  ["#2103 a port-less http relay passes", 'if (u.protocol === "http:" && !u.port) return', "if (false) return"],
];
try {
  let i = 0;
  for (const [name, from, to] of mutants) {
    assert.ok(src.includes(from), `mutant "${name}" does not apply: the source text it plants into is gone`);
    const f = join(dir, `m${i++}.ts`); writeFileSync(f, src.replace(from, to));
    const bad = suite(await import(pathToFileURL(f).href));
    if (bad.length) console.log(`PASS F mutant "${name}" turns the suite red (${bad[0]})`); else { failed++; console.error(`FAIL F mutant "${name}" stays green: the suite does not guard it`); }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
if (failed) { console.error(`${failed} FAILED`); process.exit(1); }
console.log("fleet-alert: all passed");
