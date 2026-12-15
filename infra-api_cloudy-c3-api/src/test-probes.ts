// #2119 the probe system's rules (pure, no network): which targets may be dialled and how a JSON field is read.
//   R  refusals: kind, empty target, non-URL, non-http scheme, credentials in the URL, a host outside the fleet's domain, an IP outside
//      the mesh and the declared VMs, a bad port, an unknown service, a bad method
//   A  accepts: a fleet URL, a declared VM address, a mesh/private IP, a catalogue service, every method of the list
//   J  jsonAt reads nested objects and array indexes, and says undefined for a missing field
//   W  wiring read from source: the three routes exist and are registered; the route file names the ownership (Tests)
// Each block runs again against planted mutants of probe-rules.ts, and every mutant must turn it red.
// Usage: node test-probes.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const RULES = "./code/shared/libs/probe-rules.ts";
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
type M = typeof import("./code/shared/libs/probe-rules.ts");
const VMS = ["10.0.0.6", "10.0.0.1"];
const has = (id: string) => id === "app:cloud-c3" || id === "svc:ntfy";

function suite(m: M, wiring: boolean) {
  const r = (req: any) => m.refuse(req, VMS, has);
  assert.ok(r({ kind: "ftp", target: "x" }), "R kind");
  assert.ok(r({ kind: "url", target: "" }), "R empty");
  assert.ok(r({ kind: "url", target: "not a url" }), "R not a url");
  assert.ok(r({ kind: "url", target: "ftp://c3-pvt.diegonmarcos.com/x" }), "R scheme");
  assert.ok(r({ kind: "url", target: "https://u:p@c3-pvt.diegonmarcos.com/x" }), "R credentials");
  assert.ok(r({ kind: "url", target: "https://evil.example.com/" }), "R foreign host");
  assert.ok(r({ kind: "url", target: "https://diegonmarcos.com.evil.net/" }), "R suffix trick");
  assert.ok(r({ kind: "api", target: "https://c3-pvt.diegonmarcos.com/x", method: "TRACE" }), "R method");
  assert.ok(r({ kind: "ip", target: "8.8.8.8", port: 22 }), "R public ip");
  assert.ok(r({ kind: "ip", target: "169.254.169.254", port: 80 }), "R link-local is not mesh/private");
  assert.ok(r({ kind: "ip", target: "10.0.0.6", port: 70000 }), "R port");
  assert.ok(r({ kind: "ip", target: "example.com", port: 22 }), "R ip needs an address");
  assert.ok(r({ kind: "service", target: "app:nope" }), "R unknown service");
  assert.equal(r({ kind: "url", target: "https://c3-pvt.diegonmarcos.com/health" }), null, "A fleet url");
  assert.equal(r({ kind: "url", target: "http://10.0.0.6:8090/v1/health" }), null, "A declared VM address");
  assert.equal(r({ kind: "url", target: "https://ntfy.mesh.diegonmarcos.com/" }), null, "A mesh name");
  assert.equal(r({ kind: "ip", target: "10.0.0.6", port: 8090 }), null, "A mesh ip");
  assert.equal(r({ kind: "ip", target: "192.168.1.5", port: 22 }), null, "A private ip");
  assert.equal(r({ kind: "service", target: "app:cloud-c3" }), null, "A service");
  for (const mth of ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "get"]) assert.equal(r({ kind: "api", target: "https://c3-pvt.diegonmarcos.com/x", method: mth }), null, "A " + mth);
  const body = { a: { b: [{ c: 7 }] }, ok: true };
  assert.equal(m.jsonAt(body, "a.b.0.c"), 7, "J nested");
  assert.equal(m.jsonAt(body, "ok"), true, "J top");
  assert.equal(m.jsonAt(body, "a.x.y"), undefined, "J missing");
  assert.equal(m.jsonAt(null, "a"), undefined, "J null body");
  if (wiring) {
    const routes = src("./code/api/routes/probes.ts"), app = src("./code/api/app.ts");
    for (const p of ['"/tests/probe/run"', '"/tests/probe/targets"', '"/tests/checks"']) assert.ok(routes.includes(p), "W route " + p);
    assert.ok(app.includes("registerProbesRoutes"), "W registered");
    assert.ok(/refuseRule\(req, fleetIps\(\)/.test(src("./code/shared/libs/probes.ts")), "W the runner applies the rules before dialling");
  }
}

let n = 0;
suite(await import(new URL(RULES, import.meta.url).href), true); n++;
const dir = mkdtempSync(join(tmpdir(), "probe-mut-"));
const mutants: Array<[string, (s: string) => string]> = [
  ["any host is allowed", (s) => s.replace("!ZONE.test(u.hostname) && !vmIps.includes(u.hostname)", "false")],
  ["suffix trick allowed", (s) => s.replace("/(^|\\.)diegonmarcos\\.com$/", "/diegonmarcos\\.com/")],
  ["credentials allowed", (s) => s.replace("if (u.username || u.password)", "if (false)")],
  ["public ip allowed", (s) => s.replace("!isPrivateIp(t) && !vmIps.includes(t)", "false")],
  ["link-local counted private", (s) => s.replace("/^10\\./.test(ip)", "/^(10|169)\\./.test(ip)")],
  ["any scheme allowed", (s) => s.replace('u.protocol !== "https:" && u.protocol !== "http:"', "false")],
  ["unknown service allowed", (s) => s.replace("hasChannel(t) ?", "true ?")],
  ["port unchecked", (s) => s.replace("Number.isInteger(p) && p > 0 && p < 65536", "true")],
  ["method unchecked", (s) => s.replace("!METHODS.has(req.method.toUpperCase())", "false")],
  ["jsonAt stops reading indexes", (s) => s.replace("cur = cur[k]", "cur = Array.isArray(cur) ? undefined : cur[k]")],
];
for (const [name, mut] of mutants) {
  const orig = src(RULES), out = mut(orig);
  assert.notEqual(out, orig, "mutant did not apply: " + name);
  const f = join(dir, `m${n++}.ts`); writeFileSync(f, out);
  let red = false;
  try { suite(await import(pathToFileURL(f).href), false); } catch { red = true; }
  assert.ok(red, "HOLLOW: mutant stayed green: " + name);
}
console.log(`PASS test-probes (${mutants.length} mutants caught)`);
