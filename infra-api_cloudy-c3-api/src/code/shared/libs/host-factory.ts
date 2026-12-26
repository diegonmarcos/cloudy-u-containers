// #2149 P6 per-host views of the Stores factory floor: catalog (declared), installed (running vs declared vs latest, with memory from docker stats),
// registry (what the registry holds for the host's items) and history (every deploy or install). Pure shaping over injected inputs (declared services,
// the batched VM probe, the c3-stored report, the deploy log, the phone report), so test-host-factory.ts drives every view on fixtures with `node`.
// Honest nulls: a figure that no source gave stays null and `notes` says why; nothing is estimated.
import type { VmRes, ContainerRes } from "./fleet-resources.ts";
import type { Report as StoreReport } from "./stores.ts";
import { deriveVerify, phoneStages, type PhoneReport } from "./phone-store.ts";

export interface DeclaredService { name: string; containers: string[]; category?: string; domain?: string; ports?: string[]; image?: string | null; description?: string }
export interface DeployRow { ts: number | string; service: string; step?: string; success?: number | boolean; duration_ms?: number | null; output?: string | null }
export interface DeclaredApk { label: string; package: string; dir?: string; release_url?: string }

export const HOST_VIEWS = ["catalog", "installed", "registry", "history"] as const;
export type HostView = (typeof HOST_VIEWS)[number];

/** Declared items of a VM: one row per declared service with its container names. */
export function vmCatalog(vm: string, services: DeclaredService[]) {
  const items = services.map((s) => ({ kind: "container-service" as const, service: s.name, containers: s.containers, category: s.category ?? null, domain: s.domain ?? null, ports: s.ports ?? [], image: s.image ?? null, description: s.description ?? null, desired: "latest" }));
  return { host: vm, kind: "vm" as const, count: items.length, items };
}

/** Declared items of a phone: the declared APKs (aa_cloud-superapp constellation fleet), desired = the latest GitHub Release. */
export function phoneCatalog(host: string, apks: DeclaredApk[]) {
  const items = apks.map((a) => ({ kind: "apk" as const, id: a.label, package: a.package, dir: a.dir ?? null, release_url: a.release_url ?? null, desired: "latest" }));
  return { host, kind: "phone" as const, count: items.length, items };
}

const pct = (used: number | null, limit: number | null) => (used !== null && limit !== null && limit > 0 ? Math.round((1000 * used) / limit) / 10 : null);

/** One VM's installed view: declared containers first (running or not), then what runs and is not declared. Memory is docker stats' MemUsage. */
export function vmInstalled(vm: string, services: DeclaredService[], res: VmRes | null, store: StoreReport | null, resError?: string) {
  const byName = new Map<string, ContainerRes>((res?.containers ?? []).map((c) => [c.name, c]));
  const storeItem = (name: string) => store?.items.find((i) => i.id === name || (i.extra as { service?: string } | null | undefined)?.service === name);
  const declared = new Set<string>();
  const rows: Record<string, unknown>[] = [];
  for (const s of services) for (const cn of s.containers) {
    declared.add(cn);
    const c = byName.get(cn);
    const si = storeItem(cn) ?? storeItem(s.name);
    rows.push(row(cn, s.name, true, c, si, res !== null));
  }
  for (const c of res?.containers ?? []) if (!declared.has(c.name)) rows.push(row(c.name, null, false, c, storeItem(c.name), true));
  const mem = rows.reduce((t: number, r) => t + ((r.mem_bytes as number | null) ?? 0), 0);
  return {
    host: vm, kind: "vm" as const, read: res !== null, reachable: res?.reachable ?? null,
    error: res === null ? (resError ?? "host not read") : res.reachable ? null : (res.error ?? "unreachable"),
    host_mem_used_bytes: res?.mem_used_bytes ?? null, host_mem_total_bytes: res?.mem_total_bytes ?? null, host_cpu_pct: res?.cpu_pct ?? null,
    host_disk_used_bytes: res?.disk_used_bytes ?? null, host_disk_total_bytes: res?.disk_total_bytes ?? null,
    host_uptime_s: res?.uptime_s ?? null,
    os: res?.reachable ? { os_release: res.os_release ?? null, uname: res.uname ?? null, hm_generation: res.hm_generation ?? null, hm_activated_at: res.hm_activated_at ?? null } : null,
    images: res?.images ?? [],
    containers_mem_bytes: res?.reachable ? mem : null, count: rows.length, items: rows,
    store: store ? { generated_at: store.generated_at, daemon_version: store.daemon_version } : null,
  };
}

function row(name: string, service: string | null, declared: boolean, c: ContainerRes | undefined, si: StoreReport["items"][number] | undefined, read: boolean) {
  const state = !read ? "not read" : c === undefined ? (declared ? "declared, not present" : "unknown") : c.run === "running" ? "running" : c.state;
  return {
    name, service, declared, state, status: c?.status ?? null, image: c?.image ?? si?.image ?? null,
    mem_bytes: c?.mem_bytes ?? null, mem_limit_bytes: c?.mem_limit_bytes ?? null, mem_pct: pct(c?.mem_bytes ?? null, c?.mem_limit_bytes ?? null), cpu_pct: c?.cpu_pct ?? null,
    image_bytes: c?.image_bytes ?? null, writable_bytes: c?.writable_bytes ?? null, volume_bytes: c?.volume_bytes ?? null,
    running_digest: c?.running_digest ?? si?.running ?? null, latest_digest: si?.latest ?? null, store_state: si?.state ?? null,
    note: c?.note ?? (c === undefined && read ? (declared ? "no such container on the host" : undefined) : (c && c.run === "running" && c.mem_bytes === null ? "docker stats returned no memory for this container" : undefined)),
  };
}

/** A phone's installed view: the report's apps, each with its stages and the installed vs built version. */
export function phoneInstalled(host: string, rep: PhoneReport | null, receivedAt: number | null, stale: boolean) {
  if (!rep) return { host, kind: "phone" as const, read: false, error: "not reported: Cloud Store has not posted its install state for this phone", count: 0, items: [] };
  return {
    host, kind: "phone" as const, read: true, error: stale ? "stale: the last report is older than the heartbeat allows" : null, received_at: receivedAt, generated_at: rep.generated_at, model: rep.model ?? null, check: rep.check,
    count: rep.apps.length, items: rep.apps.map((a) => ({ id: a.id, name: a.name, package: a.pkg, installed_version_code: a.installed.version_code ?? null, installed_version_name: a.installed.version_name ?? null,
      built_version_code: a.built.version_code ?? null, built_version_name: a.built.version_name ?? null, verify: deriveVerify(a), stages: phoneStages(a) })),
  };
}

/** What the registry holds for a VM's items: the image, the newest digest the c3-stored daemon saw, what runs, the last registry check. */
export function vmRegistry(vm: string, services: DeclaredService[], store: StoreReport | null) {
  const items = services.flatMap((s) => s.containers.map((cn) => {
    const si = store?.items.find((i) => i.id === cn || (i.extra as { service?: string } | null | undefined)?.service === s.name);
    return { name: cn, service: s.name, image: si?.image ?? s.image ?? null, latest_digest: si?.latest ?? null, running_digest: si?.running ?? null, taken: si ? si.running !== null && si.running === si.latest : null,
      fetch_state: si?.fetch.state ?? null, fetched_at: si?.fetch.at ?? null, note: si ? undefined : "no c3-stored report for this item: the registry digest is not read" };
  }));
  return { host: vm, kind: "vm" as const, source: store ? "c3-stored report" : "declared only (no c3-stored report)", count: items.length, items };
}

export function phoneRegistry(host: string, apks: DeclaredApk[], rep: PhoneReport | null) {
  const items = apks.map((a) => {
    const r = rep?.apps.find((x) => x.pkg === a.package || x.id === a.label);
    return { id: a.label, package: a.package, release_url: a.release_url ?? null, built_version_code: r?.built.version_code ?? null, built_version_name: r?.built.version_name ?? null, sha12: r?.built.sha12 ?? null, size_bytes: r?.built.size_bytes ?? null,
      taken: r ? deriveVerify(r) === "ok" : null, note: r ? undefined : "Cloud Store has not reported this app" };
  });
  return { host, kind: "phone" as const, source: rep ? "Cloud Store report" : "declared only (no Cloud Store report)", count: items.length, items };
}

const secs = (ts: number | string): number => (typeof ts === "number" ? ts : Math.floor(Date.parse(ts) / 1000)) || 0;

/** Every deploy of the host's services (the deploy log) and every state change the host's store feed saw, newest first. */
export function vmHistory(vm: string, services: DeclaredService[], deploys: DeployRow[], feed: { ts: number; item: string; from: string | null; to: string; detail: string }[], limit = 100) {
  const names = new Set(services.flatMap((s) => [s.name, ...s.containers]));
  const rows = [
    ...deploys.filter((d) => names.has(d.service)).map((d) => ({ at: secs(d.ts), source: "deploy" as const, item: d.service, what: d.step ?? "deploy", ok: d.success === undefined ? null : Boolean(d.success), duration_ms: d.duration_ms ?? null, detail: d.output ? d.output.slice(0, 300) : null })),
    ...feed.map((e) => ({ at: e.ts, source: "store" as const, item: e.item, what: `${e.from ?? "new"} -> ${e.to}`, ok: e.to === "error" ? false : null, duration_ms: null, detail: e.detail })),
  ].sort((a, b) => b.at - a.at).slice(0, limit);
  return { host: vm, kind: "vm" as const, count: rows.length, items: rows };
}

export function phoneHistory(host: string, rep: PhoneReport | null, limit = 100) {
  // the phone reports the CURRENT stage of each app with its time; the install and download outcomes are the history it can state
  const rows = (rep?.apps ?? []).flatMap((a) => [
    { at: a.fetch.at ?? 0, item: a.id, what: `fetch ${a.fetch.state}`, ok: a.fetch.state === "error" ? false : a.fetch.state === "ok" ? true : null, detail: a.fetch.detail ?? null },
    { at: a.download.at ?? 0, item: a.id, what: `download ${a.download.state}`, ok: a.download.state === "failed" ? false : a.download.state === "cached" ? true : null, detail: a.download.detail ?? null },
    { at: a.install.at ?? 0, item: a.id, what: `install ${a.install.state}`, ok: a.install.state === "failed" ? false : a.install.state === "installed" ? true : null, detail: a.install.result ?? a.install.detail ?? null },
  ]).filter((r) => r.at > 0).sort((a, b) => b.at - a.at).slice(0, limit).map((r) => ({ ...r, source: "cloud-store" as const, duration_ms: null }));
  return { host, kind: "phone" as const, count: rows.length, items: rows, note: rep ? undefined : "not reported: Cloud Store has not posted its install state for this phone" };
}

/** #2460 the idle waker's /status (infra-ops_idle-waker) onto a VM's installed items: each managed container gets
 *  waker_state (running | idle | starting | error) and, once it was asked for, last_request_at (epoch seconds). */
export type WakerStatus = { targets?: Record<string, { state?: string; containers?: string[]; last_request_at?: number | null }> };
export function withWaker<T extends Record<string, unknown>>(items: T[], status: WakerStatus | null): Record<string, unknown>[] {
  const by = new Map(Object.values(status?.targets ?? {}).flatMap((t) => (t.containers ?? []).map((c) => [c, t] as const)));
  return items.map((row) => {
    const t = by.get(String(row.name));
    return t ? { ...row, waker_state: t.state ?? null, ...(t.last_request_at ? { last_request_at: t.last_request_at } : {}) } : row;
  });
}
