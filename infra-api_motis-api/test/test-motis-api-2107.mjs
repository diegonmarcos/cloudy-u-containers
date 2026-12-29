// Tester (#2107): the fleet MOTIS declaration. Each rule is proven red on a planted copy.
//   M1 name motis-api, mesh name motis-api.mesh.diegonmarcos.com, port 8093 on oci-apps, an owned Hickory A row on oci-apps' wg0 address
//   M2 the official MOTIS image (ghcr.io/motis-project/motis, MIT) pinned by digest, the same in upstream_image and containers.app
//   M3 every GTFS / GTFS-RT feed is open: an open licence with its URL, https, no key or credential anywhere in it; no feed at all
//      only while retired_feeds records each retirement (date and reason), and a retired tag is not also declared
//   M6 the import skips a feed whose calendar ended before today (src/feed-live.sh, run here on planted zips)
//   M4 the disk gate: while build.ship_hold is set it names the gate (#1994, 15 GB); without the hold, runtime.disk_gate must record a
//      measured free figure at or above min_free_gb (never ship on a guess)
//   M5 compose: host network bound to runtime.wg_bind only (no published port), the server waits for the import, the import reads the
//      declared feeds and writes the declared config
// Usage: node test/test-motis-api-2107.mjs   (from the service directory)
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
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
  const retired = b.runtime?.retired_feeds ?? [];
  if (!feeds.length && !retired.length) out.push("M3 no feed");
  for (const r of retired) {
    if (!r.retired_on || !r.note) out.push(`M3 ${r.tag}: retired with no date or reason`);
    if (feeds.some((f) => f.tag === r.tag)) out.push(`M3 ${r.tag}: retired and still declared`);
  }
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
  // M6
  if (!/builtins\.readFile \.\/feed-live\.sh/.test(compose) || !/if feed_live \$\{f\.tag\}\.gtfs\.zip/.test(compose)) out.push("M6 the import does not skip ended feeds");
  return out;
}

// feed-live.sh itself on planted feeds: does [script] call the zip [files] live on [today]?
const work = mkdtempSync(join(tmpdir(), "motis-feed-"));
function live(script, files, today) {
  const zip = join(work, "f.zip");
  rmSync(zip, { force: true });
  execFileSync("python3", ["-c", "import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],'w')\n[z.writestr(n,t) for n,t in json.loads(sys.argv[2]).items()]", zip, JSON.stringify(files)]);
  writeFileSync(join(work, "live.sh"), `${script}\nfeed_live "$1" "$2"\n`);
  try { execFileSync("sh", [join(work, "live.sh"), zip, today]); return true; } catch { return false; }
}
function feedGuard(script) {
  const cal = (end) => ({ "calendar.txt": `\ufeffservice_id,monday,start_date,"end_date"\r\nA,1,20260101,"${end}"\r\n` });
  const dates = (d, type) => ({ "calendar_dates.txt": `service_id,date,exception_type\nA,${d},${type}\n` });
  const cases = [
    ["a calendar that ended yesterday", cal("20261228"), false],
    ["a calendar that ends today", cal("20261229"), true],
    ["an ended calendar with a later added day", { ...cal("20261125"), ...dates("20270110", 1) }, true],
    ["a later removed day does not revive", { ...cal("20261125"), ...dates("20270110", 2) }, false],
    ["no calendar at all", { "agency.txt": "agency_id\nA\n" }, false],
  ];
  return cases.filter(([, files, want]) => live(script, files, "20261229") !== want).map(([n]) => `M6 ${n}`);
}

const b0 = JSON.parse(readFileSync(join(SVC, "build.json"), "utf8"));
const hk0 = JSON.parse(readFileSync(join(ROOT, "infra-net_hickory-dns/build.json"), "utf8"));
const c0 = readFileSync(join(SVC, "src/compose.nix"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c, d = "") => (c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n}${d ? ` - ${d}` : ""}`)));
const real = problems(b0, hk0, c0);
ok("M1-M5 the declaration", real.length === 0, real.join("; "));
const clone = (o) => JSON.parse(JSON.stringify(o));
// the feed mutants need a declared feed to break: with none declared, a retired one is planted back under a new tag
const planted = () => { const b = clone(b0); if (!b.runtime.gtfs_feeds.length) b.runtime.gtfs_feeds = [{ ...clone(b.runtime.retired_feeds[0]), tag: "planted" }]; return b; };
ok("a planted open feed passes", problems(planted(), hk0, c0).length === 0, problems(planted(), hk0, c0).join("; "));
const mut = (name, f) => { const b = planted(), hk = clone(hk0); let c = c0; c = f(b, hk, c) ?? c; ok(`mutation red: ${name}`, problems(b, hk, c).length > 0); };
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
mut("every feed gone with no record", (b) => { b.runtime.gtfs_feeds = []; b.runtime.retired_feeds = []; });
mut("a feed retired with no reason", (b) => { delete b.runtime.retired_feeds[0].note; });
mut("a retired feed declared again", (b) => { b.runtime.gtfs_feeds.push(clone(b.runtime.retired_feeds[0])); });
mut("the import keeps every feed", (b, hk, c) => c.replace("if feed_live ${f.tag}.gtfs.zip", "if true ${f.tag}.gtfs.zip"));
const sh0 = readFileSync(join(SVC, "src/feed-live.sh"), "utf8");
ok("M6 the expiry guard on planted feeds", feedGuard(sh0).length === 0, feedGuard(sh0).join("; "));
for (const [name, from, to] of [["an ended feed is kept", '[ "$end" -ge "$2" ]', 'true'], ["a removed day counts", 't != "1"', 't == "0"']]) {
  const bad = sh0.replace(from, to);
  ok(`mutation red: ${name}`, bad !== sh0 && feedGuard(bad).length > 0);
}
rmSync(work, { recursive: true, force: true });
// a released gate with a measured figure at the gate passes (the hold is not the only way to green)
{ const b = clone(b0); delete b.build.ship_hold; Object.assign(b.runtime.disk_gate, { measured_free_gb: 20, measured_on: "2026-12-20" });
  ok("released with a measured 20 GB passes", problems(b, hk0, c0).length === 0, problems(b, hk0, c0).join("; ")); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
