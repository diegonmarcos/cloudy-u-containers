#!/usr/bin/env node
// test-mcp-catalogue.mjs — static guard of the fleet MCP router (#2110). Node >= 22.18, no dependencies.
// Fails when:
//   A  code/mcp/catalogue.json or TOOLS.md is stale against catalogue.rules.json + the snapshot, or the Go shadow's
//      embedded copy (infra-api_cloudy-all-go-mcp router/catalogue.json) differs from it (#1874)
//   B  a tool lacks a full description (purpose, access, identity, params) or input schema, or its
//      description is truncated (ends on a stopword / an ellipsis / an unbalanced bracket)
//   C  a write or admin tool sits in a read-only group
//   D  the router's tools/list is not exactly search_tools/describe_tool/call_tool/list_servers, or is over
//      the byte budget (about 500 tokens), or router-tools.ts lists anything but SURFACE
//   E  a router server or -mcp alias has no c3-pvt route in the rendered hub Caddyfile (vault excepted), or a public
//      url is not on c3-pvt (the retired api. host redirects to another origin, which drops the bearer: 401)
//   F  a fresh agent cannot find "grant a GCP IAM role" / "list phone apps" as the top hit of one search
// Every rule is proven by a planted mutant that must turn the check red.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, renderMd, OUT_JSON, OUT_MD, OUT_GO } from "../catalogue/gen-catalogue.mjs";
import { SURFACE, SURFACE_NAMES, SURFACE_BUDGET_BYTES, surfaceBytes } from "../code/mcp/surface.ts";
import { SearchIndex } from "../code/mcp/search.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const MESH_ONLY_ALIASES = new Set(["cloud-vault-mcp"]); // addressing rule: the vault is never behind an edge gate
const STOP = /\b(the|a|an|and|or|with|of|for|from|by|its|their)$/i; // a cut first clause ("Headless browser: the")

function c3pvtPaths(caddy) {
  // the c3-pvt site block, by brace depth from its opening line (indentation differs between renders)
  const i = caddy.search(/^\s*c3-pvt\.diegonmarcos\.com \{/m);
  let site = "";
  if (i >= 0) {
    let depth = 0, j = caddy.indexOf("{", i);
    for (; j < caddy.length; j++) { if (caddy[j] === "{") depth++; else if (caddy[j] === "}" && --depth === 0) break; }
    site = caddy.slice(i, j + 1);
  }
  return new Set([...site.matchAll(/handle_path \/([a-z0-9_-]+)\/\*/g)].map((m) => m[1]));
}

export function check({ fresh, cat, goCatText, md, surface, routerSrc, httpSrc, caddy }) {
  const bad = [];
  // A
  if (JSON.stringify(fresh.catalogue) !== JSON.stringify(cat)) bad.push("A catalogue.json is stale: run node src/catalogue/gen-catalogue.mjs");
  if (goCatText !== JSON.stringify(cat, null, 1) + "\n") bad.push("A the Go shadow's embedded catalogue.json differs from code/mcp/catalogue.json: run node src/catalogue/gen-catalogue.mjs");
  if (renderMd(fresh.catalogue) !== md) bad.push("A TOOLS.md is stale: run node src/catalogue/gen-catalogue.mjs");
  // B
  for (const t of cat.tools) {
    const d = t.description ?? "";
    for (const part of ["Access:", "Runs as:", "Backend:", "Params:"]) if (!d.includes(part)) bad.push(`B ${t.name}: description lacks '${part}'`);
    const base = d.split(" Access:")[0].replace(/[.!?]$/, "").trim();
    if (base.length < 12) bad.push(`B ${t.name}: purpose missing or too short ('${base}')`);
    if (STOP.test(base) || /(…|\.\.\.)$/.test(base)) bad.push(`B ${t.name}: purpose looks truncated ('…${base.slice(-30)}')`);
    if ((base.match(/\(/g) ?? []).length > (base.match(/\)/g) ?? []).length) bad.push(`B ${t.name}: purpose has an unbalanced bracket (truncated?)`);
    if (/params: see /i.test(d)) bad.push(`B ${t.name}: params hidden behind a help pointer`);
    if (!/[.!?]$/.test(d)) bad.push(`B ${t.name}: description does not end a sentence`);
    const s = t.input_schema;
    if (!s || s.type !== "object" || typeof s.properties !== "object") { bad.push(`B ${t.name}: no object input schema`); continue; }
    for (const [k, p] of Object.entries(s.properties)) if (!p || !(p.type || p.anyOf || p.oneOf || p.enum || p.$ref)) bad.push(`B ${t.name}: param '${k}' has no type`);
    if (!["read", "write", "admin"].includes(t.access)) bad.push(`B ${t.name}: access '${t.access}'`);
  }
  // C
  for (const t of cat.tools) if (t.readonly_group && t.access !== "read") bad.push(`C ${t.name}: ${t.access} tool in read-only group ${t.group}`);
  for (const [g, v] of Object.entries(cat.groups)) if (v.readonly && Object.keys(v.access).some((a) => a !== "read")) bad.push(`C group ${g} is read-only but holds ${JSON.stringify(v.access)}`);
  // D
  const names = surface.map((t) => t.name);
  if (JSON.stringify(names) !== JSON.stringify([...SURFACE_NAMES])) bad.push(`D router surface is [${names}], want [${SURFACE_NAMES}]`);
  const bytes = surfaceBytes(surface);
  if (bytes >= SURFACE_BUDGET_BYTES) bad.push(`D router surface is ${bytes} B, budget ${SURFACE_BUDGET_BYTES} B`);
  if (!/ListToolsRequestSchema, async \(\) => \(\{ tools: SURFACE as any \}\)\)/.test(routerSrc)) bad.push("D router-tools.ts tools/list does not return exactly SURFACE");
  const main = routerSrc.split("export function registerLegacySurface")[0];
  if (/\.tool\(|registerTool\(/.test(main)) bad.push("D router-tools.ts registers an extra listed tool on the default surface");
  if (!/process\.env\.ROUTER_SURFACE === "legacy"/.test(httpSrc)) bad.push("D http.ts serves the legacy surface without the ROUTER_SURFACE=legacy gate");
  // E
  const paths = c3pvtPaths(caddy);
  for (const [name, s] of Object.entries(cat.servers)) {
    for (const u of s.urls.filter((x) => x.startsWith("https://") && !x.startsWith("https://c3-pvt.diegonmarcos.com/"))) bad.push(`E ${name}: public url ${u} is not on c3-pvt`);
    for (const u of s.urls.filter((x) => x.startsWith("https://c3-pvt.diegonmarcos.com/"))) {
      const p = u.split("/")[3];
      if (!paths.has(p)) bad.push(`E ${name}: public url path /${p} has no c3-pvt route`);
    }
    for (const a of s.aliases.filter((x) => x.endsWith("-mcp") && !MESH_ONLY_ALIASES.has(x))) if (!paths.has(a)) bad.push(`E ${name}: alias /${a} has no c3-pvt route`);
    if (!paths.has(name) && name.endsWith("-mcp")) bad.push(`E ${name}: no c3-pvt route /${name}`);
  }
  for (const a of MESH_ONLY_ALIASES) if (paths.has(a)) bad.push(`E ${a} is mesh only but has a c3-pvt route`);
  // F
  const ix = new SearchIndex(cat);
  for (const [q, want] of [["grant a GCP IAM role", "gcp.iam.grant_role"], ["list phone apps", "phone.apps.list"], ["c3-store host status catalog installed latest", "store.host.status"], ["force a registry check now on a host c3-store", "store.fetch.now"], ["list c3-store hosts pull agent reporting", "store.hosts.list"]]) {
    const top = ix.search(q, 5).results[0]?.name;
    if (top !== want) bad.push(`F search '${q}' top hit is ${top}, want ${want}`);
  }
  return bad;
}

const real = {
  fresh: generate(),
  cat: JSON.parse(readFileSync(OUT_JSON, "utf8")),
  md: readFileSync(OUT_MD, "utf8"),
  goCatText: readFileSync(OUT_GO, "utf8"),
  surface: SURFACE,
  routerSrc: readFileSync(join(here, "../code/mcp/tools/router-tools.ts"), "utf8"),
  httpSrc: readFileSync(join(here, "../code/mcp/http.ts"), "utf8"),
  caddy: readFileSync(join(root, "infra-sec_caddy/dist/configs/Caddyfile"), "utf8"),
};

let fail = 0;
const out = check(real);
if (out.length) { fail = 1; console.log(`FAIL real tree:\n  ${out.join("\n  ")}`); } else console.log(`ok   real tree: ${real.cat.tools.length} tools, surface ${surfaceBytes()} B < ${SURFACE_BUDGET_BYTES} B`);

const clone = () => ({ ...real, cat: structuredClone(real.cat), surface: structuredClone(real.surface) });
const pick = (c, pred) => c.cat.tools.find(pred);
const mutants = [
  ["A stale catalogue (one access flipped)", (c) => { pick(c, (t) => t.name === "obs.metrics").access = "write"; c.fresh = generate(); }, "A"],
  ["A Go shadow catalogue copy stale", (c) => { c.goCatText = c.goCatText.replace('"access": "read"', '"access": "write"'); }, "A"],
  ["B description emptied", (c) => { pick(c, (t) => t.name === "gcp.run_cli").description = ""; }, "B"],
  ["B description truncated mid-sentence", (c) => { const t = pick(c, (t) => t.name === "browser.readable"); t.description = "Headless browser: the Access: READ-ONLY. Runs as: x. Backend: y. Params: none."; }, "B"],
  ["B params hidden behind help", (c) => { pick(c, (t) => t.name === "docker.ps").description += " params: see infra_help."; }, "B"],
  ["B param without a type", (c) => { pick(c, (t) => t.name === "gcp.run_cli").input_schema.properties.command = {}; }, "B"],
  ["C write tool in a read-only group", (c) => { const t = pick(c, (t) => t.name === "obs.metrics"); t.access = "write"; }, "C"],
  ["D a fifth router tool", (c) => { c.surface.push({ name: "list_tools", description: "x", inputSchema: { type: "object", properties: {} } }); }, "D"],
  ["D surface over budget", (c) => { c.surface[0].description += " ".padEnd(1500, "x"); }, "D"],
  ["D router-tools lists more than SURFACE", (c) => { c.routerSrc = c.routerSrc.replace("tools: SURFACE as any", "tools: [...SURFACE, extra] as any"); }, "D"],
  ["D legacy surface served by default", (c) => { c.httpSrc = c.httpSrc.replace('process.env.ROUTER_SURFACE === "legacy"', "true"); }, "D"],
  ["E alias route removed", (c) => { c.caddy = c.caddy.replace("handle_path /cloudy-c3-mcp/*", "handle_path /cloudy-c3-mcp-gone/*"); }, "E"],
  ["E public url back on the retired api host", (c) => { c.cat.servers["c3-stores"].urls[1] = "https://api.diegonmarcos.com/cloudy-c3-api/mcp/stores"; }, "E"],
  ["E vault exposed on c3-pvt", (c) => { c.caddy = c.caddy.replace("      handle_path /cloudy-all-mcp/*", "      handle_path /cloud-vault-mcp/* {}\n      handle_path /cloudy-all-mcp/*"); }, "E"],
  ["F grant wrapper removed", (c) => { c.cat.tools = c.cat.tools.filter((t) => t.name !== "gcp.iam.grant_role"); }, "F"],
];
for (const [label, mutate, rule] of mutants) {
  const c = clone();
  mutate(c);
  const r = check(c).filter((x) => x.startsWith(rule) && !out.includes(x));
  if (r.length) console.log(`ok   mutant '${label}' caught (${r[0].slice(0, 90)})`);
  else { fail = 1; console.log(`FAIL mutant '${label}' NOT caught by rule ${rule}`); }
}
process.exit(fail);
