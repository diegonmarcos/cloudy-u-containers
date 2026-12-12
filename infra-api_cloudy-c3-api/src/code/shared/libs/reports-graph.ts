/**
 * #1978 G1-G3: the graph routes over a published c3-report/v1 body. Pure (no fastify, no fetch), so the tester (src/test-reports-graph.ts)
 * runs it with plain `node`. The SOURCE of every graph is the report body the engines publish to cloud-data (the same body
 * GET /reports/data/:family proxies): its `checks[]` (id, layer, entity, status, needs, explained_by, confidence, vantage, code) and its
 * `attribution.roots`. Nothing is probed here and nothing is stored: the graph is a view of one published report.
 *
 *   G1  GET /reports/graph/:family                  the whole dependency graph: nodes, needs edges, roots, layers
 *   G2  GET /reports/graph/:family/check/:id        one check: needs, needed_by, the causal chain to its root, what its root explains
 *   G3  GET /reports/graph/:family/layers           one light per layer with the six counts (health-core graph::layer_light, same rules)
 *
 * Response envelope: `schema: "c3-graph/v1"`, `family`, `source` (the report's schema, engine, run id, finish time, status, vantage).
 * A body that is not a c3-report/v1 envelope is refused with 422 by the route (engine-specific families such as cloud_url_health).
 */

export const GRAPH_SCHEMA = "c3-graph/v1";

/** The families the graph routes serve: the c3-report/v1 ones the X-ray engines publish (the fixed two and the per-subject families). */
export const GRAPH_FIXED_FAMILIES = ["cloud_xray_full", "cloud_health_layers"] as const;
const GRAPH_SUBJECT_RE = /^cloud_xray_(vm|service|device)_([A-Za-z0-9_.-]{1,64})$/;

export function graphFamilyOk(family: string): boolean {
  if ((GRAPH_FIXED_FAMILIES as readonly string[]).includes(family)) return true;
  const m = GRAPH_SUBJECT_RE.exec(family);
  return m !== null && !m[2].includes("..");
}

/** A check id as the engines write it (`vms.alive:oci-apps`, `containers.up:oci-apps/caddy`, `mesh.hub:wg0`, `lights.private:gitea@v6`). */
export const CHECK_ID_RE = /^[A-Za-z0-9_.:\/@{}-]{1,160}$/;

/** The cloud-xray layer order (infra-obs_reports engine.rs `layers()`: lowest rank = most fundamental). Unknown layers follow, in first-seen order. */
export const LAYER_RANK: Record<string, number> = { vms: 1, mesh: 2, resources: 3, system: 4, containers: 5, services: 6 };

export type Status = "ok" | "warn" | "down" | "pending" | "blind" | "not_served" | "gated";
const STATUSES: readonly string[] = ["ok", "warn", "down", "pending", "blind", "not_served", "gated"];

export interface Check {
  id: string;
  layer: string;
  entity: { kind: string; id: string };
  name: string;
  status: Status;
  confidence: string;
  vantage: string;
  code: number | null;
  needs: string[];
  explained_by: string | null;
}

export interface Report {
  schema: string;
  engine: string;
  run: { id: string; finished: string; vantage: string };
  status: string;
  checks: Check[];
  roots: string[];
  layerTitles: Record<string, string>;
}

export type Parsed = { report: Report } | { error: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);

/** A published body as text -> the parts of the c3-report/v1 envelope the graph needs, or why it is not one. */
export function parseReport(text: string): Parsed {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return { error: "the published body is not JSON" }; }
  if (!isObj(j) || j.schema !== "c3-report/v1") return { error: "the published body is not a c3-report/v1 report" };
  if (!Array.isArray(j.checks)) return { error: "the c3-report/v1 body has no checks[]" };
  const checks: Check[] = [];
  const seen = new Set<string>();
  for (const raw of j.checks) {
    if (!isObj(raw) || typeof raw.id !== "string" || raw.id === "") return { error: "a check without an id" };
    if (seen.has(raw.id)) return { error: `duplicate check id ${raw.id}` };
    seen.add(raw.id);
    const st = str(raw.status, "pending");
    const ent = isObj(raw.entity) ? raw.entity : {};
    checks.push({
      id: raw.id,
      layer: str(raw.layer),
      entity: { kind: str(ent.kind), id: str(ent.id) },
      name: str(raw.name, raw.id),
      // the envelope's "unknown" is the phone's Blind (health-core Status::parse); anything unrecognised is pending
      status: (st === "unknown" ? "blind" : STATUSES.includes(st) ? st : "pending") as Status,
      confidence: str(raw.confidence, "measured"),
      vantage: str(raw.vantage),
      code: typeof raw.code === "number" ? raw.code : null,
      needs: Array.isArray(raw.needs) ? raw.needs.filter((n): n is string => typeof n === "string") : [],
      explained_by: typeof raw.explained_by === "string" ? raw.explained_by : null,
    });
  }
  const run = isObj(j.run) ? j.run : {};
  const attr = isObj(j.attribution) ? j.attribution : {};
  const titles: Record<string, string> = {};
  if (Array.isArray(j.sections)) for (const s of j.sections) if (isObj(s) && typeof s.layer === "string" && typeof s.title === "string" && s.layer !== "" && !(s.layer in titles) && s.id === s.layer) titles[s.layer] = s.title;
  return {
    report: {
      schema: "c3-report/v1",
      engine: str(j.engine),
      run: { id: str(run.id), finished: str(run.finished), vantage: str(run.vantage) },
      status: str(j.status),
      checks,
      roots: Array.isArray(attr.roots) ? attr.roots.filter((r): r is string => typeof r === "string") : [],
      layerTitles: titles,
    },
  };
}

/** down, blind or gated: a failing reading for attribution (health-core Status::failing). */
export function failing(s: Status): boolean { return s === "down" || s === "blind" || s === "gated"; }

export function source(r: Report) {
  return { schema: r.schema, engine: r.engine, run_id: r.run.id, finished: r.run.finished, status: r.status, vantage: r.run.vantage };
}

/** Layers present in the report, lowest rank first; the unknown ones after, in the order their first check appears. */
export function layerOrder(r: Report): string[] {
  const first: string[] = [];
  for (const c of r.checks) if (c.layer !== "" && !first.includes(c.layer)) first.push(c.layer);
  const rank = (l: string) => (l in LAYER_RANK ? LAYER_RANK[l] : 1000 + first.indexOf(l));
  return [...first].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

function node(c: Check, roots: Set<string>) {
  return {
    id: c.id, layer: c.layer, entity: c.entity, name: c.name, status: c.status, confidence: c.confidence, vantage: c.vantage,
    code: c.code, explained_by: c.explained_by, root: roots.has(c.id),
  };
}

function byId(r: Report): Map<string, Check> { return new Map(r.checks.map((c) => [c.id, c])); }

/** G1: the whole graph. Options: `layer` keeps one layer's nodes (edges whose both ends remain), `failingOnly` keeps failing nodes (and only their edges). */
export function graphOf(family: string, r: Report, opts: { layer?: string; failingOnly?: boolean } = {}) {
  const roots = new Set(r.roots);
  const ids = byId(r);
  let keep = r.checks;
  if (opts.layer) keep = keep.filter((c) => c.layer === opts.layer);
  if (opts.failingOnly) keep = keep.filter((c) => failing(c.status));
  const kept = new Set(keep.map((c) => c.id));
  const edges: { from: string; to: string; kind: "needs"; failing: boolean }[] = [];
  for (const c of keep) {
    for (const n of c.needs) {
      // an edge to a need that is not a check of the report is dropped (health-core topo ignores it too); one filtered out by the options is dropped with it
      const t = ids.get(n);
      if (t && kept.has(n)) edges.push({ from: c.id, to: n, kind: "needs", failing: failing(t.status) });
    }
  }
  const nodes = keep.map((c) => node(c, roots));
  return {
    schema: GRAPH_SCHEMA, family, source: source(r), nodes, edges,
    roots: r.roots.filter((x) => kept.has(x)),
    layers: layerOrder(r).filter((l) => !opts.layer || l === opts.layer),
    counts: { nodes: nodes.length, edges: edges.length, failing: keep.filter((c) => failing(c.status)).length, roots: r.roots.filter((x) => kept.has(x)).length },
  };
}

/** The shortest path over `needs` from [from] to [to] through failing checks only (both ends included); [] when none. */
export function pathOver(r: Report, from: string, to: string): string[] {
  const ids = byId(r);
  if (!ids.has(from) || !ids.has(to)) return [];
  if (from === to) return [from];
  const prev = new Map<string, string>([[from, ""]]);
  let q = [from];
  while (q.length) {
    const nx: string[] = [];
    for (const cur of q) {
      for (const n of ids.get(cur)!.needs) {
        const c = ids.get(n);
        if (!c || prev.has(n) || !failing(c.status)) continue;
        prev.set(n, cur);
        if (n === to) {
          const out = [n];
          for (let p = cur; p !== ""; p = prev.get(p)!) out.unshift(p);
          return out;
        }
        nx.push(n);
      }
    }
    q = nx;
  }
  return [];
}

/** G2: one check with its neighbourhood and cause. `chain` runs from the check to its root (a root has [id]; a check that is not failing has []). */
export function checkView(family: string, r: Report, id: string) {
  const ids = byId(r);
  const c = ids.get(id);
  if (!c) return null;
  const roots = new Set(r.roots);
  const needs = c.needs.map((n) => ids.get(n)).filter((x): x is Check => x !== undefined);
  const neededBy = r.checks.filter((o) => o.needs.includes(id));
  // the root of this check: itself when it is one, else what the attribution explained it by
  const root = !failing(c.status) ? null : c.explained_by ?? (roots.has(id) || c.status === "down" ? id : null);
  let chain: string[] = [];
  if (failing(c.status)) {
    if (root === null || root === id) chain = [id];
    else {
      const p = pathOver(r, id, root);
      chain = p.length ? p : [id, root];   // the attribution names a root the needs do not reach (a subset report): keep the two ends, never invent a hop
    }
  }
  const explains = root === null ? [] : r.checks.filter((o) => o.id !== root && o.explained_by === root).map((o) => o.id);
  return {
    schema: GRAPH_SCHEMA, family, source: source(r),
    check: node(c, roots),
    needs: needs.map((n) => node(n, roots)),
    needed_by: neededBy.map((n) => node(n, roots)),
    chain, root, explains,
  };
}

export type Light = "red" | "red_hollow" | "amber" | "green" | "grey";

/** health-core graph::layer_light: the light of one layer and its six counts. */
export function layerLight(layer: string, checks: Check[]) {
  const own = checks.filter((c) => c.layer === layer);
  const layerOf = new Map(checks.map((c) => [c.id, c.layer]));
  const k = { ok: 0, warn: 0, down: 0, caused: 0, blocked: 0, not_served: 0 };
  for (const c of own) {
    if (c.status === "ok") k.ok++;
    else if (c.status === "warn") k.warn++;
    else if (c.status === "down" && c.explained_by !== null) k.caused++;
    else if (c.status === "down") k.down++;
    else if (c.status === "gated") k.blocked++;
    else if (c.status === "not_served") k.not_served++;
  }
  const downs = own.filter((c) => c.status === "down");
  const rootHere = downs.some((c) => c.explained_by === null || layerOf.get(c.explained_by) === layer);
  let light: Light;
  if (rootHere) light = "red";
  else if (downs.length > 0) light = "red_hollow";
  else if (own.some((c) => c.status === "warn" || c.status === "blind" || c.status === "gated")) light = "amber";
  else if (own.length > 0 && own.every((c) => c.status === "ok")) light = "green";
  else light = "grey";
  return { light, counts: k };
}

/** G3: one light per layer (rank order) with the six counts, the layer's roots and its title when the report carries one. */
export function layersView(family: string, r: Report) {
  const roots = new Set(r.roots);
  const layers = layerOrder(r).map((l) => {
    const { light, counts } = layerLight(l, r.checks);
    const own = r.checks.filter((c) => c.layer === l);
    return {
      layer: l,
      title: r.layerTitles[l] ?? l,
      rank: l in LAYER_RANK ? LAYER_RANK[l] : null,
      light, counts,
      checks: own.length,
      roots: own.filter((c) => roots.has(c.id)).map((c) => c.id),
    };
  });
  return { schema: GRAPH_SCHEMA, family, source: source(r), layers };
}
