// #1977 fleet TLS expiry: GET /v2/health/tls reads the certificate of every declared public hostname and classifies the
// days left. Pure module with a fake cert reader on fixtures, wiring read from source, mutants must fail. No network.
// Usage: node test-tls-expiry.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let n = 0;
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const LIB = "./code/shared/libs/tls-expiry.ts";
const NOW = Date.parse("2026-12-12T12:00:00Z");
const day = (d: number) => new Date(NOW + d * 86_400_000).toISOString();

const SERVICES = {
  "a-api": { domain: "c3-pub.diegonmarcos.com", dns: "a.mesh.diegonmarcos.com" },
  "b-api": { domain: "C3-PUB.diegonmarcos.com, www.diegonmarcos.com" },
  "mail": { domains: ["https://jmap.diegonmarcos.com/.well-known/jmap", "a.mesh.diegonmarcos.com"] },
  "off": { enabled: false, domain: "off.diegonmarcos.com" },
  "bad": { domain: "*.diegonmarcos.com" },
  "none": { port: 1 },
};
const CERTS: Record<string, string> = {
  "c3-pub.diegonmarcos.com": day(60), "www.diegonmarcos.com": day(10), "jmap.diegonmarcos.com": day(-1),
};
const read = async (h: string, port: number) => {
  assert.equal(port, 443);
  if (!(h in CERTS)) throw new Error("ECONNREFUSED");
  return { notAfter: CERTS[h], issuer: "Let's Encrypt" };
};

async function suite(m: typeof import("./code/shared/libs/tls-expiry.ts"), quiet = false): Promise<number> {
  let fails = 0;
  const c = async (name: string, fn: () => void | Promise<void>) => {
    try { await fn(); if (!quiet) { n++; console.log(`ok - ${name}`); } } catch (e) { fails++; if (!quiet) throw e; }
  };
  await c("hosts: enabled services' domain/domains, lowercased, deduped with every declarer, sorted; no mesh, wildcard or path", () => {
    assert.deepEqual(m.tlsHosts(SERVICES), [
      { host: "c3-pub.diegonmarcos.com", services: ["a-api", "b-api"] },
      { host: "jmap.diegonmarcos.com", services: ["mail"] },
      { host: "www.diegonmarcos.com", services: ["b-api"] },
    ]);
    assert.deepEqual(m.tlsHosts(undefined), []);
  });
  await c("classification: ok / warn (<21 d) / critical (<7 d) / expired / unparsable", () => {
    assert.deepEqual(m.classifyExpiry(day(60), NOW), { days_left: 60, status: "ok" });
    assert.deepEqual(m.classifyExpiry(day(21), NOW), { days_left: 21, status: "ok" });
    assert.deepEqual(m.classifyExpiry(day(20.5), NOW), { days_left: 20, status: "warn" });
    assert.deepEqual(m.classifyExpiry(day(6.9), NOW), { days_left: 6, status: "critical" });
    assert.deepEqual(m.classifyExpiry(day(-0.5), NOW), { days_left: -1, status: "expired" });
    assert.deepEqual(m.classifyExpiry("garbage", NOW), { days_left: null, status: "error" });
    assert.equal(m.classifyExpiry(day(10), NOW, 30, 5).status, "warn");
  });
  await c("collect: one row per host in input order; a failed read is an error row, never a throw", async () => {
    const rows = await m.collectTlsExpiry(m.tlsHosts({ ...SERVICES, x: { domain: "down.diegonmarcos.com" } }), read, { nowMs: NOW, concurrency: 2 });
    assert.deepEqual(rows.map((r) => [r.host, r.status, r.days_left]), [
      ["c3-pub.diegonmarcos.com", "ok", 60], ["down.diegonmarcos.com", "error", null], ["jmap.diegonmarcos.com", "expired", -1], ["www.diegonmarcos.com", "warn", 10],
    ]);
    assert.equal(rows[1].error, "ECONNREFUSED");
    assert.equal(rows[0].issuer, "Let's Encrypt");
  });
  await c("sort: worst first (an unreadable cert before a good one), then fewest days left", async () => {
    const rows = m.sortTlsRows(await m.collectTlsExpiry(m.tlsHosts({ ...SERVICES, x: { domain: "down.diegonmarcos.com" } }), read, { nowMs: NOW }));
    assert.deepEqual(rows.map((r) => r.status), ["expired", "warn", "error", "ok"]);
  });
  return fails;
}

await suite(await import(LIB));

const obs = src("./code/api/routes/observability.ts");
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
t("GET /v2/health/tls reads the declared hosts through the real cert reader, cached 10 min, reclassified per request", () => {
  assert.match(obs, /app\.get\("\/v2\/health\/tls"/);
  assert.match(obs, /const hosts = tlsHosts\(services\)/);
  assert.match(obs, /collectTlsExpiry\(hosts, \(h, p\) => realProbes\.cert\(h, p\)/);
  assert.match(obs, /Date\.now\(\) - tlsCache\.at < 600_000/);
  assert.match(obs, /classifyExpiry\(r\.not_after, now, warnDays, critDays\)/);
});

const lib = src(LIB);
const mutants: Record<string, string> = {
  "mesh names kept": lib.replace(' || h.includes(".mesh.")', ""),
  "disabled services kept": lib.replace("if (s.enabled === false) continue;", ""),
  "warn threshold ignored": lib.replace("if (days < warnDays) return", "if (false) return"),
  "expired reads as critical": lib.replace("if (t <= nowMs) return { days_left: days, status: \"expired\" };", ""),
  "a failed read throws": lib.replace("} catch (e) {\n        out[i] =", "} catch (e) {\n        throw e;\n        out[i] ="),
  "sort by host only": lib.replace("rank[a.status] - rank[b.status] || ", ""),
};
const dir = mkdtempSync(join(tmpdir(), "tls-expiry-"));
for (const [name, body] of Object.entries(mutants)) {
  assert.notEqual(body, lib, `mutant '${name}' did not apply`);
  const f = join(dir, `${name.replace(/\W+/g, "-")}.ts`);
  writeFileSync(f, body);
  const fails = await suite(await import(f), true);
  assert.ok(fails > 0, `mutant '${name}' survived`);
  n++; console.log(`ok - mutant '${name}' killed`);
}
console.log(`PASS ${n} checks`);
