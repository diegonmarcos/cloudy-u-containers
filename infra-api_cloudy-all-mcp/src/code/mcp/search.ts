// search.ts — the router's search index over the generated catalogue (#2110). No SDK import (unit-testable).
//
// Ranked keyword search: every query word scores against the tool name segments (strongest), its search
// keywords, its group, its one-line summary and finally its full description. Results are capped (default 5,
// max 10) and trimmed to name + access + one-line summary + input schema; describe_tool gives the full entry.
// A broad query ("", "*", "all", "tools", "list") returns a per-domain overview with counts, never the tools.

export interface CatTool {
  name: string;
  group: string;
  domain: string;
  access: "read" | "write" | "admin";
  readonly_group: boolean;
  summary: string;
  description: string;
  input_schema: Record<string, unknown>;
  keywords: string;
  backend: { server: string; tool: string; method?: string; params_mode: string; template?: Record<string, string> };
  legacy: string[];
}

export interface CatServer { aliases: string[]; description: string; identity: string; urls: string[]; params_mode: string; local?: boolean }

export interface Catalogue {
  servers: Record<string, CatServer>;
  groups: Record<string, { count: number; readonly: boolean; access: Record<string, number> }>;
  aliased_raw_tools: string[];
  snapshot_tools: Record<string, string[]>;
  tools: CatTool[];
}

export const LIMIT_DEFAULT = 5;
export const LIMIT_MAX = 10;
const BROAD = new Set(["", "*", "all", "tools", "list", "everything", "help", "?"]);
const STOP = new Set(["a", "an", "the", "to", "of", "for", "on", "in", "by", "with", "and", "or", "my", "me", "all", "some", "how", "do", "i", "is", "what", "which", "tool", "tools"]);
// Small synonym map: the words agents use -> the words the catalogue uses.
const SYN: Record<string, string[]> = {
  android: ["phone"], device: ["phone"], mobile: ["phone"], package: ["apps"], packages: ["apps"], app: ["apps"],
  google: ["gcp", "workspace"], gcloud: ["gcp"], oracle: ["oci"], cf: ["cloudflare"], gh: ["github"], ci: ["actions", "github"],
  container: ["docker"], containers: ["docker"], machine: ["vm"], server: ["vm"], email: ["mail"], gmail: ["mail", "gmail"],
  add: ["grant"], give: ["grant"], remove: ["revoke"], permission: ["iam", "role"], permissions: ["iam", "role"],
  restart: ["restart"], logs: ["logs", "logcat"], log: ["logs", "logcat"], shell: ["shell", "exec"], run: ["run", "exec"],
};

const norm = (w: string) => w.toLowerCase().replace(/[^a-z0-9]/g, "");
const stem = (w: string) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

interface Doc { t: CatTool; name: Set<string>; kw: Set<string>; group: Set<string>; summary: Set<string>; full: Set<string> }
const set = (s: string) => new Set(words(s).map(stem));

export class SearchIndex {
  readonly docs: Doc[];
  readonly byName = new Map<string, CatTool>();
  readonly cat: Catalogue;
  constructor(cat: Catalogue) {
    this.cat = cat;
    this.docs = cat.tools.map((t) => ({
      t, name: set(t.name.replace(/_/g, " ")), kw: set(t.keywords), group: set(t.group), summary: set(t.summary), full: set(t.description),
    }));
    for (const t of cat.tools) this.byName.set(t.name.toLowerCase(), t);
  }

  static isBroad(query: unknown): boolean {
    return typeof query !== "string" || BROAD.has(query.trim().toLowerCase());
  }

  overview() {
    const domains: Record<string, { tools: number; groups: Record<string, number> }> = {};
    for (const [g, v] of Object.entries(this.cat.groups)) {
      const d = g.split(".")[0];
      domains[d] ??= { tools: 0, groups: {} };
      domains[d].tools += v.count;
      domains[d].groups[g] = v.count;
    }
    return {
      overview: true,
      total_tools: this.cat.tools.length,
      domains,
      hint: "Search a specific need, e.g. search_tools {query:\"grant gcp iam role\"} or {query:\"list phone apps\"}; then describe_tool and call_tool.",
    };
  }

  search(query: string, limit: number = LIMIT_DEFAULT) {
    const n = Math.max(1, Math.min(LIMIT_MAX, Math.floor(Number.isFinite(limit) ? limit : LIMIT_DEFAULT)));
    const q = words(query).map(norm).filter((w) => w && !STOP.has(w));
    const exact = this.byName.get(query.trim().toLowerCase());
    const scored: Array<{ d: Doc; s: number }> = [];
    for (const d of this.docs) {
      let s = 0, hit = 0;
      for (const w0 of q) {
        let best = 0;
        for (const w of [w0, ...(SYN[w0] ?? [])].map(stem)) {
          const v = d.name.has(w) ? 6 : d.kw.has(w) ? 4 : d.group.has(w) ? 3 : d.summary.has(w) ? 2 : d.full.has(w) ? 1 : 0;
          best = Math.max(best, w === stem(w0) ? v : v * 0.8);
        }
        if (best) hit++;
        s += best;
      }
      if (!hit) continue;
      if (hit === q.length) s += 5; // every word matched
      if (d.t === exact) s += 100;
      scored.push({ d, s });
    }
    scored.sort((a, b) => b.s - a.s || a.d.t.name.length - b.d.t.name.length || a.d.t.name.localeCompare(b.d.t.name));
    return {
      query,
      total_matches: scored.length,
      results: scored.slice(0, n).map(({ d }) => ({
        name: d.t.name, access: d.t.access, summary: d.t.summary, input_schema: d.t.input_schema,
      })),
      ...(scored.length > n ? { more: `${scored.length - n} more; refine the query or raise limit (max ${LIMIT_MAX})` } : {}),
      next: "describe_tool {name} for the full description, identity and params; then call_tool {name, args}.",
    };
  }
}
