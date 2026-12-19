// #2201 the deploy history survives a c3-api redeploy: c3.db lives on a declared named volume, and a restart keeps the rows and carries the ids on.
//  V  compose.nix mounts a named volume on the db dir (/app/data, db.ts DB_DIR default) and declares it in volumes with a pinned name
//  S  the real deploy_log DDL of db.ts: close and reopen the file (a restart), the rows are still there and the next id continues
//  I  the ingest marks a run once (hasDeploy), so a restart over the kept rows writes nothing twice
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok   " + name); };
const compose = readFileSync(join(here, "compose.nix"), "utf8");
const db = readFileSync(join(here, "code/shared/libs/db.ts"), "latin1");

t("V1 the db dir is /app/data and compose mounts a named volume there", () => {
  assert.match(db, /existsSync\("\/app\/data"\) \? "\/app\/data"/);
  assert.match(compose, /"c3_data:\/app\/data"/);
  assert.match(compose, /c3_data = \{ name = "c3-infra-api_c3_data"; \}/, "declared with a pinned name, never an anonymous or bind mount");
  assert.ok(compose.indexOf('"c3_data:/app/data"') < compose.indexOf("volumes = {"), "listed in the service volumes");
});
t("S1 deploy_log keeps its rows and carries its ids across a close and reopen of the file", () => {
  const ddl = /CREATE TABLE IF NOT EXISTS deploy_log \([\s\S]*?\n\s*\);/.exec(db)?.[0];
  assert.ok(ddl, "deploy_log DDL found in db.ts");
  assert.match(ddl!, /id INTEGER PRIMARY KEY AUTOINCREMENT/);
  const file = join(mkdtempSync(join(tmpdir(), "c3db-")), "c3.db");
  const open = () => { const d = new DatabaseSync(file); d.exec(ddl!.replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE IF NOT EXISTS")); return d; };
  let d = open();
  const ins = (x: DatabaseSync, step: string) => x.prepare("INSERT INTO deploy_log (service, step, success) VALUES (?, ?, 1)").run("ship-run", step);
  ins(d, "run 1"); ins(d, "run 2");
  d.close();
  d = open(); // the restart
  const rows = d.prepare("SELECT id, step FROM deploy_log ORDER BY id").all() as { id: number; step: string }[];
  assert.deepEqual(rows.map((r) => r.step), ["run 1", "run 2"], "the rows are still there");
  const r3 = ins(d, "run 3");
  assert.equal(Number(r3.lastInsertRowid), 3, "the next id continues, it does not restart at 1");
  d.close();
});
t("I1 the ingest skips a run whose marker row exists, so kept rows are never written twice", () => {
  const ing = readFileSync(join(here, "code/shared/libs/ship-ingest.ts"), "utf8");
  assert.match(ing, /deps\.has\("ship-run", `run \$\{run\.id\}`\)/);
  assert.match(readFileSync(join(here, "code/shared/libs/ship-ingest-live.ts"), "utf8"), /has: hasDeploy/);
});
console.log(`PASS ${n}`);
