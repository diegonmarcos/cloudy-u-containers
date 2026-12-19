// #2201 contract test of GET /alerts/declared-containers (declared-containers.ts + the route). No network.
//  D  containers group by deploy host (service name and every container_name), sorted; "all" is declared everywhere; "local" nothing
//  R  the route is registered and serves the pure function over config.services
//  L  the real fleet declarations: stalwart and stalwart-sorter are declared on oci-apps and NOT on oci-mail
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { declaredContainers } from "./code/shared/libs/declared-containers.ts";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok   " + name); };

t("D1 grouped by host, sorted, service name and every container", () => {
  const d = declaredContainers({ stalwart: { vm: "oci-apps", containers: ["stalwart", "stalwart-sorter"] }, caddy: { vm: "oci-mail", containers: ["caddy-l4"] }, x: { vm: "oci-apps", containers: [] } }, 0);
  assert.deepEqual(d.hosts, { "oci-apps": ["stalwart", "stalwart-sorter", "x"], "oci-mail": ["caddy", "caddy-l4"] });
  assert.equal(d.generated_at, "1970-01-01T00:00:00.000Z");
});
t("D1b a service whose containers field is not a string list (object, missing) never throws", () => {
  const d = declaredContainers({ a: { vm: "oci-apps", containers: { app: { container_name: "a-app" } } as any }, b: { vm: "oci-apps", containers: null as any } }, 0);
  assert.deepEqual(d.hosts, { "oci-apps": ["a", "b"] });
});
t("D2 'all' is declared on every host, 'local' and empty hosts nowhere", () => {
  const d = declaredContainers({ a: { vm: "all", containers: ["a-agent"] }, b: { vm: "local" }, c: { vm: "" }, d: {} }, 0);
  assert.deepEqual(d.all, ["a", "a-agent"]); assert.deepEqual(d.hosts, {});
});
t("R1 the route is registered and serves declaredContainers(config.services)", () => {
  const src = readFileSync(join(here, "code/api/routes/alertChannels.ts"), "utf8");
  assert.match(src, /app\.get\("\/alerts\/declared-containers"[\s\S]*declaredContainers\([\s\S]*getConfig\(\)\.services[\s\S]*getVmSshAlias\(s\.vm\)[\s\S]*serviceContainerNames\(s, name\)/);
  assert.match(src, /getVmSshAlias\(s\.vm\)/, "hosts are keyed by the host alias = the mesh peer id the router knows (oci-mail), not the declared VM id (oci-E2-f_0)");
  assert.doesNotMatch(src, /declaredContainers\(getConfig\(\)\.services/, "config.services holds containers as objects too: never passed raw (500 on 2026-12-19)");
});
t("L1 stalwart and stalwart-sorter are declared on oci-apps, not on oci-mail (the false page of 2026-12-19)", () => {
  const root = join(here, "..", ".."), services: Record<string, any> = {};
  for (const dir of readdirSync(root)) {
    const p = join(root, dir, "build.json");
    if (dir.startsWith("z") || !existsSync(p)) continue;
    let b: any; try { b = JSON.parse(readFileSync(p, "utf8")); } catch { continue; }
    if (!b.name) continue;
    const cs = b.containers && typeof b.containers === "object" ? Object.values(b.containers).map((c: any) => c?.container_name).filter(Boolean) : [];
    services[b.name] = { vm: b.deploy?.host ?? "local", containers: cs };
  }
  const d = declaredContainers(services);
  assert.ok(d.hosts["oci-apps"].includes("stalwart"), "stalwart on oci-apps");
  assert.ok(!(d.hosts["oci-mail"] ?? []).includes("stalwart") && !(d.hosts["oci-mail"] ?? []).includes("stalwart-sorter"), "not on oci-mail");
});
console.log(`PASS ${n}`);
