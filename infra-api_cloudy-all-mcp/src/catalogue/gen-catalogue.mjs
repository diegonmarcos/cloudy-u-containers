#!/usr/bin/env node
// gen-catalogue.mjs — the ONE emitter of the router's tool catalogue (#2110). Dependency free.
//
// Inputs : catalogue.rules.json (hand-authored names/domains/access/identity/wrappers/declared params),
//          backends.snapshot.json (fetch-backends.mjs), sources/*.json (transcribed per-method schemas).
// Outputs: ../code/mcp/catalogue.json (the router's search index, read at start)
//          ../../TOOLS.md            (the human docs)
// --check : exit 1 when either output differs from a fresh generation (CI drift gate).
// Fails on: a backend tool/method no rule matches, two tools with one name, a tool whose schema or
// description is missing. Nothing is dropped silently (never-simplify rule).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => JSON.parse(readFileSync(join(here, f), "utf8"));
export const OUT_JSON = join(here, "../code/mcp/catalogue.json");
export const OUT_MD = join(here, "../../TOOLS.md");
// #2110/#1874: the Go shadow (cloudy-all-go-mcp) embeds the same catalogue byte for byte (go:embed cannot reach outside its module).
export const OUT_GO = join(here, "../../../infra-api_cloudy-all-go-mcp/src/code/router/catalogue.json");

const ACCESS_TEXT = {
  read: "READ-ONLY (changes nothing)",
  write: "WRITE (changes fleet or app state)",
  admin: "ADMIN / WRITE (changes credentials, IAM, repos or secrets, or runs an arbitrary command)",
};

function typeOf(s) {
  if (!s || typeof s !== "object") return "any";
  if (s.enum) return `${s.type ?? "string"} enum ${s.enum.slice(0, 12).join("|")}${s.enum.length > 12 ? `|… (${s.enum.length})` : ""}`;
  if (s.anyOf) return s.anyOf.map(typeOf).join(" | ");
  if (s.type === "array") return `array of ${typeOf(s.items ?? {})}`;
  return s.type ?? "any";
}

export function paramsLine(schema) {
  const props = schema?.properties ?? {};
  const req = new Set(schema?.required ?? []);
  const names = Object.keys(props);
  if (!names.length) return "none";
  return names.map((n) => {
    const p = props[n];
    const bits = [typeOf(p)];
    if (req.has(n)) bits.push("required");
    if (p.default !== undefined) bits.push(`default ${JSON.stringify(p.default)}`);
    return `${n} (${bits.join(", ")})${p.description ? `: ${p.description}` : ""}`;
  }).join("; ");
}

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const endDot = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);

export function summaryOf(desc) {
  const one = clean(desc);
  const m = one.match(/^(.{20,}?[.!?])(\s|$)/);
  let s = m ? m[1] : one;
  if (s.length > 160) s = s.slice(0, s.lastIndexOf(" ", 157)) + " …";
  return s;
}

/** declared params ({name:{type,description,required}}) -> JSON schema */
function declaredSchema(params) {
  const properties = {}, required = [];
  for (const [k, v] of Object.entries(params ?? {})) {
    const { required: r, ...rest } = v;
    properties[k] = rest;
    if (r) required.push(k);
  }
  return { type: "object", properties, required, additionalProperties: false };
}

function stripMeta(s) {
  if (!s || typeof s !== "object") return s;
  const { $schema, ...rest } = s;
  return rest;
}

function matchTool(rule, tool) {
  if (!rule.tool) return true;
  return rule.tool.startsWith("^") ? new RegExp(rule.tool).test(tool) : rule.tool === tool;
}

export function generate(rules = read("catalogue.rules.json"), snap = read("backends.snapshot.json"), loadSource = (f) => read(f)) {
  const verb = new RegExp(rules.verb_write, "i");
  const tools = [], aliased = [], errors = [];
  const servers = Object.fromEntries(Object.entries(rules.servers).filter(([k]) => k !== "_doc"));

  const place = (server, tool, key, method, desc, schema, extra = {}) => {
    const cand = rules.rules.filter((r) => r.server === server && matchTool(r, tool));
    let hit, m;
    for (const r of cand) {
      if (r.name === "raw") { hit = r; break; }
      m = key.match(new RegExp(r.match));
      if (m) { hit = r; break; }
    }
    if (!hit) { errors.push(`no rule for ${server} ${tool}${method ? ` method ${method}` : ""} (key ${key})`); return; }
    if (hit.name === "raw") { aliased.push(`${server}/${tool}${method ? `#${method}` : ""}`); return; }
    const name = hit.name.replace(/\$tool/g, tool.replace(/^workspace_/, "")).replace(/\$(\d)/g, (_, i) => m[+i]);
    let access = hit.access;
    if (access === "by_verb") access = verb.test(method ?? key) ? "write" : "read";
    if (access === "by_destructive") access = extra.destructive || verb.test(method ?? key) ? "write" : "read";
    const sv = servers[server];
    tools.push({
      name, server, tool, ...(method !== undefined ? { method } : {}),
      params_mode: method !== undefined ? sv.params_mode : "direct",
      access, identity: hit.identity ?? sv.identity, keywords: hit.keywords ?? "",
      base: clean(desc), note: hit.note ?? "", input_schema: stripMeta(schema),
      legacy: [ `${server}/${tool}${method !== undefined ? `#${method}` : ""}`, ...(extra.legacy ? [extra.legacy] : []) ],
    });
  };

  for (const [server, s] of Object.entries(snap.servers)) {
    if (!servers[server]) { errors.push(`snapshot server ${server} is not declared in rules.servers`); continue; }
    if (s.error) { errors.push(`snapshot server ${server} failed: ${s.error}`); continue; }
    for (const t of s.tools) {
      const decl = rules.declared?.[server]?.[t.name];
      const methods = s.methods?.[t.name];
      const en = t.inputSchema?.properties?.method?.enum;
      if (server === "cloudy-c3-mcp" && t.name.startsWith("infra_") && t.name !== "infra_help") {
        const g = t.name.slice(6);
        if (!methods) { errors.push(`${server}/${t.name}: no expanded methods in the snapshot`); continue; }
        for (const [m, v] of Object.entries(methods)) place(server, t.name, `${g}.${m}`, m, v.description, v.schema, { legacy: v.legacy_name });
        for (const m of en ?? []) if (!methods[m]) errors.push(`${server}/${t.name}: method ${m} not expanded`);
      } else if (server === "cloudy-apps-drive-mcp" && t.name === "drive") {
        for (const [m, v] of Object.entries(methods ?? {})) {
          const params = Object.fromEntries((v.requires ?? []).map((k) => [k, { type: "string", description: `required by the ${v.backend} backend route ${v.route}`, required: true }]));
          const schema = { ...declaredSchema(params), additionalProperties: true, description: "Other optional keys are passed through to the drive backend route." };
          place(server, t.name, m, m, `Drive ${m}: ${v.backend} backend, route ${v.route}.${v.destructive ? " Destructive." : ""}`, schema, { destructive: v.destructive });
        }
        if (!methods) errors.push(`${server}/drive: no help output in the snapshot`);
      } else if (decl?.source || decl?.methods) {
        const src = decl.source ? loadSource(decl.source).methods : null;
        const list = src ?? decl.methods;
        for (const [m, v] of Object.entries(list)) place(server, t.name, m, m, v.description, src ? v.schema : declaredSchema(v.params));
        for (const m of en ?? []) if (!list[m]) errors.push(`${server}/${t.name}: backend method ${m} is not declared`);
        for (const m of Object.keys(list)) if (en && !en.includes(m)) errors.push(`${server}/${t.name}: declared method ${m} is not in the backend enum`);
      } else if (decl?.style === "flat_method_lines") {
        const lines = Object.fromEntries([...t.description.matchAll(/^\s+(\w+)\s+—\s+(.+)$/gm)].map((x) => [x[1], x[2]]));
        const props = { ...(t.inputSchema?.properties ?? {}) }; delete props.method;
        for (const m of en ?? []) {
          if (!lines[m]) errors.push(`${server}/${t.name}: method ${m} has no description line`);
          const own = Object.fromEntries(Object.entries(props).filter(([, p]) => {
            const pre = (p.description ?? "").match(/^([\w/]+):\s/);
            return !pre || pre[1].split("/").includes(m);
          }));
          place(server, t.name, m, m, `${lines[m] ?? ""}`.replace(/^./, (c) => c.toUpperCase()), { type: "object", properties: own, additionalProperties: false });
        }
      } else if (server === "google-workspace-mcp" && t.name.startsWith("workspace_")) {
        if (methods) {
          for (const [m, v] of Object.entries(methods)) place(server, t.name, m, m, v.description, v.parameters);
        } else {
          errors.push(`${server}/${t.name}: no per-method help in the snapshot (deploy the workspace help method, then re-run fetch-backends.mjs)`);
        }
      } else {
        place(server, t.name, t.name, undefined, t.description, t.inputSchema);
      }
    }
  }

  for (const w of rules.wrappers ?? []) {
    const sv = servers[w.target.server];
    tools.push({
      name: w.name, server: w.target.server, tool: w.target.tool, method: w.target.method, params_mode: sv.params_mode,
      access: w.access, identity: w.identity ?? (tools.find((t) => t.tool === w.target.tool && t.method === w.target.method)?.identity ?? sv.identity),
      keywords: w.keywords ?? "", base: w.description, note: "", input_schema: declaredSchema(w.params), template: w.template,
      legacy: [],
    });
  }

  // Tools the router serves itself (code/mcp/facade.ts): no backend, params_mode "local".
  for (const l of rules.local ?? []) {
    const sv = servers[l.server];
    if (!sv?.local) { errors.push(`${l.name}: '${l.server}' is not declared as a local server`); continue; }
    tools.push({
      name: l.name, server: l.server, tool: l.name, method: undefined, params_mode: "local",
      access: l.access, identity: l.identity ?? sv.identity, keywords: l.keywords ?? "", base: l.description, note: "",
      input_schema: declaredSchema(l.params), legacy: [],
    });
  }

  const seen = new Map();
  for (const t of tools) {
    if (seen.has(t.name)) errors.push(`duplicate tool name ${t.name} (${seen.get(t.name)} and ${t.server}/${t.tool}#${t.method ?? ""})`);
    seen.set(t.name, `${t.server}/${t.tool}#${t.method ?? ""}`);
    if (!t.base) errors.push(`${t.name}: empty backend description`);
    if (!t.input_schema || t.input_schema.type !== "object") errors.push(`${t.name}: missing input schema`);
  }
  if (errors.length) { const e = new Error(`gen-catalogue: ${errors.length} error(s):\n  ${errors.join("\n  ")}`); e.errors = errors; throw e; }

  const readonly = new Set(rules.readonly_groups);
  const out = tools.sort((a, b) => a.name.localeCompare(b.name)).map((t) => {
    const group = t.name.split(".").slice(0, -1).join(".") || t.name;
    const description = [
      endDot(t.base),
      t.note ? endDot(t.note) : "",
      `Access: ${ACCESS_TEXT[t.access]}.`,
      `Runs as: ${endDot(t.identity)}`,
      `Backend: ${t.server} tool ${t.tool}${t.method !== undefined ? ` method ${t.method}` : ""}${t.template ? ` (wrapper: ${JSON.stringify(t.template)})` : ""}.`,
      `Params: ${endDot(paramsLine(t.input_schema))}`,
    ].filter(Boolean).join(" ");
    return {
      name: t.name, group, domain: t.name.split(".")[0], access: t.access, readonly_group: readonly.has(group),
      summary: summaryOf(t.base), description, input_schema: t.input_schema, keywords: t.keywords,
      backend: { server: t.server, tool: t.tool, ...(t.method !== undefined ? { method: t.method } : {}), params_mode: t.params_mode, ...(t.template ? { template: t.template } : {}) },
      legacy: t.legacy,
    };
  });
  const groups = {};
  for (const t of out) { groups[t.group] ??= { count: 0, readonly: readonly.has(t.group), access: {} }; groups[t.group].count++; groups[t.group].access[t.access] = (groups[t.group].access[t.access] ?? 0) + 1; }
  const serverOut = Object.fromEntries(Object.entries(servers).map(([k, v]) => [k, { aliases: v.aliases ?? [], description: v.description, identity: v.identity, urls: v.urls, params_mode: v.params_mode, ...(v.local ? { local: true } : {}) }]));
  return {
    catalogue: { _warning: "GENERATED by src/catalogue/gen-catalogue.mjs from catalogue.rules.json + backends.snapshot.json + sources/. DO NOT EDIT.", schema: "c3-mcp-catalogue/v1", servers: serverOut, groups, aliased_raw_tools: aliased.sort(),
      snapshot_tools: Object.fromEntries(Object.entries(snap.servers).map(([k, v]) => [k, (v.tools ?? []).map((t) => t.name)])), tools: out },
  };
}

export function renderMd(cat) {
  const L = [];
  L.push("<!-- GENERATED by src/catalogue/gen-catalogue.mjs from src/catalogue/catalogue.rules.json. DO NOT EDIT. -->");
  L.push("# Fleet MCP router: tool catalogue (#2110)", "");
  L.push("Agents load ONE MCP server, the router `cloudy-all-mcp` (c3-pvt path `/cloudy-all-mcp/mcp`). Its tool list is fixed: `search_tools`, `describe_tool`, `call_tool`, `list_servers`.");
  L.push("Loop: `search_tools {query:\"grant gcp iam role\"}` -> `describe_tool {name:\"gcp.iam.grant_role\"}` -> `call_tool {name:\"gcp.iam.grant_role\", args:{...}}`. Raw backend tools stay callable as `call_tool {name:\"<server>/<tool>\", args:{...}}`.", "");
  L.push(`Tools: ${cat.tools.length} in ${Object.keys(cat.groups).length} groups. Access: read = changes nothing; write = changes fleet/app state; admin = credentials, IAM, repos, secrets or an arbitrary command.`, "");
  L.push("## Servers", "", "| server | aliases | identity | urls |", "|---|---|---|---|");
  for (const [k, v] of Object.entries(cat.servers)) L.push(`| ${k} | ${v.aliases.join(", ")} | ${v.identity} | ${v.urls.join("<br>")} |`);
  L.push("", "## Groups", "", "| group | tools | read-only group | access |", "|---|---|---|---|");
  for (const [g, v] of Object.entries(cat.groups).sort()) L.push(`| ${g} | ${v.count} | ${v.readonly ? "yes" : "no"} | ${Object.entries(v.access).map(([a, n]) => `${a} ${n}`).join(", ")} |`);
  L.push("", "## Tools", "");
  let cur = "";
  for (const t of cat.tools) {
    if (t.group !== cur) { cur = t.group; L.push(`### ${cur}`, ""); }
    L.push(`- **${t.name}** [${t.access}] ${t.description.replace(/\|/g, "\\|")}`);
  }
  L.push("", "## Raw tools reachable only by `<server>/<tool>` (aliases of catalogued methods)", "");
  for (const a of cat.aliased_raw_tools) L.push(`- ${a}`);
  return L.join("\n") + "\n";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { catalogue } = generate();
  const json = JSON.stringify(catalogue, null, 1) + "\n";
  const md = renderMd(catalogue);
  if (process.argv.includes("--check")) {
    const drift = [[OUT_JSON, json], [OUT_MD, md], [OUT_GO, json]].filter(([f, s]) => !existsSync(f) || readFileSync(f, "utf8") !== s).map(([f]) => f);
    if (drift.length) { console.error(`gen-catalogue --check: stale ${drift.join(", ")}; run node src/catalogue/gen-catalogue.mjs`); process.exit(1); }
    console.log(`gen-catalogue --check: ok (${catalogue.tools.length} tools)`);
  } else {
    writeFileSync(OUT_JSON, json); writeFileSync(OUT_MD, md); writeFileSync(OUT_GO, json);
    console.log(`wrote ${catalogue.tools.length} tools, ${Object.keys(catalogue.groups).length} groups, ${catalogue.aliased_raw_tools.length} aliased raw tools`);
  }
}
