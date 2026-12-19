// #2119 the alert channel catalogue: ONE channel per fleet Android app, per website (own public domain or a Pages
// site), per web service (HTTP health endpoint, no own domain) and per infra ntfy topic. Pure: the generator
// (gen-alert-channels.ts) passes the fleet declarations in, the route and the probe engine read the emitted
// api/alert-channels.json. No import, so `node` runs it as it is (test-alert-channels.ts).
//
// Topics: infra channels keep their registry topic; app / website / web-service channels carry no topic here, only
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
  topic?: string;
  topic_key?: string;
  /** the legacy ntfy topics a c3 layout channel replaces (#2201): the old names still resolve to it */
  aliases?: string[];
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
  channels: Channel[];
  skipped: Skipped[];
}
export interface ApkDecl { label: string; package: string; dir?: string | null; release_url?: string | null; backends?: Array<{ id: string; url: string | null; why?: string }> }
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
  const cn = str(app.container_name) ?? str(b.name);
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

/** The Cloud C3 page hierarchy group of a layout channel (c3_infra_x -> Infra ...). Pure. */
export function c3Group(name: string): string {
  if (name.startsWith("c3_infra_")) return "Infra";
  if (name.startsWith("c3_network_")) return "Network";
  if (name.startsWith("c3_stores_")) return "Stores";
  if (name.startsWith("c3_obsv_health")) return "Obsv-Health";
  if (name.startsWith("c3_obsv_sec_")) return "Obsv-Sec";
  if (name.startsWith("c3_obsv_engines_")) return "Obsv-Engines";
  return "Obsv";
}

/** The layout channels (#2201): every c3_* channel of notify-policy alert_layout.channels, c3_infra_<peer> expanded for every declared
 *  non-retired mesh peer. Each keeps its legacy ntfy topics as aliases. Pure. */
export function layoutChannels(layout: Record<string, any> | undefined, peers: Array<Record<string, any>> | undefined): Array<{ name: string; label: string; desc: string; aliases: string[] }> {
  const out: Array<{ name: string; label: string; desc: string; aliases: string[] }> = [];
  const chans = (layout?.channels ?? {}) as Record<string, any>;
  for (const key of Object.keys(chans).sort()) {
    if (!key.startsWith("c3_")) continue;
    const c = chans[key] ?? {};
    const aliases = ((c.legacy_topics ?? []) as unknown[]).map(String);
    if (key.includes("<peer>")) {
      for (const p of [...(peers ?? [])].filter((x) => x && x.id && x.status !== "retired").sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
        const name = key.replace("<peer>", String(p.id));
        out.push({ name, label: `${p.id} (${p.class ?? "host"})`, desc: `${str(c.description) ?? ""} Peer ${p.id}.`.trim(), aliases: key === "c3_infra_<peer>" ? [] : aliases });
      }
    } else out.push({ name: key, label: key, desc: str(c.description) ?? "", aliases });
  }
  return out;
}

export function buildCatalogue(inp: { services: ServiceDecl[]; apks: ApkDecl[]; ntfy: Record<string, any>; owned?: string[]; layout?: Record<string, any>; peers?: Array<Record<string, any>> }): Catalogue {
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
    for (const b of a.backends ?? []) if (b.url) probes.push({ kind: "http", url: b.url, via: `backend:${b.id}` });
    if (a.release_url) probes.push({ kind: "release", url: a.release_url });
    probes.push({ kind: "crash_rate", app: a.label });
    push({
      id: `app:${a.label}`, section: "apps", kind: "app", name: a.label, label: a.label, group: appGroup(a.dir),
      desc: `${a.package} in ${a.dir ?? "?"}${(a.backends ?? []).length ? ` - backends: ${(a.backends ?? []).map((b) => b.id + (b.url ? "" : " (unresolved: " + (b.why ?? "no url") + ")")).join(", ")}` : ""}`,
      source: `cloudy-u-android ${a.dir ?? "?"} (api/declared-apks.json)`, topic_key: `app:${a.label}`, probes,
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
        desc: str(p.comment) ?? `GitHub Pages site ${gp}`, source: `${src} proxy.github_pages_proxies`, topic_key: `pages:${gp}`,
        probes: [{ kind: "http", url: `https://${doms[0]}/` }, { kind: "tls", host: doms[0] }],
      });
    }
    if (b.enabled === false) { skipped.push({ id: `svc:${name}`, source: src, why: "service disabled (enabled: false)" }); continue; }
    const doms = domainsOf(b.proxy?.primary?.domain);
    const mesh = meshHealth(b);
    const group = str(b.taxonomy?.group) ?? "Services";
    const desc = (str(b.description) ?? name).slice(0, 240);
    const containers = [...new Set([name, ...Object.values(b.containers && typeof b.containers === "object" && !Array.isArray(b.containers) ? b.containers : {})
      .map((c: any) => str(c?.container_name)).filter((x): x is string => !!x)])].sort();
    if (doms.length) {
      const probes: Probe[] = [{ kind: "http", url: `https://${doms[0]}/`, via: b.proxy.primary.wg_only === false ? "public" : "wg_only" }, { kind: "tls", host: doms[0] }];
      if (mesh) probes.push(meshProbe(b, mesh));
      push({ id: `site:${name}`, section: "websites", kind: "website", name, label: doms.join(", "), group, desc, source: `${src} proxy.primary.domain`, topic_key: `site:${name}`, containers, probes });
    } else if (mesh) {
      push({ id: `svc:${name}`, section: "websites", kind: "web-service", name, label: name, group, desc, source: `${src} containers.app`, topic_key: `svc:${name}`, containers, probes: [meshProbe(b, mesh)] });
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
      desc: str(t.desc) ?? "", source: "cloudy-u-containers infra-obs_ntfy/build.json", topic: n, probes: [],
    });
  }

  // 4) The Cloud C3 layout channels (#2201): c3_infra_<peer>, c3_network_*, c3_stores_*, c3_obsv_*, from notify-policy alert_layout.
  for (const l of layoutChannels(inp.layout, inp.peers)) {
    push({
      id: `c3:${l.name}`, section: "c3", kind: "c3-channel", name: l.name, label: l.label, group: c3Group(l.name), desc: l.desc,
      source: "cloudy-t-infra notify-policy.json#alert_layout.channels", topic_key: `c3:${l.name}`, ...(l.aliases.length ? { aliases: l.aliases } : {}), probes: [],
    });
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
      topic_prefix: cfg.topic_prefix ?? {}, topic_pattern: cfg.topic_pattern ?? "", health_report_topic: cfg.health_report_topic ?? "",
      probe: cfg.probe ?? {}, post: cfg.post ?? {},
    },
    counts: { apps: count("apps"), websites: count("websites"), infra: count("infra"), c3: count("c3"), total: channels.length, by_kind },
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
