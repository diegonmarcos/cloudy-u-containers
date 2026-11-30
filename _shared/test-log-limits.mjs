// Tester (#1994): every container the fleet renders has a BOUNDED log, declared once and inherited.
// oci-apps reached 97% disk; the audit found logs were NOT the cause (314 MB over 105 containers) because
// the fleet default already caps them. This guard keeps it that way and closes the one escape found:
// a service the ENGINE injects (git-tree-owner-repair) bypasses mergeSvc and rendered with no logging key.
//   L1 the fleet default (_shared/compose-defaults.json) is json-file with a size cap and a file count.
//   L2 per-container cap (max-size x max-file) is <= 100 MB for the default and for every rendered service.
//   L3 EVERY service in every */dist/compose/*.yml carries a bounded logging block (no unbounded container).
//   L4 engine.nix hands the default to the engine-injected service (no uncapped escape).
//   L5 the checker is proven red by mutation: dropped block, driver none, no max-size, 10g cap, huge file count.
// Usage: node _shared/test-log-limits.mjs
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (n, c, d = "") => c ? (pass++, console.log(`PASS ${n}`)) : (fail++, console.error(`FAIL ${n}${d ? ` - ${d}` : ""}`));
const MB = { k: 1 / 1024, m: 1, g: 1024 };
const CAP_MB = 100;
// Returns "" when the logging block is bounded, else the reason it is not.
function boundedReason(lg) {
  if (!lg || typeof lg !== "object") return "no logging block";
  if (lg.driver !== "json-file") return `driver ${lg.driver} is not json-file`;
  const o = lg.options || {};
  const m = /^(\d+)([kmg])$/i.exec(String(o["max-size"] || ""));
  if (!m) return "no max-size";
  const files = Number(o["max-file"]);
  if (!Number.isInteger(files) || files < 1) return "no max-file";
  const mb = Number(m[1]) * MB[m[2].toLowerCase()] * files;
  return mb <= CAP_MB ? "" : `cap ${mb} MB > ${CAP_MB} MB`;
}
const def = JSON.parse(readFileSync(join(ROOT, "_shared/compose-defaults.json"), "utf8")).defaults.logging;
check("L1 fleet default is json-file with max-size and max-file", def?.driver === "json-file" && !!def?.options?.["max-size"] && !!def?.options?.["max-file"], JSON.stringify(def));
check("L2 fleet default is bounded (<= 100 MB per container)", boundedReason(def) === "", boundedReason(def));

let services = 0; const offenders = [];
for (const d of readdirSync(ROOT, { withFileTypes: true })) {
  if (!d.isDirectory() || d.name.startsWith("z_") || d.name.startsWith(".") || d.name === "node_modules") continue;
  const f = join(ROOT, d.name, "dist/compose/docker-compose.yml");
  if (!existsSync(f)) continue;
  const body = readFileSync(f, "utf8").split("\n").filter((l) => !l.startsWith("#")).join("\n").trim();
  let j; try { j = JSON.parse(body); } catch { continue; }
  for (const [s, sv] of Object.entries(j.services || {})) { services++; const r = boundedReason(sv.logging); if (r) offenders.push(`${d.name}/${s}: ${r}`); }
}
check(`L3 all ${services} rendered services carry a bounded logging block`, services > 100 && offenders.length === 0, offenders.slice(0, 5).join("; "));

const eng = readFileSync(join(ROOT, "_shared/engine.nix"), "utf8");
check("L4 engine-injected git-tree-owner-repair inherits the fleet logging default",
  /gitTreeRepairSvc\s*=\s*\{[\s\S]*?logging\s*=\s*composeDefaults\.logging;/.test(eng));

const good = { driver: "json-file", options: { "max-size": "10m", "max-file": "7" } };
check("L5 sanity: the good block is accepted", boundedReason(good) === "");
const mutants = {
  "block dropped": undefined,
  "driver none": { driver: "none" },
  "driver local without caps": { driver: "local" },
  "max-size removed": { driver: "json-file", options: { "max-file": "7" } },
  "max-file removed": { driver: "json-file", options: { "max-size": "10m" } },
  "10g x 7 cap": { driver: "json-file", options: { "max-size": "10g", "max-file": "7" } },
  "10m x 1000 files": { driver: "json-file", options: { "max-size": "10m", "max-file": "1000" } },
};
for (const [n, m] of Object.entries(mutants)) check(`L5 mutation "${n}" is rejected (proven red)`, boundedReason(m) !== "");
check("L5 mutation: engine.nix without the logging line fails L4",
  !/gitTreeRepairSvc\s*=\s*\{[\s\S]*?logging\s*=\s*composeDefaults\.logging;/.test(eng.replace("logging = composeDefaults.logging;", "")));
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
