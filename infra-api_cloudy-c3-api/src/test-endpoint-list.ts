// #1977 endpoint-list route: /v2/health/endpoints lists every declared health endpoint from the service
// declarations without probing. Pure function run on fixtures in the real consolidated shape; wiring read
// from source; each rule has a mutant that must fail. No network, no server.
// Usage: node test-endpoint-list.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { endpointList, filterEndpoints, type EndpointEntry } from "./code/shared/libs/endpoint-list.ts";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`ok - ${name}`); };
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

// Fixture in the raw build.json shape that _cloud-data-consolidated.json keeps (containers keyed by role).
const SERVICES = {
  "google-workspace-mcp": {
    vm: "oci-A1-f_0", domain: "mcp.diegonmarcos.com", port: 3104, dns: "g-workspace-mcp.mesh.diegonmarcos.com", health: { path: "/health" },
    containers: { app: { container_name: "google-workspace-mcp", port: 3104, dns: "g-workspace-mcp.mesh.diegonmarcos.com", healthcheck: "/health" } },
  },
  "cloud-cgc-pub-mcp": {
    vm: "oci-A1-f_0", port: 3105, dns: "cloud-cgc-pub-mcp.mesh.diegonmarcos.com",
    containers: {
      app: { container_name: "cloud-cgc-pub-mcp", port: 3105, dns: "cloud-cgc-pub-mcp.mesh.diegonmarcos.com", healthcheck: "/mcp" },
      pvt: { container_name: "cloud-cgc-pvt-mcp", port: 3107, dns: "cloud-cgc-pvt-mcp.mesh.diegonmarcos.com", healthcheck: "/mcp" },
      sidecar: { container_name: "cgc-sidecar" },
    },
  },
  "legacy-svc": { vm: "gcp-E2-f_0", port: 8080, dns: "legacy-svc.mesh.diegonmarcos.com", health: { path: "/" } },
  "off-svc": { vm: "oci-E2-f_1", enabled: false, containers: { app: { container_name: "off", port: 9000 } } },
  "worker": { vm: "oci-A1-f_0", containers: { app: { container_name: "worker", healthcheck: "not-a-path" } } },
};

const rows = endpointList(SERVICES);
const by = (c: string) => rows.find((r) => r.container === c) as EndpointEntry;

t("one row per container role, sorted by service then role", () => {
  assert.deepEqual(rows.map((r) => `${r.service}/${r.role}`),
    ["cloud-cgc-pub-mcp/app", "cloud-cgc-pub-mcp/pvt", "cloud-cgc-pub-mcp/sidecar", "google-workspace-mcp/app", "legacy-svc/app", "off-svc/app", "worker/app"]);
});
t("a role's own port, path and dns win; the mesh URL is dns:port+path", () => {
  const r = by("cloud-cgc-pvt-mcp");
  assert.equal(r.port, 3107); assert.equal(r.path, "/mcp");
  assert.equal(r.mesh_url, "http://cloud-cgc-pvt-mcp.mesh.diegonmarcos.com:3107/mcp");
  assert.equal(r.vm, "oci-A1-f_0");
});
t("a service without containers falls back to its service-level port, dns and health path", () => {
  const r = by("legacy-svc");
  assert.equal(r.role, "app"); assert.equal(r.port, 8080); assert.equal(r.path, "/");
  assert.equal(r.mesh_url, "http://legacy-svc.mesh.diegonmarcos.com:8080/");
});
t("a non-app role never borrows the service-level port", () => {
  assert.notEqual(by("cloud-cgc-pvt-mcp").port, 3105);
  const sc = by("cgc-sidecar");
  assert.equal(sc.port, null); assert.equal(sc.dns, null); assert.equal(sc.path, null); assert.equal(sc.mesh_url, null);
});
t("no port or no dns -> no mesh URL; a healthcheck that is not a path is ignored", () => {
  const w = by("worker");
  assert.equal(w.port, null); assert.equal(w.path, null); assert.equal(w.mesh_url, null);
});
t("the public domain and the enabled flag are carried", () => {
  assert.equal(by("google-workspace-mcp").public_domain, "mcp.diegonmarcos.com");
  assert.equal(by("off").enabled, false);
});
t("filters: disabled hidden unless all=true; vm and service are exact", () => {
  assert.equal(filterEndpoints(rows, {}).some((r) => r.container === "off"), false);
  assert.equal(filterEndpoints(rows, { all: true }).some((r) => r.container === "off"), true);
  assert.deepEqual(filterEndpoints(rows, { vm: "gcp-E2-f_0" }).map((r) => r.container), ["legacy-svc"]);
  assert.deepEqual(filterEndpoints(rows, { service: "cloud-cgc-pub-mcp" }).map((r) => r.container), ["cloud-cgc-pub-mcp", "cloud-cgc-pvt-mcp", "cgc-sidecar"]);
});
t("empty or missing services -> no rows, no throw", () => {
  assert.deepEqual(endpointList({}), []);
  assert.deepEqual(endpointList(undefined as unknown as Record<string, unknown>), []);
});

const obs = src("./code/api/routes/observability.ts");
t("the route is wired: GET /v2/health/endpoints reads config.services through endpointList and filterEndpoints", () => {
  assert.match(obs, /app\.get\("\/v2\/health\/endpoints"/);
  assert.match(obs, /filterEndpoints\(endpointList\(services\), \{ vm, service: q\.service, all: q\.all === "true" \}\)/);
  assert.match(obs, /services = \(getConfig\(\)\.services \?\? \{\}\)/);
  assert.match(obs, /import \{ endpointList, filterEndpoints \} from "\.\.\/\.\.\/shared\/libs\/endpoint-list\.js"/);
});
t("the route does not probe anything (no curl/exec/fetch in the module)", () => {
  const lib = src("./code/shared/libs/endpoint-list.ts");
  assert.doesNotMatch(lib.replace(/\/\/.*$/gm, ""), /\bexec\(|\bfetch\(|curl|spawn/);
});

// Mutants of the pure module: each must break at least one rule above.
const lib = src("./code/shared/libs/endpoint-list.ts");
const mutants: Record<string, string> = {
  "role port ignored": lib.replace("const port = int(c.port) ?? (role === \"app\" ? int(s.port) : null);", "const port = role === \"app\" ? int(s.port) : null;"),
  "every role borrows the service port": lib.replace("(role === \"app\" ? int(s.port) : null)", "int(s.port)"),
  "path not validated": lib.replace("return s && s.startsWith(\"/\") ? s : null;", "return s;"),
  "disabled always shown": lib.replace("(q.all || r.enabled)", "true"),
};
const { writeFileSync, mkdtempSync } = await import("node:fs");
const { join } = await import("node:path");
const { tmpdir } = await import("node:os");
const dir = mkdtempSync(join(tmpdir(), "endpoint-list-"));
for (const [name, body] of Object.entries(mutants)) {
  assert.notEqual(body, lib, `mutant '${name}' did not apply`);
  const f = join(dir, `${name.replace(/\W+/g, "-")}.ts`);
  writeFileSync(f, body);
  const m = await import(f);
  const r: EndpointEntry[] = m.endpointList(SERVICES);
  const get = (c: string) => r.find((x) => x.container === c) as EndpointEntry;
  const killed =
    get("cloud-cgc-pvt-mcp").port !== 3107 ||
    get("cgc-sidecar").port !== null ||
    get("worker").path !== null ||
    m.filterEndpoints(r, {}).some((x: EndpointEntry) => x.container === "off");
  assert.ok(killed, `mutant '${name}' survived`);
  n++; console.log(`ok - mutant '${name}' killed`);
}
console.log(`PASS ${n} checks`);
