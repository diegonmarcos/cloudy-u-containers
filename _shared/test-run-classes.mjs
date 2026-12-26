#!/usr/bin/env node
// #2460 every service has a container class (_shared/run-classes.json), and no stateful dependency
// (database container or declared depends) has a lower class than what needs it. Mutants must go red.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const RANK = { idle_pull: 0, idle_disk: 1, always: 2 };
const STATEFUL = /(^|\/)(postgres|mariadb|mysql|redis|valkey|mongo)(:|$)/;

export function check(table, services) {
  const errors = [];
  const rows = table.services;
  for (const name of Object.keys(rows)) if (!(name in services)) errors.push(`${name}: row without a service`);
  for (const [name, build] of Object.entries(services)) {
    const row = rows[name];
    if (!row) { errors.push(`${name}: no run_class`); continue; }
    if (!(row.run_class in RANK)) errors.push(`${name}: unknown run_class ${row.run_class}`);
    if (!Number.isInteger(row.idle_after_min) || row.idle_after_min < 1) errors.push(`${name}: idle_after_min must be a positive integer`);
    for (const key of ["run_class", "idle_after_min"])
      if (build[key] !== undefined && build[key] !== row[key]) errors.push(`${name}: build.json ${key} differs from its row`);
    for (const [key, c] of Object.entries(build.containers ?? {})) {
      const stateful = c.db_engine || STATEFUL.test(c.image ?? "");
      if (stateful && c.run_class !== undefined && !(RANK[c.run_class] >= RANK[row.run_class]))
        errors.push(`${name}: database ${key} is ${c.run_class} under an ${row.run_class} app`);
    }
  }
  for (const [app, deps] of Object.entries(table.depends ?? {}))
    for (const dep of deps)
      if (!rows[app] || !rows[dep] || !(RANK[rows[dep].run_class] >= RANK[rows[app].run_class]))
        errors.push(`${app}: dependency ${dep} is missing or has a lower class`);
  return errors;
}

const table = JSON.parse(readFileSync(join(root, "_shared/run-classes.json"), "utf8"));
const services = {};
for (const d of readdirSync(root))
  if (!/^[._]|^z_/.test(d) && existsSync(join(root, d, "build.json")))
    services[d] = JSON.parse(readFileSync(join(root, d, "build.json"), "utf8"));

let failed = check(table, services);
const mutant = (label, mutate) => {
  const t = structuredClone(table), s = structuredClone(services);
  mutate(t, s);
  if (check(t, s).length <= failed.length) failed = [...failed, `mutant stayed green: ${label}`];
};
mutant("service without run_class", (t) => delete t.services["infra-sec_zap"]);
mutant("database idle under an always-on app", (t, s) => { s["user-comm_chat-mattermost"].containers.db.run_class = "idle_disk"; });
mutant("dependency below its consumer", (t) => { t.depends["infra-sec_authelia"] = ["infra-sec_zap"]; });
mutant("build.json contradicts the table", (t, s) => { s["infra-sec_zap"].run_class = "always"; });
if (failed.length) { console.error(failed.join("\n")); process.exit(1); }
console.log(`run classes OK: ${Object.keys(services).length} services, 4 mutants red`);
