// #2119 the alert channel catalogue: ONE channel per fleet Android app, per website (own public domain or a Pages
// site), per web service (HTTP health endpoint, no own domain) and per infra ntfy topic. Pure: the generator
// (gen-alert-channels.ts) passes the fleet declarations in, the route and the probe engine read the emitted
// api/alert-channels.json. No import, so `node` runs it as it is (test-alert-channels.ts).
//
// Topics: infra channels keep their registry topic, c3 layout channels have their own name as topic (#2398); app / website / web-service channels carry no topic here, only
// `topic_key` (= the channel id): cloudy-c3-api derives the unguessable topic from it with its server-held key
// (alert-channels.ts topicFor), so no repo ever holds one.

export type Section = "apps" | "websites" | "infra" | "c3";
export type ChannelKind = "app" | "website" | "pages" | "web-service" | "infra" | "c3-channel";
// owned:false = the mesh name has no owned DNS row, so it falls to the zone wildcard (the hub) and is probed at the wg0 address
// of `vm` (deploy.host) instead; held:true = the service is on build.ship_hold on purpose, so it is never probed (unknown, with the reason).
export interface Probe { kind: "http" | "tls" | "release" | "crash_rate"; url?: string; host?: string; app?: string; via?: string; owned?: false; vm?: string; held?: true }
export interface Channel {
  id: string;
  section: Section;
  kind: ChannelKind;
  name: string;
  label: string;
  group: string;
  desc: string;
  source: string;
  retired?: boolean;
  topic?: string;
  topic_key?: string;
  /** the legacy ntfy topics a c3 layout channel replaces (#2201): the old names still resolve to it */
  aliases?: string[];
  /** #2215 the former catalogue ids of a renamed c3 layout channel (c3:c3_obsv_health): Cloud C3's stored unread state follows the rename.
   *  #2243 present on every row (empty when the row was never renamed) */
  legacy_ids?: string[];
  /** #2243 the address a website or Pages row is named by (chat_tree SVC-WEBSITES rule `address`): the mesh alias of the public first label when
   *  declared (mesh first), else the first public domain; the Cloud Chat display is "Svc-Web: <address>" */
  address?: string;
  /** #2215 the Cloud Chat channel of the row (its slug) and its folder path in the declared chat_tree (labels, root first) */
  channel?: string;
  path?: string[];
  /** #2243 the default rule: every channel belongs to a project (the top-level tree node's project) and a group (the label of the node that files it) */
  chat_project?: string;
  chat_group?: string;
  containers?: string[];
  probes: Probe[];
}
export interface Skipped { id: string; source: string; why: string }
export interface Catalogue {
  _doc: string;
  version: 1;
  ntfy_base: string;
  ntfy_vm: string;
  ntfy_port: number;
  rss_base: string;
  web_base: string;
  config: Record<string, unknown>;
  counts: Record<Section, number> & { total: number; by_kind: Record<string, number> };
  /** #2215 the declared channel tree (cloudy-t-infra notify-policy.json#chat_tree, via build-notify.json), served by GET /alerts/channels */
  tree?: ChatTree;
  channels: Channel[];
  skipped: Skipped[];
}
export interface TreeRule { prefix?: string; suffix?: string; display?: string; source?: string; [k: string]: unknown }
export interface TreeNode { id: string; label: string; project?: string; children?: TreeNode[]; members?: TreeRule[] }
export interface ChatTree { version?: number; separator?: string; nodes: TreeNode[]; unfiled?: { id: string; label: string }; [k: string]: unknown }
export interface ApkDecl { label: string; package: string; dir?: string | null; release_url?: string | null; retired?: boolean; backends?: Array<{ id: string; url: string | null; why?: string }> }
export interface ServiceDecl { dir: string; build: Record<string, any> }

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const domainsOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).map((d) => String(d).trim().toLowerCase()).filter((d) => d && !d.includes(".mesh.") && !d.includes("*"));
const healthPathOf = (v: unknown): string | null => {
  const s = str(v) ?? str((v as { path?: unknown } | null)?.path);
  return s && s.startsWith("/") ? s : null;
};

/** Ports that never speak HTTP (mail, DNS, redis, WireGuard): a service on one is not a web service. */
export const NON_HTTP_PORTS = new Set([22, 25, 53, 110, 143, 465, 587, 993, 995, 4190, 6379, 51820]);
const NON_HTTP_PROTOCOLS = new Set(["tcp", "udp", "none", "smtp", "imap", "dns", "wireguard"]);

/**
 * The mesh health probe of a service's app container (containers.app first, then the top-level fields), or null when
 * the service declares no HTTP port. The path is the declared health path, else "/" (any answer below 500 is up).
 * A service that declares no mesh name gets `<container>.mesh.diegonmarcos.com` with via "derived-mesh-name": the probe
 * engine reports a name that does not resolve as unknown (with the reason), never as down.
 */
export function meshHealth(b: Record<string, any>): { url: string; via: string } | null {
  const app = (b.containers && typeof b.containers === "object" && !Array.isArray(b.containers) ? b.containers.app : null) ?? {};
  const proto = str(app.protocol)?.toLowerCase() ?? null;
  if (proto && NON_HTTP_PROTOCOLS.has(proto)) return null;
  const port = int(app.port) ?? int(b.ports?.app) ?? int(b.port);
  if (!port || NON_HTTP_PORTS.has(port)) return null;
  const path = healthPathOf(app.healthcheck) ?? healthPathOf(b.health) ?? "/";
  const declared = str(app.dns) ?? str(b.dns);
  const cn = str(app.old_name) ?? str(app.container_name) ?? str(b.name); // #2485 mesh names keep the old name
  // Loopback-only by declaration (bind_host 127.0.0.1; c3-execd, hermes-agent, openclaw, the CGC graph APIs): the port is bound on 127.0.0.1 only, so no mesh name can answer it, declared or not; the probe is a
  // host-local curl of 127.0.0.1 on its deploy VM over ssh (via "loopback", vm set by loopbackProbe); never dropped.
  if (b.bind_host === "127.0.0.1") return { url: `http://127.0.0.1:${port}${path}`, via: "loopback" };
  const dns = declared ?? (cn ? `${cn}.mesh.diegonmarcos.com` : null);
  if (!dns) return null;
  const scheme = proto === "https" ? "https" : "http";
  return { url: `${scheme}://${dns}:${port}${path}`, via: declared ? "mesh-health" : "derived-mesh-name" };
}
/** The http probe of a mesh health: a loopback one carries the VM whose host-local curl answers it. */
function meshProbe(b: Record<string, any>, m: { url: string; via: string }): Probe {
  return m.via === "loopback" ? { kind: "http", url: m.url, via: m.via, vm: str(b.deploy?.host) ?? undefined } : { kind: "http", url: m.url, via: m.via };
}
export const meshHealthUrl = (b: Record<string, any>): string | null => meshHealth(b)?.url ?? null;

/**
 * An app's group: what kind of fleet APK it is (never its folder path: a JSON value that IS a shared-lib path counts as a build
 * input of the Android app that carries the copy, cloudy-u-android 1_cicd cloud_android_lib_closure.py JSON_REF).
 */
export function appGroup(dir: string | null | undefined): string {
  const d = dir ?? "";
  if (d.startsWith("ab_cloud-libs-shared/")) return "Lib APKs";
  if (d.startsWith("aa_")) return "SuperApp";
  if (d.startsWith("ab_")) return "Keyboard and terminal";
  return "Apps";
}

/** A slug safe inside an ntfy topic (the 30-char budget of topic_pattern). */
export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/g, "") || "x";
}

/** `host:port` of every mesh URL of a service (declared or derived name, its app port) -> where it is deployed and whether it is held. */
function annotateMeshProbes(channels: Channel[], services: ServiceDecl[], owned: Set<string>): void {
  const where = new Map<string, { vm: string | null; held: boolean }>();
  for (const { build: b } of services) {
    const m = meshHealth(b);
    if (!m) continue;
    const u = new URL(m.url);
    const key = `${u.hostname}:${u.port}`;
    const cur = where.get(key);
    const held = b.build?.ship_hold != null && b.build.ship_hold !== false;
    if (!cur || (cur.held && !held)) where.set(key, { vm: str(b.deploy?.host), held });
  }
  for (const c of channels) for (const p of c.probes) {
    if (p.kind !== "http" || !p.url) continue;
    let u: URL;
    try { u = new URL(p.url); } catch { continue; }
    if (!u.hostname.endsWith(".mesh.diegonmarcos.com")) continue;
    const w = where.get(`${u.hostname}:${u.port}`);
    if (w?.held) p.held = true;
    if (!owned.has(u.hostname) && w?.vm && u.protocol === "http:") { p.owned = false; p.vm = w.vm; }
  }
}

/** The Cloud C3 page hierarchy group of a layout channel (c3-infra-host-x -> Infra ...; #2215 slugs). Pure. */
export function c3Group(name: string): string {
  if (name.startsWith("c3-infra-")) return "Infra";
  if (name.startsWith("c3-network-")) return "Network";
  if (name.startsWith("c3-stores-")) return "Stores";
  if (name.startsWith("c3-obsv-alerts-")) return "Obsv-Health";
  if (name.startsWith("c3-obsv-sec-")) return "Obsv-Sec";
  if (name.startsWith("c3-obsv-engines-")) return "Obsv-Engines";
  return "Obsv";
}

/** The layout channels (#2201 #2215): every c3-* channel of notify-policy alert_layout.channels (the c3-svc-* templates are the catalogue's own
 *  app and web rows), c3-infra-host-<peer> expanded for every declared non-retired mesh peer. Each keeps its legacy ntfy topics as aliases and
 *  its former catalogue ids (legacy_names c3_*) as legacy_ids. Pure. */
export function layoutChannels(layout: Record<string, any> | undefined, peers: Array<Record<string, any>> | undefined): Array<{ name: string; label: string; desc: string; aliases: string[]; legacy_ids: string[] }> {
  const out: Array<{ name: string; label: string; desc: string; aliases: string[]; legacy_ids: string[] }> = [];
  const chans = (layout?.channels ?? {}) as Record<string, any>;
  const legacyIds = (c: Record<string, any>, sub: (s: string) => string) => ((c.legacy_names ?? []) as unknown[]).map(String).filter((n) => n.startsWith("c3_")).map((n) => `c3:${sub(n)}`);
  for (const key of Object.keys(chans).sort()) {
    if (!key.startsWith("c3-") || key.includes("<name>")) continue;
    const c = chans[key] ?? {};
    const aliases = ((c.legacy_topics ?? []) as unknown[]).map(String);
    if (key.includes("<peer>")) {
      for (const p of [...(peers ?? [])].filter((x) => x && x.id && x.status !== "retired").sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
        const name = key.replace("<peer>", String(p.id));
        out.push({ name, label: `${p.id} (${p.class ?? "host"})`, desc: `${str(c.description) ?? ""} Peer ${p.id}.`.trim(), aliases: [], legacy_ids: legacyIds(c, (n) => n.replace("<peer>", String(p.id))) });
      }
    } else out.push({ name: key, label: key, desc: str(c.description) ?? "", aliases, legacy_ids: legacyIds(c, (n) => n) });
  }
  return out;
}

// ── #2215 the channel tree: membership by slug (the longest matching prefix + suffix wins), the same rule as mm-provision.py tree_place ──
function* treePaths(nodes: TreeNode[] | undefined, path: TreeNode[] = []): Generator<TreeNode[]> {
  for (const n of nodes ?? []) {
    const p = [...path, n];
    yield p;
    yield* treePaths(n.children, p);
  }
}

/** The node path and rule of a channel slug, or null (UNFILED: no rule, or two rules equally long). Pure. */
export function treePlace(slug: string, tree: ChatTree | undefined): { path: TreeNode[]; rule: TreeRule } | null {
  let best: { path: TreeNode[]; rule: TreeRule } | null = null, key = -1, tie = false;
  for (const p of treePaths(tree?.nodes)) {
    for (const r of p[p.length - 1].members ?? []) {
      const pre = r.prefix, suf = r.suffix ?? "";
      if (pre === undefined || !slug.startsWith(pre) || !slug.endsWith(suf) || slug.length <= pre.length + suf.length) continue;
      const k = pre.length + suf.length;
      if (k > key) { best = { path: p, rule: r }; key = k; tie = false; } else if (k === key) tie = true;
    }
  }
  return tie ? null : best;
}

/** #2243 the project and group of a channel slug (chat_tree.assignment): the top-level node's project and the filing node's label; an outside
 *  channel takes the declared outside pair; null when the tree files it nowhere (the guard tests fail on it). Pure. */
export function treeAssignment(slug: string, tree: ChatTree | undefined): { project: string; group: string } | null {
  const a = (tree?.assignment ?? {}) as Record<string, string>;
  if (((tree?.outside ?? []) as string[]).includes(slug)) return a.outside_project && a.outside_group ? { project: a.outside_project, group: a.outside_group } : null;
  const hit = treePlace(slug, tree);
  const project = hit?.path[0]?.project;
  return hit && project ? { project, group: hit.path[hit.path.length - 1].label } : null;
}

/** #2243 the address of a website row: the mesh alias <first label of the public domain>.mesh.diegonmarcos.com when the service declares it
 *  (dns or dns_aliases; mesh first), else its first public domain. Pure. */
export function siteAddress(b: Record<string, any>, doms: string[]): string {
  const first = doms[0] ?? "";
  const label = first.split(".")[0];
  const mesh = [b.dns, ...(Array.isArray(b.dns_aliases) ? b.dns_aliases : [])].map(str).filter((x): x is string => !!x).map((x) => x.toLowerCase());
  const alias = `${label}.mesh.diegonmarcos.com`;
  return label && mesh.includes(alias) ? alias : first;
}

/** The folder labels (root first) of a channel slug; [UNFILED] when the tree does not place it. Pure. */
export function treePath(slug: string, tree: ChatTree | undefined): string[] {
  const hit = treePlace(slug, tree);
  return hit ? hit.path.map((n) => n.label) : [tree?.unfiled?.label ?? "UNFILED"];
}

/** mm-provision.py sanitize_channel, then no underscore (#2215 slugs): the channel of an app or web row. Pure. */
export function channelSlug(text: string): string {
  const s = text.toLowerCase().trim().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "ntfy-general";
  return s.replace(/_/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
}

/** The prefix of the tree rule a catalogue family is declared by (source catalogue:apps / catalogue:websites). Pure. */
function familyPrefix(tree: ChatTree | undefined, source: string): string | null {
  for (const p of treePaths(tree?.nodes)) for (const r of p[p.length - 1].members ?? []) if (r.source === source && r.prefix) return r.prefix;
  return null;
}

/** The Cloud Chat channel of a catalogue row (#2215): app -> <SVC-APPS prefix><label>, site/svc/pages -> <SVC-WEBSITES prefix><name>, an infra
 *  topic -> the layout channel that owns it (legacy_topics), a c3 row -> its name. Pure. */
export function rowChannel(c: Channel, tree: ChatTree | undefined, owner: Record<string, string>): string {
  const rest = c.id.slice(c.id.indexOf(":") + 1);
  if (c.kind === "app") return channelSlug(`${familyPrefix(tree, "catalogue:apps") ?? "app-"}${rest}`);
  if (c.kind === "website" || c.kind === "web-service" || c.kind === "pages") return channelSlug(`${familyPrefix(tree, "catalogue:websites") ?? "web-"}${c.address ? c.address.replace(/\./g, "-") : rest}`);
  if (c.kind === "infra") return owner[c.topic ?? ""] ?? channelSlug(c.topic ?? c.name);
  return c.name;
}

export function buildCatalogue(inp: { services: ServiceDecl[]; apks: ApkDecl[]; ntfy: Record<string, any>; owned?: string[]; layout?: Record<string, any>; peers?: Array<Record<string, any>>; tree?: ChatTree }): Catalogue {
  const cfg = (inp.ntfy.alert_channels ?? {}) as Record<string, any>;
  const channels: Channel[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  const push = (c: Channel) => {
    if (seen.has(c.id)) { skipped.push({ id: c.id, source: c.source, why: "duplicate channel id (first declaration kept)" }); return; }
    seen.add(c.id);
    channels.push(c);
  };

  // 1) Apps — one per declared APK (cloudy-u-android constellation fleet manifest, via api/declared-apks.json).
  for (const a of [...inp.apks].sort((x, y) => x.label.localeCompare(y.label))) {
    const probes: Probe[] = [];
    // a retired app keeps its channel and is never probed
    if (!a.retired) {
      for (const b of a.backends ?? []) if (b.url) probes.push({ kind: "http", url: b.url, via: `backend:${b.id}` });
      if (a.release_url) probes.push({ kind: "release", url: a.release_url });
      probes.push({ kind: "crash_rate", app: a.label });
    }
    push({
      id: `app:${a.label}`, section: "apps", kind: "app", name: a.label, label: a.label, group: appGroup(a.dir),
      desc: `${a.package} in ${a.dir ?? "?"}${(a.backends ?? []).length ? ` - backends: ${(a.backends ?? []).map((b) => b.id + (b.url ? "" : " (unresolved: " + (b.why ?? "no url") + ")")).join(", ")}` : ""}`,
      source: `cloudy-u-android ${a.dir ?? "?"} (api/declared-apks.json)`, topic_key: `app:${a.label}`, legacy_ids: [], probes, ...(a.retired ? { retired: true } : {}),
    });
  }

  // 2) Websites and web services — every service build.json of cloudy-u-containers.
  for (const { dir, build: b } of [...inp.services].sort((x, y) => x.dir.localeCompare(y.dir))) {
    const name = str(b.name) ?? dir;
    const src = `cloudy-u-containers ${dir}/build.json`;
    const pagesSites = Array.isArray(b.proxy?.github_pages_proxies) ? b.proxy.github_pages_proxies : [];
    for (const p of pagesSites) {
      const doms = domainsOf(p?.domain);
      const gp = str(p?.github_path);
      if (!doms.length || !gp) { skipped.push({ id: `pages:${gp ?? "?"}`, source: src, why: "github_pages_proxies entry without domain or github_path" }); continue; }
      push({
        id: `pages:${gp}`, section: "websites", kind: "pages", name: gp, label: doms.join(", "), group: "Pages sites",
        desc: str(p.comment) ?? `GitHub Pages site ${gp}`, source: `${src} proxy.github_pages_proxies`, topic_key: `pages:${gp}`, legacy_ids: [], address: doms[0],
        probes: [{ kind: "http", url: `https://${doms[0]}/` }, { kind: "tls", host: doms[0] }],
      });
    }
    if (b.enabled === false) { skipped.push({ id: `svc:${name}`, source: src, why: "service disabled (enabled: false)" }); continue; }
    const doms = domainsOf(b.proxy?.primary?.domain);
    const mesh = meshHealth(b);
    const group = str(b.taxonomy?.group) ?? "Services";
    const desc = (str(b.description) ?? name).slice(0, 240);
    const containers = [...new Set([name, ...Object.values(b.containers && typeof b.containers === "object" && !Array.isArray(b.containers) ? b.containers : {})
      .flatMap((c: any) => [str(c?.container_name), str(c?.old_name)]).filter((x): x is string => !!x)])].sort(); // #2485 old names stay: history is under them
    if (doms.length) {
      const probes: Probe[] = [{ kind: "http", url: `https://${doms[0]}/`, via: b.proxy.primary.wg_only === false ? "public" : "wg_only" }, { kind: "tls", host: doms[0] }];
      if (mesh) probes.push(meshProbe(b, mesh));
      push({ id: `site:${name}`, section: "websites", kind: "website", name, label: doms.join(", "), group, desc, source: `${src} proxy.primary.domain`, topic_key: `site:${name}`, legacy_ids: [], address: siteAddress(b, doms), containers, probes });
    } else if (mesh) {
      push({ id: `svc:${name}`, section: "websites", kind: "web-service", name, label: name, group, desc, source: `${src} containers.app`, topic_key: `svc:${name}`, legacy_ids: [], containers, probes: [meshProbe(b, mesh)] });
    } else if (!pagesSites.length) {
      skipped.push({ id: `svc:${name}`, source: src, why: "no public domain and no HTTP port (not a website or web service)" });
    }
  }

  // 2b) Mesh probes know where their target really runs (#2119): a name without an owned DNS row answers the hub, a held service is not shipped.
  if (inp.owned) annotateMeshProbes(channels, inp.services, new Set(inp.owned.map((n) => n.toLowerCase())));

  // 3) Infra — the ntfy registry topics (minus the "all" pseudo-topic) plus the declared extras.
  const infra = [...(inp.ntfy.topics ?? []), ...(cfg.infra_extra ?? [])] as Array<Record<string, any>>;
  for (const t of infra) {
    const n = str(t.name);
    if (!n || n === "all") continue;
    push({
      id: `infra:${n}`, section: "infra", kind: "infra", name: n, label: str(t.title) ?? n, group: str(t.category) ?? "infra",
      desc: str(t.desc) ?? "", source: "cloudy-u-containers infra-obs_ntfy/build.json", topic: n, legacy_ids: [], probes: [],
    });
  }

  // 4) The Cloud C3 layout channels (#2201 #2215): c3-infra-host-<peer>, c3-network-*, c3-stores-*, c3-obsv-*, from notify-policy alert_layout.
  for (const l of layoutChannels(inp.layout, inp.peers)) {
    push({
      id: `c3:${l.name}`, section: "c3", kind: "c3-channel", name: l.name, label: l.label, group: c3Group(l.name), desc: l.desc,
      // #2398 the ntfy topic IS the declared channel name (ntfy-bridge.py copies each legacy topic's errors to it); a keyed topic had no publisher
      source: "cloudy-t-infra notify-policy.json#alert_layout.channels", topic: l.name, topic_key: `c3:${l.name}`, ...(l.aliases.length ? { aliases: l.aliases } : {}),
      legacy_ids: l.legacy_ids, probes: [],
    });
  }

  // 5) #2215 every row's Cloud Chat channel and its folder path in the declared chat_tree (no tree declared: no path, the clients stay flat)
  const tree = inp.tree?.nodes ? (Object.fromEntries(Object.entries(inp.tree).filter(([k]) => k !== "_comment")) as unknown as ChatTree) : undefined;
  if (tree) {
    const owner: Record<string, string> = {};
    for (const [name, c] of Object.entries((inp.layout?.channels ?? {}) as Record<string, any>)) for (const t of (c?.legacy_topics ?? []) as string[]) owner[t] = name.replace("c3-svc-app-<name>", "c3-svc-app-cloud-superapp");
    for (const c of channels) {
      c.channel = rowChannel(c, tree, owner);
      c.path = treePath(c.channel, tree);
      const a = treeAssignment(c.channel, tree);
      if (a) { c.chat_project = a.project; c.chat_group = a.group; }
    }
  }

  const ntfyApp = inp.ntfy.containers?.app ?? {};
  const ntfyBase = str(ntfyApp.dns) && int(ntfyApp.port) ? `http://${ntfyApp.dns}:${ntfyApp.port}` : "http://ntfy.mesh.diegonmarcos.com:8090";
  const by_kind: Record<string, number> = {};
  for (const c of channels) by_kind[c.kind] = (by_kind[c.kind] ?? 0) + 1;
  const count = (s: Section) => channels.filter((c) => c.section === s).length;
  return {
    _doc: "GENERATED - DO NOT EDIT. #2119 alert channel catalogue, emitted by infra-api_cloudy-c3-api/src/code/gen-alert-channels.ts from the fleet declarations (api/declared-apks.json, every */build.json, infra-obs_ntfy/build.json topics + alert_channels). Regenerate: node gen-alert-channels.ts; test-alert-channels.ts fails on drift and on any declared app or site without a channel.",
    version: 1,
    ntfy_base: ntfyBase,
    ntfy_vm: str(inp.ntfy.deploy?.host) ?? "",
    ntfy_port: int(ntfyApp.port) ?? 8090,
    rss_base: `https://${str(inp.ntfy.proxy?.primary?.domain) ?? "rss.diegonmarcos.com"}/feed`,
    web_base: `https://${str(inp.ntfy.proxy?.primary?.domain) ?? "rss.diegonmarcos.com"}`,
    config: {
      topic_prefix: cfg.topic_prefix ?? {}, topic_pattern: cfg.topic_pattern ?? "", health_report_topic: cfg.health_report_topic ?? "", info_topic: cfg.info_topic ?? "",
      probe: cfg.probe ?? {}, post: cfg.post ?? {},
    },
    counts: { apps: count("apps"), websites: count("websites"), infra: count("infra"), c3: count("c3"), total: channels.length, by_kind },
    ...(tree ? { tree } : {}),
    channels,
    skipped,
  };
}

/** The guard: every declared app, Pages site, website and web service has exactly one channel; returns the misses. */
export function missingChannels(cat: Catalogue, inp: { services: ServiceDecl[]; apks: ApkDecl[] }): string[] {
  const ids = new Set(cat.channels.map((c) => c.id));
  const miss: string[] = [];
  for (const a of inp.apks) if (!ids.has(`app:${a.label}`)) miss.push(`app ${a.label}`);
  for (const { dir, build: b } of inp.services) {
    for (const p of Array.isArray(b.proxy?.github_pages_proxies) ? b.proxy.github_pages_proxies : []) {
      if (str(p?.github_path) && !ids.has(`pages:${p.github_path}`)) miss.push(`pages site ${p.github_path} (${dir})`);
    }
    if (b.enabled === false) continue;
    const name = str(b.name) ?? dir;
    if (domainsOf(b.proxy?.primary?.domain).length && !ids.has(`site:${name}`)) miss.push(`website ${name} (${dir})`);
    else if (!domainsOf(b.proxy?.primary?.domain).length && meshHealthUrl(b) && !ids.has(`svc:${name}`)) miss.push(`web service ${name} (${dir})`);
  }
  return miss;
}
