// facade.ts — the router's agent-facing contract (#2110). No SDK import (unit-testable).
//
//   search_tools(query, limit)  -> ranked catalogue hits (search.ts), or a domain overview for a broad query
//   describe_tool(name)         -> one tool's full entry (description, access, identity, input schema, backend)
//   call_tool(name, args)       -> run one catalogued tool, or a raw backend tool named "<server>/<tool>"
//   list_servers()              -> the backends, aliases and catalogued tool counts
// Legacy names resolve too: "<server>/<tool>#<method>", the infra registry's dotted names (obs.debug.vps_gcloud),
// and every server alias (cloud-infra-mcp, cloud-mail-mcp, ...). The old list_tools/call stay on Router.
import { Router, fail, type RouterError } from "./router.ts";
import { SearchIndex, type CatTool, type Catalogue } from "./search.ts";
import { mailSwitches } from "./mail-switches.ts";

/** What the transport knows about one request (never taken from the arguments). */
export interface CallContext { meshDirect: boolean; idempotencyKey?: string }

export class Facade {
  readonly index: SearchIndex;
  private legacy = new Map<string, CatTool>();
  readonly cat: Catalogue;
  readonly router: Router;
  constructor(cat: Catalogue, router: Router) {
    this.cat = cat;
    this.router = router;
    this.index = new SearchIndex(cat);
    for (const t of cat.tools) {
      for (const l of t.legacy) this.legacy.set(l.toLowerCase(), t);
      const s = cat.servers[t.backend.server];
      for (const a of s?.aliases ?? []) for (const l of t.legacy) {
        if (l.startsWith(`${t.backend.server}/`)) this.legacy.set(`${a}/${l.slice(t.backend.server.length + 1)}`.toLowerCase(), t);
      }
    }
  }

  search(query: unknown, limit: unknown) {
    if (SearchIndex.isBroad(query)) return this.index.overview();
    return this.index.search(String(query), typeof limit === "number" ? limit : Number(limit ?? 5));
  }

  resolve(name: unknown): CatTool | { raw: { server: string; tool: string } } | RouterError {
    if (typeof name !== "string" || !name.trim()) return fail("name is required (find it with search_tools)");
    const k = name.trim().toLowerCase();
    const t = this.index.byName.get(k) ?? this.legacy.get(k);
    if (t) return t;
    const slash = name.indexOf("/");
    if (slash > 0 && !name.includes("#")) return { raw: { server: name.slice(0, slash).trim(), tool: name.slice(slash + 1).trim() } };
    const near = this.index.search(name, 5).results.map((r) => r.name);
    return fail(`unknown tool '${name}'.${near.length ? ` Closest: ${near.join(", ")}.` : ""} Use search_tools {query} first.`);
  }

  describe(name: unknown) {
    const t = this.resolve(name);
    if ("isError" in t) return t;
    if ("raw" in t) {
      return { name: `${t.raw.server}/${t.raw.tool}`, raw: true, note: "Raw backend tool (not catalogued under its own name). call_tool passes args straight through; the backend validates them. Prefer the catalogued names from search_tools." };
    }
    const s = this.cat.servers[t.backend.server];
    return {
      name: t.name, group: t.group, access: t.access, read_only_group: t.readonly_group,
      description: t.description, input_schema: t.input_schema,
      backend: { ...t.backend, server_aliases: s?.aliases ?? [] }, legacy_names: t.legacy,
      example: { tool: "call_tool", arguments: { name: t.name, args: exampleArgs(t.input_schema) } },
    };
  }

  /** Build the backend call (exported for tests): server, tool and the backend's own argument shape. */
  backendCall(t: CatTool, args: Record<string, unknown>): { server: string; tool: string; args: Record<string, unknown> } | RouterError {
    const b = t.backend;
    let a: Record<string, unknown> = args;
    if (b.template) {
      const v = validate(t.input_schema, args);
      if (v) return fail(`${t.name}: ${v}`);
      const out: Record<string, unknown> = {};
      for (const [k, tpl] of Object.entries(b.template)) out[k] = tpl.replace(/\{(\w+)\}/g, (_, p) => String(args[p]));
      a = out;
    }
    switch (b.params_mode) {
      case "direct": return { server: b.server, tool: b.tool, args: a };
      case "object": return { server: b.server, tool: b.tool, args: { method: b.method, params: a } };
      case "json_string": return { server: b.server, tool: b.tool, args: { method: b.method, params: JSON.stringify(a) } };
      case "flat": return { server: b.server, tool: b.tool, args: { ...a, method: b.method } };
      default: return fail(`${t.name}: unknown params_mode ${b.params_mode}`);
    }
  }

  async call(name: unknown, args: unknown, ctx: CallContext = { meshDirect: false }): Promise<unknown> {
    if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return fail("args must be an object");
    const a = (args ?? {}) as Record<string, unknown>;
    const t = this.resolve(name);
    if ("isError" in t) return t;
    if ("raw" in t) return this.router.call(t.raw.server, t.raw.tool, a, { key: ctx.idempotencyKey });
    // Tools the router serves itself (params_mode local): no backend call.
    if (t.backend.params_mode === "local") {
      if (t.name === "mail.intel.switches") return mailSwitches(a, { meshDirect: ctx.meshDirect, bearer: process.env.ROUTER_BEARER || process.env.FLEET_BEARER });
      return fail(`${t.name}: the router has no handler for this local tool`);
    }
    const c = this.backendCall(t, a);
    if ("isError" in c) return c;
    return this.router.call(c.server, c.tool, c.args, { read: t.access === "read", key: ctx.idempotencyKey });
  }

  listServers() {
    const counts: Record<string, number> = {};
    for (const t of this.cat.tools) counts[t.backend.server] = (counts[t.backend.server] ?? 0) + 1;
    return {
      servers: Object.entries(this.cat.servers).map(([name, s]) => ({ name, aliases: s.aliases, description: s.description, catalogued_tools: counts[name] ?? 0 })),
      total_tools: this.cat.tools.length,
      hint: "search_tools {query} finds a tool across every server; raw backend tools: call_tool {name:\"<server>/<tool>\"}.",
    };
  }
}

/** Minimal JSON-schema check for wrapper params (required, type string, pattern, no unknown keys). */
export function validate(schema: Record<string, any>, args: Record<string, unknown>): string | null {
  const props = schema.properties ?? {};
  for (const r of schema.required ?? []) if (args[r] === undefined || args[r] === "") return `missing required param '${r}'`;
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) { if (schema.additionalProperties === false) return `unknown param '${k}'`; continue; }
    if (p.type === "string" && typeof v !== "string") return `param '${k}' must be a string`;
    if (p.pattern && !new RegExp(p.pattern).test(String(v))) return `param '${k}' does not match ${p.pattern}`;
  }
  return null;
}

function exampleArgs(schema: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of schema.required ?? []) out[r] = `<${schema.properties?.[r]?.type ?? "value"}>`;
  return out;
}
