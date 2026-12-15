// Tester (#1659): two host-network services on the same VM cannot declare the same port.
// THE DEFECT: jev-sidecar and cloud-superapp-mcp both declared 3110 on oci-apps. Both run with
// network_mode host, so whichever started second died with EADDRINUSE and, with restart "no",
// stayed down (cloud-superapp-mcp, three days). A published-port or bridge-network container has
// its own network namespace and may reuse a port number; a host-network one may not.
// Rule: per deploy.host, every port a host-network service declares (build.json ports.* and
// containers.*.port) is declared by exactly one service directory. A directory with no src/ and no
// dist/ is a declaration stub (not rendered, not deployed) and is not counted.
// Usage: node _shared/test-host-port-unique.mjs
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (n, c, d = "") => c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n}${d ? ` - ${d}` : ""}`));

const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const isHostNet = (dir) =>
  /network_mode\s*=\s*"host"/.test(read(join(ROOT, dir, "src/compose.nix"))) ||
  /"?network_mode"?\s*:\s*"?host"?/.test(read(join(ROOT, dir, "dist/compose/docker-compose.yml")));

export function load() {
  const out = [];
  for (const dir of readdirSync(ROOT).sort()) {
    if (dir.startsWith(".") || dir.startsWith("z_") || dir.startsWith("_")) continue;
    const bj = join(ROOT, dir, "build.json");
    if (!existsSync(bj)) continue;
    if (!existsSync(join(ROOT, dir, "src")) && !existsSync(join(ROOT, dir, "dist"))) continue;
    let b; try { b = JSON.parse(readFileSync(bj, "utf8")); } catch { continue; }
    const ports = new Set();
    for (const v of Object.values(b.ports || {})) if (Number.isInteger(v)) ports.add(v);
    for (const c of Object.values(b.containers || {})) if (c && Number.isInteger(c.port)) ports.add(c.port);
    // #2124: bind_host (string or list of explicit addresses, as host-port-guard.py): two host-network
    // services share a port without clashing when both bind explicit addresses and the sets do not meet
    // (hickory-dns on the wg0 hub address and unbound-dns64 on its own addresses, both :53 on oci-analytics).
    const bh = b.bind_host;
    const bind = Array.isArray(bh) ? (bh.length ? bh : null) : (typeof bh === "string" && bh ? [bh] : null);
    out.push({ dir, host: b.deploy?.host ?? null, hostNet: isHostNet(dir), ports: [...ports], bind });
  }
  return out;
}

export function duplicates(services) {
  const seen = new Map();
  for (const s of services) {
    if (!s.hostNet || !s.host || s.host === "local") continue;
    for (const p of s.ports) {
      const k = `${s.host}:${p}`;
      if (!seen.has(k)) seen.set(k, new Map());
      seen.get(k).set(s.dir, s.bind ?? null);
    }
  }
  const meet = (a, b) => a === null || b === null || a.some(x => b.includes(x));
  const out = [];
  for (const [k, m] of seen) {
    const e = [...m];
    const hit = new Set();
    for (let i = 0; i < e.length; i++) for (let j = i + 1; j < e.length; j++)
      if (meet(e[i][1], e[j][1])) { hit.add(e[i][0]); hit.add(e[j][0]); }
    if (hit.size) out.push(`${k} <- ${e.map(x => x[0]).filter(d => hit.has(d)).join(", ")}`);
  }
  return out;
}

// Known duplicates, each with the reason it is not fixed here. An entry that stops being a
// duplicate must be removed (P5), so this list can only shrink.
const KNOWN = {
  "oci-apps:8086": "infra-obs_dbgate + infra-sec_zap: both are on-demand tools that are normally stopped (zap is started per scan, dbgate was Exited on 2026-11-11); they cannot run at the same time. Found by this guard in #1659, left for a ticket of its own because moving either port also moves its Caddy route.",
  "oci-apps:3103": "#1450 cutover: infra-api_cloudy-apps-communication-mcp REPLACES infra-api_cloud-mail-mcp on the same port. Port eviction alone did NOT keep them apart: on 2026-11-19 08:10 a Ship redeployed the old one, it bound 3103 first and the merged MCP died with EADDRINUSE. So the old folder carries build.ship_hold (P6) and is in cloudy-t-infra ship-reconcile.json absent_redeploy.exclude. Remove this entry when the old folder is removed (P5 fails until then).",
  "oci-apps:3109": "#1450 cutover: infra-api_cloudy-apps-drive-mcp REPLACES infra-api_cloud-drive-mcp on the same port; same hazard as 3103, so the old folder carries build.ship_hold (P6). Remove this entry when the old folder is removed (P5 fails until then).",
};

// Cutover entries: the port belongs to the NEW folder; the OLD one must never be shipped again,
// or it can bind the port first (3103 outage, 2026-11-19). Checked by P6.
const CUTOVER_OLD = {
  "oci-apps:3103": "infra-api_cloud-mail-mcp",
  "oci-apps:3109": "infra-api_cloud-drive-mcp",
};

const services = load();
check("P0 discovery found host-network services", services.filter(s => s.hostNet).length >= 5, `found ${services.filter(s => s.hostNet).length}`);
const allDup = duplicates(services);
const dup = allDup.filter(d => !(d.split(" <- ")[0] in KNOWN));
check("P1 no host port is declared by two host-network services on one VM", dup.length === 0, dup.join(" | "));
const stale = Object.keys(KNOWN).filter(k => !allDup.some(d => d.startsWith(`${k} <- `)));
check("P5 every KNOWN entry is still a real duplicate (remove it once fixed)", stale.length === 0, stale.join(", "));
// P6: a cutover's superseded folder is held out of Ship (build.ship_hold), so port eviction is
// never the only thing standing between the old container and the new one's port.
const shipHold = (dir) => { try { return JSON.parse(readFileSync(join(ROOT, dir, "build.json"), "utf8")).build?.ship_hold || ""; } catch { return ""; } };
const unheldWith = (hold) => Object.entries(CUTOVER_OLD).filter(([k, dir]) => allDup.some(d => d.startsWith(`${k} <- `) && d.includes(dir)) && !hold(dir)).map(([k, dir]) => `${k} ${dir}`);
const unheld = unheldWith(shipHold);
check("P6 every superseded cutover folder sharing a port carries build.ship_hold", unheld.length === 0, unheld.join(", "));
check("P7 P6 can fail: with the holds stripped, the 3103 cutover is reported", unheldWith(() => "").includes("oci-apps:3103 infra-api_cloud-mail-mcp"));
// The guard must be able to fail: re-create the incident.
const jev = services.find(s => s.dir === "infra-ai_jev-sidecar");
const sup = services.find(s => s.dir === "infra-api_cloud-superapp-mcp");
check("P2 both incident services are seen as host-network on the same VM", !!jev && !!sup && jev.hostNet && sup.hostNet && jev.host === sup.host);
if (jev && sup) {
  const mutated = services.map(s => s === sup ? { ...s, ports: [...jev.ports] } : s);
  check("P3 the 3110 incident (same port twice) is detected", duplicates(mutated).some(d => d.includes("infra-ai_jev-sidecar") && d.includes("infra-api_cloud-superapp-mcp")));
  const bridged = services.map(s => s === sup ? { ...s, ports: [...jev.ports], hostNet: false } : s);
  check("P4 a non-host-network container may reuse a port number", !duplicates(bridged).some(d => d.includes("infra-api_cloud-superapp-mcp")));
// #2124: explicit, disjoint binds share a port; a missing or overlapping bind is still a clash
check("P8 host-network services on disjoint explicit binds may share a port", duplicates([
  { dir: "a", host: "vm", hostNet: true, ports: [53], bind: ["10.0.0.1", "fd0c:1d00::1"] },
  { dir: "b", host: "vm", hostNet: true, ports: [53], bind: ["10.0.0.4", "10.1.0.1"] }]).length === 0);
check("P9 an overlapping or missing bind is still a clash", duplicates([
  { dir: "a", host: "vm", hostNet: true, ports: [53], bind: ["10.0.0.1"] },
  { dir: "b", host: "vm", hostNet: true, ports: [53], bind: ["10.0.0.1", "10.1.0.1"] }]).length === 1 && duplicates([
  { dir: "a", host: "vm", hostNet: true, ports: [53], bind: ["10.0.0.1"] },
  { dir: "b", host: "vm", hostNet: true, ports: [53], bind: null }]).length === 1);
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
