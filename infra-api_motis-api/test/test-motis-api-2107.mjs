// Tester (#2107): the fleet MOTIS declaration. Each rule is proven red on a planted copy.
//   M1 name motis-api, mesh name motis-api.mesh.diegonmarcos.com, port 8093 on oci-apps, an owned Hickory A row on oci-apps' wg0 address
//   M2 the official MOTIS image (ghcr.io/motis-project/motis, MIT) pinned by digest, the same in upstream_image and containers.app
//   M3 every GTFS / GTFS-RT feed is open: an open licence with its URL, https, no key or credential anywhere in it
//   M4 the disk gate: while build.ship_hold is set it names the gate (#1994, 15 GB); without the hold, runtime.disk_gate must record a
//      measured free figure at or above min_free_gb (never ship on a guess)
//   M5 compose: host network bound to runtime.wg_bind only (no published port), the server waits for the import, the import reads the
//      declared feeds and writes the declared config
// Usage: node test/test-motis-api-2107.mjs   (from the service directory)
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SVC = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SVC, "..");
const OPEN = new Set(["CC0-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "ODbL-1.0", "PDDL-1.0", "OGL-UK-3.0", "DL-DE-BY-2.0", "DL-DE-ZERO-2.0", "etalab-2.0"]);
const SECRET = /(api[_-]?key|token|secret|password|apikey|subscription-key|authorization)/i;

export function problems(b, hk, compose) {
  const out = [];
  const app = b.containers?.app ?? {};
  // M1
  if (b.name !== "motis-api" || b.dns !== "motis-api.mesh.diegonmarcos.com" || app.dns !== b.dns) out.push("M1 name / mesh name");
  if (b.ports?.app !== 8093 || app.port !== 8093 || b.deploy?.host !== "oci-apps") out.push("M1 port / host");
  const row = (hk.dns?.records?.["mesh.diegonmarcos.com"] ?? []).find((r) => r.name === "motis-api");
  if (!row || row.type !== "A" || row.value !== b.runtime?.wg_bind || b.runtime?.wg_bind !== "10.0.0.6") out.push("M1 no owned Hickory row on oci-apps wg0");
  // M2
  const img = /^ghcr\.io\/motis-project\/motis:[0-9.]+@sha256:[0-9a-f]{64}$/;
  if (!img.test(b.upstream_image ?? "") || app.image !== b.upstream_image) out.push("M2 not the pinned official MOTIS image");
  if (b.docker?.labels?.["org.opencontainers.image.licenses"] !== "MIT") out.push("M2 the image licence label");
  // M3
  const feeds = b.runtime?.gtfs_feeds ?? [];
  if (!feeds.length) out.push("M3 no feed");
  for (const f of feeds) {
    if (!/^[a-z0-9-]+$/.test(f.tag ?? "")) out.push(`M3 ${f.tag}: tag (MOTIS uses it as an id prefix; no _)`);
    if (!OPEN.has(f.license) || !/^https:\/\//.test(f.license_url ?? "")) out.push(`M3 ${f.tag}: licence ${f.license} is not a declared open licence`);
    for (const u of [f.url, ...(f.rt ?? [])]) {
      if (!/^https:\/\//.test(u ?? "")) out.push(`M3 ${f.tag}: ${u} is not https`);
      if (SECRET.test(u ?? "")) out.push(`M3 ${f.tag}: a credential in ${u}`);
    }
    if (f.headers) out.push(`M3 ${f.tag}: a feed with headers is a keyed feed`);
  }
  // M4
  const gate = b.runtime?.disk_gate ?? {};
  if (gate.host !== "oci-apps" || !(gate.min_free_gb >= 15)) out.push("M4 the disk gate is not oci-apps / 15 GB");
  const hold = b.build?.ship_hold;
  if (hold) { if (!/#1994/.test(hold) || !/15 GB/.test(hold)) out.push("M4 the hold does not name the disk gate"); }
  else if (!(gate.measured_free_gb >= gate.min_free_gb) || !gate.measured_on) out.push("M4 released without a measured free figure at or above the gate");
  // M5
  if (!/network_mode\s*=\s*"host"/.test(compose) || /\bports\s*=/.test(compose)) out.push("M5 not host network bound to wg0 (or a published port)");
  if (!/host = bind;/.test(compose) || !/bind\s*=\s*rt\.wg_bind;/.test(compose)) out.push("M5 the server does not bind runtime.wg_bind");
  if (!/condition = "service_completed_successfully"/.test(compose)) out.push("M5 the server does not wait for the import");
  if (!/feeds = rt\.gtfs_feeds;/.test(compose) || !/\/motis import -c config\.yml -d \/data\/data/.test(compose) || !/"\/motis" "server" "-d" "\/data\/data"/.test(compose))
    out.push("M5 the import / server commands");
  return out;
}

const b0 = JSON.parse(readFileSync(join(SVC, "build.json"), "utf8"));
const hk0 = JSON.parse(readFileSync(join(ROOT, "infra-net_hickory-dns/build.json"), "utf8"));
const c0 = readFileSync(join(SVC, "src/compose.nix"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c, d = "") => (c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n}${d ? ` - ${d}` : ""}`)));
const real = problems(b0, hk0, c0);
ok("M1-M5 the declaration", real.length === 0, real.join("; "));
const clone = (o) => JSON.parse(JSON.stringify(o));
const mut = (name, f) => { const b = clone(b0), hk = clone(hk0); let c = c0; c = f(b, hk, c) ?? c; ok(`mutation red: ${name}`, problems(b, hk, c).length > 0); };
mut("the Hickory row dropped", (b, hk) => { hk.dns.records["mesh.diegonmarcos.com"] = hk.dns.records["mesh.diegonmarcos.com"].filter((r) => r.name !== "motis-api"); });
mut("the row answers the hub", (b, hk) => { hk.dns.records["mesh.diegonmarcos.com"].find((r) => r.name === "motis-api").value = "10.0.0.1"; });
mut("an unpinned image", (b) => { b.upstream_image = b.containers.app.image = "ghcr.io/motis-project/motis:latest"; });
mut("a third-party image", (b) => { b.upstream_image = b.containers.app.image = "docker.io/someone/motis:2.11.4@sha256:" + "0".repeat(64); });
mut("a feed under a non-open licence", (b) => { b.runtime.gtfs_feeds[0].license = "LicenseRef-Proprietary"; });
mut("a keyed feed", (b) => { b.runtime.gtfs_feeds[0].url += "?api_key=x"; });
mut("a feed with an auth header", (b) => { b.runtime.gtfs_feeds[0].headers = { Authorization: "x" }; });
mut("a feed over http", (b) => { b.runtime.gtfs_feeds[0].rt = ["http://example.org/rt.pb"]; });
mut("the hold dropped with no measurement", (b) => { delete b.build.ship_hold; delete b.runtime.disk_gate.measured_free_gb; });
mut("the gate lowered to 5 GB", (b) => { b.runtime.disk_gate.min_free_gb = 5; });
mut("a published port", (b, hk, c) => c.replace('network_mode   = "host";', 'network_mode   = "host";\n      ports = [ "8093:8093" ];'));
mut("the server starts before the import", (b, hk, c) => c.replace('condition = "service_completed_successfully"', 'condition = "service_started"'));
mut("the server binds every address", (b, hk, c) => c.replace("host = bind;", 'host = "0.0.0.0";'));
// a released gate with a measured figure at the gate passes (the hold is not the only way to green)
{ const b = clone(b0); delete b.build.ship_hold; Object.assign(b.runtime.disk_gate, { measured_free_gb: 20, measured_on: "2026-12-20" });
  ok("released with a measured 20 GB passes", problems(b, hk0, c0).length === 0, problems(b, hk0, c0).join("; ")); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
