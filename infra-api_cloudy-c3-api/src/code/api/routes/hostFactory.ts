// #2149 P6 per-host endpoints of the Stores factory floor (Cloud C3 > Stores > By host), declarative, read-only, mesh-trusted (plugins/auth.ts admits the
// mesh with no bearer, the public route with the fleet bearer), cached with ETag / If-None-Match (a repeat read of an unchanged answer is a 304).
//   GET /hosts/:host/catalog     what is DECLARED for the host (VM: services and containers; phone: the declared APKs)
//   GET /hosts/:host/installed   what RUNS vs declared vs latest, with memory (docker stats) and CPU per container; phone: Cloud Store's report
//   GET /hosts/:host/registry    what the registry holds for the host's items and whether the host took it
//   GET /hosts/:host/history     every deploy (deploy log) and store state change of the host; phone: Cloud Store's stage outcomes
// The shaping is shared/libs/host-factory.ts (tested by test-host-factory.ts); this file only reads the sources.
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { getConfig, getVmSshAlias, serviceContainerNames, tryResolveVmId, hostKeysOf } from "../../shared/libs/config.js";
import { sshExecAsync } from "../../shared/libs/async-ssh.js";
import { getDeployHistory } from "../../shared/libs/db.js";
import { onDemandSet, STOPPED_ON_DEMAND } from "../../shared/libs/health-match.js";
import { PROBE_CMD, parseProbe, unreachable, type VmRes } from "../../shared/libs/fleet-resources.js";
import { etagOf } from "../../shared/libs/phone-store.ts";
import { phoneCatalog, phoneHistory, phoneInstalled, phoneRegistry, vmCatalog, vmHistory, vmInstalled, vmRegistry, withWaker, type WakerStatus, type HostView, type DeclaredApk, type DeclaredService } from "../../shared/libs/host-factory.ts";
import { hmDeploys, registryDigest, tfVms, type Fetch, type HmDeploy, type Latest, type TfVm } from "../../shared/libs/deploy-truth.ts";
import { readers } from "./shipProgress.js";
import { stores } from "./stores.js";
import { phoneStores } from "./phoneStore.js";

const PROBE_TTL_MS = 30_000;
const probes = new Map<string, { at: number; res: VmRes; err?: string }>();

// #2459 Deployed: the registry digest of each running tag (5 min) and each VM's deployed home-manager revision (30 min: GitHub allows 60 anonymous reads an hour)
const digests = new Map<string, { at: number; val: Promise<Latest> }>();
let hm: { at: number; val: Promise<Record<string, HmDeploy>> } | null = null;
let tf: { at: number; val: Promise<Record<string, TfVm>> } | null = null;
// a finished job's annotations and a commit never change: read once, the anonymous quota is for what moves
const fixed = new Map<string, Promise<any>>();

// #2460 the idle waker runs on oci-apps only; another VM's items carry no waker fields
const WAKER_URL = process.env.WAKER_STATUS_URL ?? "http://10.0.0.6:4198/status";
async function wakerStatus(alias: string): Promise<WakerStatus | null> {
  if (alias !== "oci-apps") return null;
  try {
    const r = await fetch(WAKER_URL, { signal: AbortSignal.timeout(5_000) });
    return r.ok ? await r.json() as WakerStatus : null;
  } catch { return null; }
}

const dial: Fetch = (url, init) => fetch(url, { ...init, redirect: "follow", signal: AbortSignal.timeout(15_000) });

function latestOf(ref: string): Promise<Latest> {
  const hit = digests.get(ref);
  if (hit && Date.now() - hit.at < 300_000) return hit.val;
  const val = registryDigest(ref, dial);
  digests.set(ref, { at: Date.now(), val });
  return val;
}

// runs and jobs through git-proxy (no quota), the rest from GitHub, like /ship/progress
function gitRead(): (path: string) => Promise<any> {
  const read = readers(process.env.GITHUB_TOKEN, () => {});
  return (path) => {
    if (!/\/annotations$|\/commits\/[0-9a-f]{40}$/.test(path)) return read.json(path);
    let hit = fixed.get(path);
    if (!hit) { hit = read.json(path); fixed.set(path, hit); hit.catch(() => fixed.delete(path)); }
    return hit;
  };
}

function hmOf(): Promise<Record<string, HmDeploy>> {
  if (hm && Date.now() - hm.at < 1_800_000) return hm.val;
  const val = hmDeploys(Object.keys(getConfig().vms).map(getVmSshAlias), gitRead());
  hm = { at: Date.now(), val };
  return val;
}

// #2459 the Terraform rows: the declared OS image and the provider's last apply
function tfOf(): Promise<Record<string, TfVm>> {
  if (tf && Date.now() - tf.at < 1_800_000) return tf.val;
  const val = tfVms(Object.keys(getConfig().vms).map(getVmSshAlias), gitRead(), async (file) => {
    const r = await dial(`https://raw.githubusercontent.com/diegonmarcos/cloudy-t-infra/main/${file}`);
    if (!r.ok) throw new Error(`github ${r.status}`);
    return r.json();
  });
  tf = { at: Date.now(), val };
  return val;
}

function declaredApks(): DeclaredApk[] {
  try { return (JSON.parse(readFileSync(new URL("../declared-apks.json", import.meta.url), "utf8")) as { apks: Array<DeclaredApk & { retired?: boolean }> }).apks.filter((a) => !a.retired); } catch { return []; }
}

/** Declared devices that are phones (the consolidated config's electronics, when it has them) plus every phone that reports. */
function phoneHosts(): Set<string> {
  const cfg = getConfig() as unknown as { electronics?: { id: string; kind?: string; os?: string }[] };
  const declared = (cfg.electronics ?? []).filter((d) => d.kind === "phone" || /android/i.test(d.os ?? "")).map((d) => d.id);
  return new Set([...declared, ...phoneStores.reports.keys()]);
}

function servicesOf(vm: string): DeclaredService[] {
  const cfg = getConfig();
  return Object.entries(cfg.services).filter(([, s]) => s.vm === vm || s.vm === "all").map(([name, s]) => {
    const x = s as unknown as { docker?: { image?: string; registry?: string }; image?: string };
    const img = x.image ?? (x.docker?.image ? `${x.docker.registry ?? "ghcr.io/diegonmarcos"}/${x.docker.image}` : null);
    return { name, containers: serviceContainerNames(s, name), category: s.category, domain: s.domain, ports: s.ports, image: img, description: s.description };
  });
}

async function probeVm(vm: string, fresh: boolean): Promise<{ res: VmRes | null; err?: string }> {
  const hit = probes.get(vm);
  if (hit && !fresh && Date.now() - hit.at < PROBE_TTL_MS) return { res: hit.res, err: hit.err };
  const cfg = getConfig();
  const alias = getVmSshAlias(vm);
  const r = await sshExecAsync(vm, PROBE_CMD, 25_000);
  if (!r.ok && !r.stdout.includes("===END===")) {
    const err = r.stderr.trim() || "ssh probe failed";
    const res = unreachable(vm, alias, err);
    probes.set(vm, { at: Date.now(), res, err });
    return { res, err };
  }
  const res = parseProbe(vm, alias, r.stdout, onDemandSet(cfg.services as Record<string, unknown>), STOPPED_ON_DEMAND);
  probes.set(vm, { at: Date.now(), res });
  return { res };
}

export async function registerHostFactoryRoutes(app: FastifyInstance) {
  const send = (req: { headers: Record<string, unknown> }, reply: any, body: unknown) => {
    const tag = etagOf(body);
    reply.header("ETag", tag).header("Cache-Control", "private, no-cache");
    if (req.headers["if-none-match"] === tag) return reply.code(304).send();
    return body;
  };
  // #2201 a VM answers under its declared id (oci-E2-f_0) AND its declared alias (oci-mail): `id` is always the declared one
  const resolve = (host: string): { kind: "vm" | "phone"; id: string } | null => {
    const vm = tryResolveVmId(host);
    if (vm && vm !== "local" && vm !== "all") return { kind: "vm", id: vm };
    if (phoneHosts().has(host)) return { kind: "phone", id: host };
    return null;
  };

  const handler = (view: HostView) => async (req: { params: { host: string }; query: { fresh?: string }; headers: Record<string, unknown> }, reply: any) => {
    const asked = req.params.host;
    const kind = resolve(asked);
    const host = kind?.id ?? asked;
    if (!kind) return reply.code(404).send({ error: `unknown host ${host}: not a declared VM and no phone reports under that id` });
    if (kind.kind === "phone") {
      const e = phoneStores.reports.get(host);
      const rep = e?.report ?? null;
      const apks = declaredApks();
      if (view === "catalog") return send(req, reply, phoneCatalog(host, apks));
      if (view === "installed") return send(req, reply, phoneInstalled(host, rep, e?.received_at ?? null, phoneStores.staleness(host).stale));
      if (view === "registry") return send(req, reply, phoneRegistry(host, apks, rep));
      return send(req, reply, phoneHistory(host, rep));
    }
    const services = servicesOf(host);
    const store = hostKeysOf(host).map((k) => stores.reports.get(k)).find((e) => e)?.report ?? null;
    if (view === "catalog") return send(req, reply, vmCatalog(host, services));
    if (view === "registry") return send(req, reply, vmRegistry(host, services, store));
    if (view === "history") {
      let rows: ReturnType<typeof getDeployHistory> = [];
      try { rows = getDeployHistory({ limit: 400 }); } catch { /* no deploy log yet: the store feed still answers */ }
      return send(req, reply, vmHistory(host, services, rows, stores.feed.filter((e) => hostKeysOf(host).includes(e.host)).slice(-200)));
    }
    const { res, err } = await probeVm(host, req.query.fresh === "1");
    const body = vmInstalled(host, services, res, store, err);
    await Promise.all(body.items.map(async (row) => {
      const image = row.image as string | null;
      if (!image || !row.running_digest) return;
      const l = await latestOf(image);
      if (l.digest) row.latest_digest = l.digest;
      row.latest_note = l.note;
    }));
    const deploy = (await hmOf())[getVmSshAlias(host)] ?? null;
    return send(req, reply, { ...body, items: withWaker(body.items, await wakerStatus(getVmSshAlias(host))), hm: deploy, tf: (await tfOf())[getVmSshAlias(host)] ?? null });
  };
  type Q = { Params: { host: string }; Querystring: { fresh?: string } };
  // one literal route each: test-hierarchy.ts reads the registered paths from the source, and the declared hierarchy owns each separately
  app.get<Q>("/hosts/:host/catalog", { schema: { tags: ["stores"], summary: "#2149 per-host catalog: what is declared" } }, handler("catalog"));
  app.get<Q>("/hosts/:host/installed", { schema: { tags: ["stores"], summary: "#2149 per-host installed: running vs declared vs latest, with memory" } }, handler("installed"));
  app.get<Q>("/hosts/:host/registry", { schema: { tags: ["stores"], summary: "#2149 per-host registry: what the registry holds for the host's items" } }, handler("registry"));
  app.get<Q>("/hosts/:host/history", { schema: { tags: ["stores"], summary: "#2149 per-host history: every deploy or install" } }, handler("history"));
}
