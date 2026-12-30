/**
 * Single background poller tick.
 *
 * NOTE ON DEVIATION: the spec asked us to hook new samplers/evaluators onto
 * an "existing poller tick" (grepped for setInterval/etc across api/ and
 * shared/). No such loop exists in this codebase today — the only existing
 * setInterval is cache.ts's cache-file cleanup, which collects nothing.
 * Historically, health/uptime data is pushed by *external* callers hitting
 * `/db/*` and `/notify/*` (e.g. a Dagu DAG or cron), not by an in-process
 * loop. Since there is nothing to attach to, this file creates the ONE new
 * tick the spec requires, and both the metrics sampler and the alert
 * evaluator hook onto THIS SAME tick (see runTick() below) rather than each
 * starting their own interval — satisfying the "don't start a second loop"
 * constraint for everything added after this point.
 *
 * Tick responsibilities, in order, all on one setInterval:
 *   1. sampleAllTargets()   — docker stats over SSH, one batched call per VM
 *   2. rollupMetrics()      — fold stale raw samples into 5-min buckets (throttled)
 *   3. evaluateAlertRules() — compare latest samples to rules, fire/resolve, notify
 *   4. broadcast fleet health snapshot to SSE subscribers (/stream/health)
 */

import { EventEmitter } from "events";
import { getConfig } from "./config.js";
import { sshExecAsync } from "./async-ssh.js";
import { jevAlertOutcome, jevAlertPriority } from "./jev.js";
import {
  recordMetricSample,
  recordHealthCheck,
  recordServiceEvents,
  getLatestServiceEvents,
  rollupMetrics,
  getLatestMetric,
  listAlertRules,
  getOpenAlertForRule,
  getIncidents,
  applyIncidentPlan,
  recordAlertFired,
  recordAlertResolved,
  type MetricName,
} from "./db.js";
import { sendNotification } from "./notify.js";
import { healthRecordFor, parseFreeMem } from "./health-history.js";
import { deviceTargets, edgeCmd, parseEdge, type EdgeStatus } from "./health-signals.js";
import { TickRing, timePhase, type TickTiming } from "./tick-phases.js";
import { reconcile, type Observation } from "./incidents.js";
import { runAlertProbes, catalogue as alertCatalogue, channelForContainer, postToChannel } from "./alert-engine.js";
import { INSPECT_CMD, applyEvents, diffServiceStates, keyOf, parseDockerInspect, stateFromEvent, type ServiceState } from "./service-events.js";
import { onDemandSet, oneShotSet, shouldAlertEvent, confirmGone } from "./health-match.js";
import { runShipIngest } from "./ship-ingest-live.ts";
import { cadenceFor, coalescer, due, DEFAULT_CADENCE } from "./probe-cadence.ts";
import { hostKeysOf } from "./config.js";
import { HOST_CMD, parseHost, hostNow, hostSamples, pathCmd, parsePaths, PATH_PROBE, type HostNow, type PathSource, type PathTarget } from "./host-probe.ts";

export const TICK_INTERVAL_MS = Number(process.env.C3_POLLER_INTERVAL_MS ?? 60_000);
const ROLLUP_EVERY_N_TICKS = 10; // fold raw samples into rollup every ~10 ticks
// #2119 the alert channel catalogue probes run every `probe.every_ticks` ticks (declared in infra-obs_ntfy/build.json alert_channels),
// detached from the tick (a slow target never delays the fleet sample); their incident observations join the next tick.
const ALERT_PROBE_EVERY_N_TICKS = (() => { try { return Math.max(1, Number((alertCatalogue().config as any).probe?.every_ticks ?? 5)); } catch { return 5; } })();
let _alertProbeObs: Observation[] = [];
let _alertProbeRunning = false;
const SHIP_INGEST_EVERY_N_TICKS = Number(process.env.SHIP_INGEST_EVERY_N_TICKS ?? 5);

let _timer: ReturnType<typeof setInterval> | null = null;
let _tickCount = 0;
let _running = false;

export const pollerEvents = new EventEmitter();
pollerEvents.setMaxListeners(0);

export interface FleetHealthSnapshot {
  timestamp: string;
  vms: Array<{
    vm: string;
    reachable: boolean;
    containers: Array<{ name: string; state: string; cpu: number | null; mem: number | null }>;
    /** #1977 round trip of this tick's batched SSH probe (ms) */
    latency_ms?: number;
    /** #1977 VM memory from `free -m` (MB) */
    mem?: { usedMb: number; totalMb: number; percent: number } | null;
    /** #1977 why the probe failed, when it did */
    error?: string;
    /** #2486 not probed this tick (its class is probed less often): the figures are the last probe's */
    cached?: boolean;
  }>;
}

let _lastSnapshot: FleetHealthSnapshot | null = null;

/** #2486 the declared probe cadence of a VM; PATH_EVERY_N_TICKS stays the default for hosts no class names. */
const cadence = (vmId: string) => cadenceFor(process.env.C3_HOST_CLASSES, hostKeysOf(vmId), { ...DEFAULT_CADENCE, pathEveryTicks: PATH_EVERY_N_TICKS });
const onceHost = coalescer<void>();

/** #2248 the last host reading of every VM (the previous one is what the next tick's rates are taken against). */
const _hosts = new Map<string, HostNow>();
export function getHostReadings(): ReadonlyMap<string, HostNow> {
  return _hosts;
}

/** #2248 mesh paths: every VM pings every other on the mesh, v4 and v6; detached from the tick, every PATH_EVERY_N_TICKS ticks. */
const PATH_EVERY_N_TICKS = Number(process.env.C3_PATH_EVERY_N_TICKS ?? 5);
let _paths: { at: string; sources: PathSource[]; devices: DevicePath[] } | null = null;
let _pathsRunning = false;
export interface DevicePath { id: string; ip: string; from: string; loss_pct: number | null; rtt_ms: number | null }
export function getLastPaths(): { at: string; sources: PathSource[]; devices: DevicePath[] } | null {
  return _paths;
}

async function samplePaths(): Promise<void> {
  const vms = Object.entries(getConfig().vms).filter(([id, v]) => id !== "local" && id !== "all" && v.wg_ip);
  const hub = vms.find(([, v]) => (v as { wg_role?: string }).wg_role === "hub")?.[1].wg_ip ?? PATH_PROBE.dnsServer;
  const targets: PathTarget[] = vms.flatMap(([id, v]) => {
    const v6 = (v as { wg_ipv6?: string }).wg_ipv6;
    return [{ to: id, family: "v4" as const, ip: v.wg_ip as string }, ...(v6 ? [{ to: id, family: "v6" as const, ip: v6 }] : [])];
  });
  const last = new Map((_paths?.sources ?? []).map((s) => [s.vm, s]));
  const pathTick = _tickCount;
  const sources = await Promise.all(vms.map(async ([id]) => {
    const others = targets.filter((t) => t.to !== id);
    const c = cadence(id), prev = last.get(id);
    if (prev && !due(pathTick, c.pathEveryTicks)) return prev;
    const r = await sshExecAsync(id, pathCmd(others, PATH_PROBE.publicUrl, hub, PATH_PROBE.dnsName, PATH_PROBE.v6Prefix, c.pathTries), 40_000);
    if (r.stdout.trim() === "BUSY" && prev) return prev;
    if (!r.ok && !r.stdout.includes("PUB ")) return { vm: id, reachable: false, peers: [], public_ms: null, public_http: null, dns_ms: null, shim_listeners: null };
    return parsePaths(id, r.stdout, others);
  }));
  // #2248 the declared devices, probed by the hub and kept apart from the VM matrix: a sleeping phone is not a broken path
  const devs = deviceTargets((getConfig() as any)?.native?.mesh_peers);
  const hubId = vms.find(([, v]) => (v as { wg_role?: string }).wg_role === "hub")?.[0];
  let devices: DevicePath[] = _paths?.devices ?? [];
  if (hubId && devs.length && (!_paths || due(pathTick, cadence(hubId).pathEveryTicks))) {
    const r = await sshExecAsync(hubId, pathCmd(devs, PATH_PROBE.publicUrl, hub, PATH_PROBE.dnsName, PATH_PROBE.v6Prefix, cadence(hubId).pathTries), 60_000);
    if (r.stdout.trim() !== "BUSY")
    devices = parsePaths(hubId, r.stdout, devs).peers.map((p) => ({ id: p.to, ip: devs.find((d) => d.to === p.to)!.ip, from: hubId, loss_pct: p.loss_pct, rtt_ms: p.rtt_ms }));
  }
  _paths = { at: new Date().toISOString(), sources, devices };
}

/** #2248 the edge's status codes of the last window, read from the VM the caddy service is declared on; null until read. */
let _edge: { at: string; status: EdgeStatus } | null = null;
export function getLastEdge(): { at: string; status: EdgeStatus } | null {
  return _edge;
}
async function sampleEdge(): Promise<void> {
  const vm = (getConfig().services as Record<string, { vm?: string }> | undefined)?.caddy?.vm;
  if (!vm) return;
  const status = parseEdge((await sshExecAsync(vm, edgeCmd(), 30_000)).stdout);
  if (status) _edge = { at: new Date().toISOString(), status };
}

/** #2248 30 s host figures: the host block alone, half way between two ticks, so containers, alerts and history keep the tick's cadence. */
async function sampleHosts(): Promise<void> {
  const vmIds = Object.keys(getConfig().vms).filter((id) => id !== "local" && id !== "all");
  await Promise.all(vmIds.filter((id) => cadence(id).hostSample).map((vmId) => onceHost(vmId, async () => {
    const r = await sshExecAsync(vmId, `${HOST_CMD} && echo '===MEM===' && (free -m 2>/dev/null || true)`, 10_000);
    if (r.stdout.includes("===HOST===")) recordHost(vmId, extractBlock(r.stdout, "===HOST===", "===MEM==="), parseFreeMem(extractBlock(r.stdout, "===MEM===", null)), new Date().toISOString());
  })));
}

function recordHost(vmId: string, block: string, mem: { usedMb: number } | null, at: string): void {
  const host = hostNow(parseHost(block), _hosts.get(vmId), at);
  _hosts.set(vmId, host);
  for (const [metric, value] of hostSamples(host, mem?.usedMb ?? null)) recordMetricSample(vmId, metric as MetricName, value);
}
/** #1977 the last ticks' per-phase timings (newest first via list()) */
const _tickTimings = new TickRing(Number(process.env.C3_TICK_TIMINGS_KEEP ?? 120));
export function getTickTimings(limit?: number): TickTiming[] {
  return _tickTimings.list(limit);
}
export function getLastFleetHealthSnapshot(): FleetHealthSnapshot | null {
  return _lastSnapshot;
}

/**
 * Collect `docker stats --no-stream` for every container on every VM, one
 * batched SSH call per VM (mirrors the batching pattern already used in
 * obs.ts's engineContainer/engineVmContext). Writes cpu/mem samples per
 * container target, and a synthetic per-VM disk sample.
 */
async function sampleAllTargets(): Promise<FleetHealthSnapshot> {
  const config = getConfig();
  const vmIds = Object.keys(config.vms).filter((id) => id !== "local" && id !== "all");

  const snapshot: FleetHealthSnapshot = { timestamp: new Date().toISOString(), vms: [] };

  await Promise.all(
    vmIds.map(async (vmId) => {
      // #2486 a host whose class is probed every Nth tick keeps its last reading in between (no ssh, no history row)
      const prev = _lastSnapshot?.vms.find((v) => v.vm === vmId);
      if (prev && !due(_tickCount, cadence(vmId).fullEveryTicks)) { snapshot.vms.push({ ...prev, cached: true }); return; }

      const cmd = [
        HOST_CMD,
        `echo '===STATS===' && docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemPerc}}|{{.NetIO}}' 2>/dev/null || echo 'unavailable'`,
        `echo '===DISK===' && df -h / 2>/dev/null | tail -1`,
        `echo '===MEM===' && (free -m 2>/dev/null || true)`,
        // #1977 per-service state, restart count and OOM flag (service_events, written on change only)
        `echo '===PS===' && ${INSPECT_CMD}`,
      ].join(" && ");

      const started = Date.now();
      const result = await sshExecAsync(vmId, cmd, 15_000);
      const latencyMs = Date.now() - started;
      if (!result.ok && !result.stdout.includes("===STATS===")) {
        const error = result.stderr?.trim() || "ssh probe failed";
        snapshot.vms.push({ vm: vmId, reachable: false, containers: [], latency_ms: latencyMs, error });
        // #1977 every tick leaves one health_checks row per VM (uptime, latency, memory history)
        safeRecord(healthRecordFor({ vm: vmId, ok: false, latencyMs, containersUp: 0, containersTotal: 0, error }));
        return;
      }

      const statsBlock = extractBlock(result.stdout, "===STATS===", "===DISK===");
      const diskBlock = extractBlock(result.stdout, "===DISK===", "===MEM===");
      const memBlock = extractBlock(result.stdout, "===MEM===", "===PS===");
      if (result.stdout.includes("===PS===")) safeServiceEvents(vmId, parseDockerInspect(vmId, extractBlock(result.stdout, "===PS===", null)));

      const containers: FleetHealthSnapshot["vms"][number]["containers"] = [];
      if (statsBlock && statsBlock !== "unavailable") {
        for (const line of statsBlock.split("\n")) {
          const [name, cpuStr, memStr, netStr] = line.split("|");
          if (!name) continue;
          const cpu = parsePercent(cpuStr);
          const mem = parsePercent(memStr);
          const net = parseNetBytes(netStr);
          const target = name.trim();
          if (cpu != null) recordMetricSample(target, "cpu", cpu);
          if (mem != null) recordMetricSample(target, "mem", mem);
          if (net != null) recordMetricSample(target, "net", net);
          containers.push({ name: target, state: "running", cpu, mem });
        }
      }

      let diskPercent: number | null = null;
      if (diskBlock) {
        const parts = diskBlock.trim().split(/\s+/);
        const usePercent = parseInt(parts[4]?.replace("%", "") ?? "", 10);
        if (!Number.isNaN(usePercent)) { recordMetricSample(vmId, "disk", usePercent); diskPercent = usePercent; }
      }

      const mem = parseFreeMem(memBlock);
      snapshot.vms.push({ vm: vmId, reachable: true, containers, latency_ms: latencyMs, mem });
      if (result.stdout.includes("===HOST===")) {
        recordHost(vmId, extractBlock(result.stdout, "===HOST===", "===STATS==="), mem, snapshot.timestamp);
      }
      safeRecord(healthRecordFor({
        vm: vmId, ok: true, latencyMs, containersUp: containers.length, containersTotal: containers.length,
        diskPercent, memText: memBlock,
      }));
    }),
  );

  return snapshot;
}

/** A failed history write never fails the tick (the snapshot and alerts still go out). */
function safeRecord(rec: Parameters<typeof recordHealthCheck>[0]): void {
  try { recordHealthCheck(rec); } catch (err) {
    process.stderr.write(`[c3-api] health history write failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** #1977 the last known state of every container, seeded once from the newest stored event of each (so an API restart is not "first seen"). */
const _knownServices = new Map<string, ServiceState>();
let _servicesSeeded = false;
const _heldGone = new Map<string, ReturnType<typeof diffServiceStates>[number]>();

/** One VM's container states of this tick -> the change events, stored; a failed write never fails the tick. */
function safeServiceEvents(vm: string, cur: ServiceState[]): void {
  try {
    if (!_servicesSeeded) {
      for (const e of getLatestServiceEvents()) _knownServices.set(keyOf(e.vm, e.name), stateFromEvent(e));
      _servicesSeeded = true;
    }
    const events = diffServiceStates(_knownServices, vm, cur, new Date().toISOString());
    recordServiceEvents(events);
    // #2119 a container that was OOM-killed, restarted or vanished is a server-side error of its service: its own alert channel hears it
    // #2133 a wake of a declared on-demand container shows up as a "restart" (new start time): that is the service doing its job, not a crash
    const onDemand = onDemandSet(getConfig().services as Record<string, unknown>);
    const oneShot = oneShotSet(getConfig().services as Record<string, unknown>);
    const post = (e: (typeof events)[number]) => void postToChannel(channelForContainer(e.name), { kind: `container-${e.kind}`, title: `container ${e.name} ${e.kind === "oom" ? "OOM-killed" : e.kind === "gone" ? "gone" : "restarted"} on ${vm}`, message: e.detail, priority: e.kind === "restart" ? 3 : 4, tags: "warning" });
    const gone = new Map<string, (typeof events)[number]>();
    for (const e of events) {
      if (!shouldAlertEvent(e.kind, e.name, onDemand, e.detail, oneShot)) continue;
      if (e.kind === "gone") gone.set(e.name, e);
      else post(e);
    }
    // #2230 "gone" waits one tick (an empty listing records nothing and confirms nothing)
    if (cur.length > 0) confirmGone(_heldGone, vm, new Set(cur.map((s) => s.name)), gone).forEach(post);
    applyEvents(_knownServices, cur, events);
  } catch (err) {
    process.stderr.write(`[c3-api] service history write failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

function extractBlock(output: string, startMarker: string, endMarker: string | null): string {
  const startIdx = output.indexOf(startMarker);
  if (startIdx < 0) return "";
  const afterMarker = startIdx + startMarker.length;
  const endIdx = endMarker ? output.indexOf(endMarker, afterMarker) : -1;
  return (endIdx >= 0 ? output.slice(afterMarker, endIdx) : output.slice(afterMarker)).trim();
}

function parsePercent(s?: string): number | null {
  if (!s) return null;
  const v = parseFloat(s.replace("%", ""));
  return Number.isNaN(v) ? null : v;
}

/** "1.2MB / 3.4MB" -> total bytes (rx+tx), or null. Used as a rough "net" metric. */
function parseNetBytes(s?: string): number | null {
  if (!s) return null;
  const parts = s.split("/").map((p) => p.trim());
  if (parts.length !== 2) return null;
  const total = parts.reduce((sum, p) => sum + (parseSize(p) ?? 0), 0);
  return total;
}

function parseSize(s: string): number | null {
  const m = s.match(/^([\d.]+)\s*([kKmMgGtT]?i?B)$/);
  if (!m) return null;
  const value = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  const mult: Record<string, number> = {
    b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12,
    kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
  };
  return value * (mult[unit] ?? 1);
}

function compareOp(value: number, op: string, threshold: number): boolean {
  switch (op) {
    case "gt": return value > threshold;
    case "gte": return value >= threshold;
    case "lt": return value < threshold;
    case "lte": return value <= threshold;
    case "eq": return value === threshold;
    default: return false;
  }
}

/**
 * Compare latest sample for each enabled rule's (target, metric) against its
 * threshold. Fires a new alert_history row + ntfy notification on 0->1
 * transition; resolves it (+ recovery notification) on 1->0. Idempotent: a
 * rule that stays breached across ticks does not re-fire or re-notify.
 */
// call id + fire time of the Jev decision made for each open alert rule (for the outcome on resolve)
const jevCalls = new Map<number | string, { call: string; at: number }>();

export async function evaluateAlertRules(): Promise<Observation[]> {
  const rules = listAlertRules().filter((r) => r.enabled);
  const obs: Observation[] = [];
  for (const rule of rules) {
    const point = getLatestMetric(rule.target, rule.metric as MetricName);
    if (!point) continue;

    const breached = compareOp(point.value, rule.op, rule.threshold);
    const open = getOpenAlertForRule(rule.id);
    // #1977 incident store: every evaluated rule is one observation of its (rule, target)
    obs.push({
      kind: "alert", target: `${rule.name} @ ${rule.target}`, failing: breached, severity: "warning", source: "alert-rules",
      title: `ALERT: ${rule.name}`, detail: `${rule.target} ${rule.metric} ${rule.op} ${rule.threshold} (current: ${point.value})`,
    });

    if (breached && !open) {
      const fired = recordAlertFired(rule.id, rule.target, rule.metric, point.value);
      const jev = await jevAlertPriority({ rule: rule.name, target: rule.target, metric: rule.metric, op: rule.op, threshold: rule.threshold, value: point.value });
      if (jev.call) jevCalls.set(rule.id, { call: jev.call, at: Date.now() });
      sendNotification({
        title: `ALERT: ${rule.name}`,
        message: `${rule.target} ${rule.metric} ${rule.op} ${rule.threshold} (current: ${point.value})`,
        // #882 S3: Jev may re-rank (default|high|urgent, never below default); no opinion = "high" as before
        priority: jev.priority ?? "high",
        tags: ["rotating_light", "alert"],
      });
      // #2119 the rule's target container: its service's own alert channel hears it too
      void postToChannel(channelForContainer(rule.target), { kind: "alert-rule", title: `ALERT: ${rule.name}`, message: `${rule.target} ${rule.metric} ${rule.op} ${rule.threshold} (current: ${point.value})`, priority: 4, tags: "rotating_light" });
      pollerEvents.emit("alert", fired);
    } else if (!breached && open) {
      recordAlertResolved(open.id);
      // #882 outcome: how long the alert stayed open is the observed answer to "how urgent was it"
      const asked = jevCalls.get(rule.id);
      if (asked) { jevCalls.delete(rule.id); void jevAlertOutcome(asked.call, Date.now() - asked.at); }
      sendNotification({
        title: `RESOLVED: ${rule.name}`,
        message: `${rule.target} ${rule.metric} back within bounds (current: ${point.value})`,
        priority: "default",
        tags: ["white_check_mark"],
      });
      void postToChannel(channelForContainer(rule.target), { kind: "alert-rule-resolved", title: `RESOLVED: ${rule.name}`, message: `${rule.target} ${rule.metric} back within bounds (current: ${point.value})`, priority: 2, tags: "white_check_mark" });
      pollerEvents.emit("alert-resolved", { ...open, status: "resolved" });
    }
  }
  return obs;
}

/** #1977 this tick's VM probes as incident observations (a VM that was not probed is not observed). */
export function vmObservations(snap: FleetHealthSnapshot): Observation[] {
  return snap.vms.filter((v) => !v.cached).map((v) => ({
    kind: "vm-unreachable", target: v.vm, failing: !v.reachable, severity: "critical" as const, source: "poller",
    title: `VM unreachable: ${v.vm}`, detail: v.error ?? undefined,
  }));
}

/** A failed incident write never fails the tick. */
function safeIncidents(obs: Observation[]): void {
  try {
    const now = new Date().toISOString();
    applyIncidentPlan(reconcile(getIncidents({ status: "open", limit: 100_000 }), obs, now), now);
  } catch (err) {
    process.stderr.write(`[c3-api] incident store write failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

async function runTick(): Promise<void> {
  if (_running) return; // never overlap ticks
  _running = true;
  _tickCount++;
  setTimeout(() => void sampleHosts().catch((err) => process.stderr.write(`[c3-api] host sample failed: ${err instanceof Error ? err.message : String(err)}\n`)), TICK_INTERVAL_MS / 2).unref?.();
  // #1977 per-phase timings of this tick (kept in memory, GET /v2/health/phases)
  const timing: TickTiming = { tick: _tickCount, started: new Date().toISOString(), total_ms: 0, phases: {}, vms: {} };
  const t0 = Date.now();
  try {
    const snap = await timePhase(timing, "sample", () => sampleAllTargets());
    _lastSnapshot = snap;
    for (const v of snap.vms) if (!v.cached && typeof v.latency_ms === "number") timing.vms[v.vm] = v.latency_ms;
    await timePhase(timing, "broadcast", () => { pollerEvents.emit("health", snap); });

    if (_tickCount % ROLLUP_EVERY_N_TICKS === 0) {
      await timePhase(timing, "rollup", () => rollupMetrics());
    }

    const alertObs = await timePhase(timing, "alerts", () => evaluateAlertRules());
    if (_tickCount % ALERT_PROBE_EVERY_N_TICKS === 1 % ALERT_PROBE_EVERY_N_TICKS && !_alertProbeRunning) {
      _alertProbeRunning = true;
      void runAlertProbes()
        .then((r) => { _alertProbeObs = r.observations; if (r.posts.length) process.stdout.write(`[c3-api] alert probes: ${r.posts.join(", ")}\n`); })
        .catch((err) => process.stderr.write(`[c3-api] alert probes failed: ${err instanceof Error ? err.message : String(err)}\n`))
        .finally(() => { _alertProbeRunning = false; });
    }
    // #2208 the deploy history is read from the finished Ship runs every SHIP_INGEST_EVERY_N_TICKS ticks, detached from the tick
    if (_tickCount % SHIP_INGEST_EVERY_N_TICKS === 2 % SHIP_INGEST_EVERY_N_TICKS) {
      void runShipIngest({ pages: _tickCount < 5 ? 2 : 1 })
        .then((r) => { const l = (r as { last?: { ingested: number; events: number } }).last; if (l && l.ingested) process.stdout.write(`[c3-api] ship ingest: ${l.ingested} run(s), ${l.events} deploy event(s)\n`); })
        .catch((err) => process.stderr.write(`[c3-api] ship ingest failed: ${err instanceof Error ? err.message : String(err)}\n`));
    }
    if (due(_tickCount, PATH_EVERY_N_TICKS) && !_pathsRunning) {
      _pathsRunning = true;
      void Promise.all([samplePaths(), sampleEdge()])
        .catch((err) => process.stderr.write(`[c3-api] path probe failed: ${err instanceof Error ? err.message : String(err)}\n`))
        .finally(() => { _pathsRunning = false; });
    }
    const probeObs = _alertProbeObs;
    _alertProbeObs = [];
    await timePhase(timing, "incidents", () => safeIncidents([...vmObservations(snap), ...alertObs, ...probeObs]));
  } catch (err) {
    timing.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    process.stderr.write(`[c3-api] poller tick failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  } finally {
    timing.total_ms = Date.now() - t0;
    _tickTimings.push(timing);
    _running = false;
  }
}

/** Start the single background poller tick. Safe to call multiple times. */
export function startPoller(): void {
  if (_timer) return;
  _timer = setInterval(runTick, TICK_INTERVAL_MS);
  _timer.unref?.();
  // Kick one off immediately so /metrics and /stream/health have data
  // without waiting a full interval after boot.
  void runTick();
}

export function stopPoller(): void {
  if (_timer) clearInterval(_timer);
  _timer = null;
}
