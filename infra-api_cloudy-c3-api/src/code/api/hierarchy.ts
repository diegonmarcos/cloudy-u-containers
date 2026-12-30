/**
 * The cloudy-c3-api route tree (#1495): every route is served at its legacy path (unchanged, an alias forever for one release) AND under
 * its place in the Cloud-C3 app's hierarchy, `/<section>/<group>/<page>/<legacy path>`, e.g. GET /ops/orch/flow/workflows/gha ==
 * GET /workflows/gha. The tree is the ONE declared hierarchy (shared/c3-hierarchy.json, generated in cloudy-u-android ac_cloud-c3/data by
 * gen_c3_hierarchy.py from the app's build.json plus the declared node -> route/tool mapping; shared byte-equal with cloudy-c3-mcp, pinned
 * by sha256 in test-hierarchy.ts). A tree path is rewritten to the legacy path BEFORE routing (Fastify rewriteUrl), so auth, schemas and
 * handlers see the legacy route; a tree path whose remainder the page does not own is not rewritten and stays a 404.
 * Containers pages scope the same data by project (/containers/<project>/table/services?kind=mcp: the Filters row), see filterServices.
 * Pure and dependency-free: the tester runs it with node alone.
 */
import { readFileSync } from "node:fs";

export interface HNode { id: string; label: string; children?: HNode[]; api?: string[]; mcp?: string[]; same_as?: string }
export interface Hier { version: number; sections: HNode[]; containers: ContainersDecl }
export interface Kind { id: string; label: string; name_suffix: string[]; name_contains: string[]; category_prefix: string[] }
export interface Project { id: string; label: string; folder_prefix: string[]; name_prefix: string[] }
export interface ContainersDecl { default_project: string; projects: Project[]; name_overrides: Record<string, string>; default_kind: string; filters: Kind[] }
export interface Leaf { path: string; label: string; api: string[]; same_as?: string }

export const HIERARCHY_URL = new URL("../shared/c3-hierarchy.json", import.meta.url);

export function loadHierarchy(url: URL = HIERARCHY_URL): Hier {
  return JSON.parse(readFileSync(url, "utf8")) as Hier;
}

export function leaves(h: Hier): Map<string, Leaf> {
  const out = new Map<string, Leaf>();
  const walk = (nodes: HNode[], pre: string) => {
    for (const n of nodes) {
      const path = pre + n.id;
      if (n.children?.length) walk(n.children, path + "/");
      else out.set(path, { path, label: n.label, api: n.api ?? [], same_as: n.same_as });
    }
  };
  walk(h.sections, "");
  return out;
}

const segs = (p: string) => p.split("/").filter(Boolean);

/** A route pattern: `:x` is one segment, a trailing `*` is one or more segments, anything else is literal. */
export function routeMatches(pattern: string, path: string): boolean {
  const a = segs(pattern);
  const b = segs(path);
  if (a[a.length - 1] === "*") return b.length >= a.length && a.slice(0, -1).every((x, i) => x.startsWith(":") || x === b[i]);
  return a.length === b.length && a.every((x, i) => x.startsWith(":") || x === b[i]);
}

/** More literal segments first, an exact pattern before a wildcard one. */
function score(pattern: string): number {
  const a = segs(pattern);
  return a.filter((x) => !x.startsWith(":") && x !== "*").length * 2 + (pattern.endsWith("*") ? 0 : 1);
}

/** The leaf that owns a legacy route path: the most specific matching pattern. */
export function ownerOfRoute(h: Hier, path: string): string | null {
  let best: { path: string; s: number } | null = null;
  for (const l of leaves(h).values()) {
    for (const p of l.api) {
      if (routeMatches(p, path) && (!best || score(p) > best.s)) best = { path: l.path, s: score(p) };
    }
  }
  return best?.path ?? null;
}

/** The canonical (tree) path of a legacy route path, or null when no node owns it. */
export function canonicalPath(h: Hier, legacy: string): string | null {
  const o = ownerOfRoute(h, legacy);
  return o ? `/${o}${legacy.startsWith("/") ? "" : "/"}${legacy}` : null;
}

export interface Rewrite { url: string; scope?: { project: string } }

/**
 * Rewrite a tree URL to its legacy URL (query kept). A URL that is not under a tree prefix, or whose remainder the page does not own,
 * is returned unchanged. A Containers project page other than the base adds `project=<id>` to the query.
 */
/**
 * #2168 Stores is Workflows | Releases | Deployments (two rows: groups `workflows`, `releases`, `deployments`, each holding its pages, e.g.
 * stores/workflows/stores_builds). A tree path written the OLD way keeps serving: the pre-#2151 groups (progress, pipeline, registries, cicd), the
 * #2151 top page `stores_workflow` and its nested leaves (stores/stores_workflow/commits, stores/stores_deployments/drift, ...) are rewritten to the page's new place.
 */
const STORES_TOP: Record<string, string> = {
  stores_workflows: "workflows", stores_commits: "workflows", stores_queues: "workflows", stores_builds: "workflows", stores_containers: "workflows",
  stores_releases: "releases", stores_images: "releases", stores_release_topology: "releases",
  stores_deployments: "deployments", stores_deploy_history: "deployments",
};
/** old page id -> the page that took its place */
const OLD_STORES_PAGE: Record<string, string> = {
  stores_home: "stores_workflows", stores_workflows: "stores_workflows", stores_dagu: "stores_workflows", stores_agents: "stores_workflows", stores_builds: "stores_builds",
  stores_installs: "stores_deployments", stores_deployments_drift: "stores_deployments", stores_deploys: "stores_deploy_history",
  stores_gh_releases: "stores_releases", stores_releases_binaries: "stores_releases", stores_ghcr: "stores_images",
  stores_workflow_commits: "stores_commits", stores_workflow_queue: "stores_queues", stores_workflow_apps: "stores_containers",
};
const OLD_STORES_GROUPS = new Set(["progress", "pipeline", "registries", "cicd", "stores_workflow"]);
/** #2151 nested leaves, `<top page>/<leaf>` */
const OLD_STORES_LEAF: Record<string, string> = {
  "stores_deployments/drift": "stores_deployments", "stores_releases/binaries": "stores_releases",
  "stores_workflow/commits": "stores_commits", "stores_workflow/queue": "stores_queues", "stores_workflow/apps": "stores_containers",
};

/** #2468 #2469 Infra was regrouped (Providers, Hosts, Storage) and the VPN tiers moved under Tunnels: a page's old tree path keeps serving. */
const MOVED: Array<[string, string]> = [
  ["infra/apis/api_ai", "infra/prov_services/api_ai"], ["infra/apis/api_scraper", "infra/prov_services/api_scraper"], ["infra/apis/api_endpoints", "infra/prov_self/api_endpoints"],
  ["infra/bare/machines", "infra/hosts_kernel/machines"], ["infra/bare/node_python", "infra/hosts_container/node_python"], ["infra/bare/serverless", "infra/hosts_container/serverless"],
  ["stores/deployments/stores_drift", "stores/deployments/stores_deployments"], // #2481 Deployed is a subpage of Containers
  ["infra/bare/providers", "infra/prov_services/providers"], ["infra/bare/storage", "infra/st_shared/storage"], ["infra/domains_row", "infra/prov_domains"], ["infra/personal", "infra/hosts_users"],
  ...["vpn_t0", "vpn_t1", "vpn_t2", "vpn_t3"].map((t): [string, string] => [`network/vpn/${t}`, `network/vpn/vpn_tunnels/${t}`]),
];

function movedSegs(s: string[]): string[] {
  for (const [from, to] of MOVED) {
    const f = from.split("/");
    if (f.every((x, i) => s[i] === x)) return [...to.split("/"), ...s.slice(f.length)];
  }
  return s;
}

/** #2137 the Orch section was renamed Stores (ids `orch` -> `stores`, `orch_<page>` -> `stores_<page>`): a tree path written with the old names keeps serving. */
export function renamedSegs(s: string[]): string[] {
  const r = s[0] !== "orch" ? s : s.map((x, i) => (i === 0 ? "stores" : i === 2 && x.startsWith("orch_") ? "stores_" + x.slice(5) : x));
  if (r[0] !== "stores" || r.length < 3) return r;
  const leaf = OLD_STORES_LEAF[`${r[1]}/${r[2]}`];
  if (leaf) return [r[0], STORES_TOP[leaf], leaf, ...r.slice(3)];
  const page = OLD_STORES_GROUPS.has(r[1]) ? OLD_STORES_PAGE[r[2]] : undefined;
  if (page) return [r[0], STORES_TOP[page], page, ...r.slice(3)];
  return r;
}

export function rewriteTreeUrl(h: Hier, url: string, ls: Map<string, Leaf> = leaves(h)): string {
  const q = url.indexOf("?");
  const path = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? "" : url.slice(q);
  const s = movedSegs(renamedSegs(segs(path)));
  if (!s.length) return url;
  // the longest tree prefix first: a leaf is 1 (home), 2, 3 or (nested pages: Projects > ... > Mail > Stack, #2149 Stores > Factory > By host > Catalog) any number of segments
  for (let n = s.length - 1; n >= 1; n--) {
    const prefix = s.slice(0, n).join("/");
    const leaf = ls.get(prefix);
    if (!leaf) continue;
    const legacy = "/" + s.slice(n).join("/");
    const owner = ownerOfRoute(h, legacy);
    const base = leaf.same_as ?? leaf.path;
    if (owner !== base) return url;
    const scoped = leaf.same_as && s[0] === "containers" ? `${query ? query + "&" : "?"}project=${encodeURIComponent(s[1])}` : query;
    return legacy + scoped;
  }
  return url;
}

// ── Containers: the project tabs and the Filters row ──────────────────────────────────────────────────────────────

/** The kind (Filters row) of a container: the first filter whose name rule matches, else the first whose category prefix matches, else the default. */
export function kindOf(c: ContainersDecl, name: string, category = ""): string {
  const byName = c.filters.find((f) => f.name_suffix.some((x) => name.endsWith(x)) || f.name_contains.some((x) => name.includes(x)));
  if (byName) return byName.id;
  const byCat = c.filters.find((f) => category && f.category_prefix.some((x) => category.startsWith(x)));
  return byCat?.id ?? c.default_kind;
}

/** The project (tab) of a container: its explicit override, else the first project whose folder or name prefix matches, else the default. */
export function projectOf(c: ContainersDecl, name: string, folder = ""): string {
  const o = c.name_overrides[name];
  if (o) return o;
  const p = c.projects.find((x) => x.folder_prefix.some((f) => folder.startsWith(f)) || x.name_prefix.some((f) => name.startsWith(f)));
  return p?.id ?? c.default_project;
}

/** `?project=<id>&kind=<id>` on a list of services; `all` or no value keeps everything. */
export function filterServices<T extends { name: string; category?: string }>(
  c: ContainersDecl, list: T[], q: { project?: string; kind?: string }, folderOf: (name: string) => string = () => "",
): T[] {
  return list.filter((x) =>
    (!q.project || q.project === "all" || projectOf(c, x.name, folderOf(x.name)) === q.project)
    && (!q.kind || q.kind === "all" || kindOf(c, x.name, x.category) === q.kind));
}
