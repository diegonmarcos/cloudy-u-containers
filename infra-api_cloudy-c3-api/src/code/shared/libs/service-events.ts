/**
 * #1977 C3 API health gaps, per SERVICE (container) instead of per VM: the pure parts of the service history, kept free of
 * sqlite/ssh imports so the tester (src/test-service-events.ts) runs them with plain `node`.
 *
 *   parseDockerInspect() — the poller's `docker inspect` lines -> one state per container (status, restart count, OOM flag,
 *                          started/finished time, exit code)
 *   diffServiceStates()  — this tick's states against the last known ones -> the events worth a row: first seen, state change,
 *                          restart (restart count up or a new start time), OOM kill, gone (no longer listed on a reachable VM).
 *                          Rows are written on CHANGE only, so the table stays small on the VM's disk (one row per container per
 *                          tick would be ~100k rows a day).
 *   serviceUptime()      — time-weighted running share per container over a window, from those change events
 *   restartHistory()     — the restart and OOM events, newest first
 */

/** One container as `docker inspect` describes it on one VM. */
export interface ServiceState {
  vm: string;
  name: string;
  /** docker's State.Status: created | restarting | running | removing | paused | exited | dead */
  state: string;
  restartCount: number;
  oomKilled: boolean;
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
}

export type ServiceEventKind = "seen" | "state" | "restart" | "oom" | "gone";

/** One stored row of service_events. */
export interface ServiceEvent {
  ts: string;
  vm: string;
  name: string;
  kind: ServiceEventKind;
  state: string;
  restart_count: number | null;
  oom_killed: boolean;
  started_at: string | null;
  exit_code: number | null;
  detail: string;
}

/** The inspect format the poller asks for; parseDockerInspect reads exactly these seven fields in this order. */
export const INSPECT_FORMAT = "{{.Name}}|{{.State.Status}}|{{.RestartCount}}|{{.State.OOMKilled}}|{{.State.StartedAt}}|{{.State.FinishedAt}}|{{.State.ExitCode}}";

/** The shell the poller appends to its batched SSH call (no container = an empty block, docker missing = an empty block). */
export const INSPECT_CMD = `(docker ps -aq 2>/dev/null | xargs -r docker inspect --format '${INSPECT_FORMAT}' 2>/dev/null || true)`;

const ZERO_TIME = "0001-01-01T00:00:00Z";

/** `docker inspect --format INSPECT_FORMAT` output -> states; a malformed line is skipped, never guessed. */
export function parseDockerInspect(vm: string, text: string | null | undefined): ServiceState[] {
  if (!text) return [];
  const out: ServiceState[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const f = line.split("|");
    if (f.length !== 7) continue;
    const [name, state, rc, oom, started, finished, exit] = f;
    const n = name.replace(/^\//, "").trim();
    const restartCount = parseInt(rc, 10);
    if (!n || !state || !Number.isFinite(restartCount) || (oom !== "true" && oom !== "false")) continue;
    const ex = parseInt(exit, 10);
    out.push({
      vm, name: n, state: state.trim(), restartCount, oomKilled: oom === "true",
      startedAt: started === ZERO_TIME ? "" : started.trim(), finishedAt: finished === ZERO_TIME ? "" : finished.trim(),
      exitCode: Number.isFinite(ex) ? ex : null,
    });
  }
  return out;
}

export const keyOf = (vm: string, name: string) => `${vm}/${name}`;

function ev(ts: string, s: ServiceState, kind: ServiceEventKind, detail: string): ServiceEvent {
  return {
    ts, vm: s.vm, name: s.name, kind, state: s.state, restart_count: s.restartCount, oom_killed: s.oomKilled,
    started_at: s.startedAt || null, exit_code: s.exitCode, detail,
  };
}

/**
 * The events of one tick of one VM. [prev] holds the last known state per `vm/name` (seeded from the newest stored event of each
 * container when the API starts); [cur] is what this tick saw on [vm]. Only a reachable VM's tick may report a container as gone
 * (the caller never calls this for an unreachable VM, so an SSH failure is never read as every container gone; an empty listing records
 * nothing either).
 */
export function diffServiceStates(prev: ReadonlyMap<string, ServiceState>, vm: string, cur: ServiceState[], ts: string): ServiceEvent[] {
  // an empty listing (docker not answering, the block cut off) is never read as every container gone: nothing is recorded
  if (cur.length === 0) return [];
  const out: ServiceEvent[] = [];
  const seen = new Set<string>();
  for (const s of cur) {
    const k = keyOf(s.vm, s.name);
    seen.add(k);
    const p = prev.get(k);
    if (!p) { out.push(ev(ts, s, "seen", `first seen: ${s.state}`)); continue; }
    if (s.restartCount > p.restartCount)
      out.push(ev(ts, s, "restart", `restart count ${p.restartCount} -> ${s.restartCount}`));
    else if (s.startedAt && p.startedAt && s.startedAt !== p.startedAt)
      out.push(ev(ts, s, "restart", `started again at ${s.startedAt} (was ${p.startedAt})`));
    if (s.oomKilled && (!p.oomKilled || (s.startedAt !== p.startedAt && s.startedAt !== "")))
      out.push(ev(ts, s, "oom", `OOM killed (exit ${s.exitCode ?? "?"}, finished ${s.finishedAt || "?"})`));
    if (s.state !== p.state) out.push(ev(ts, s, "state", `${p.state} -> ${s.state}`));
  }
  for (const [k, p] of prev) {
    if (p.vm !== vm || seen.has(k) || p.state === "gone") continue;
    out.push({ ...ev(ts, p, "gone", `no longer listed on ${vm} (was ${p.state})`), state: "gone" });
  }
  return out;
}

/** The last known state of a container from its newest event (to seed the poller's memory after a restart of the API). */
export function stateFromEvent(e: ServiceEvent): ServiceState {
  return {
    vm: e.vm, name: e.name, state: e.state, restartCount: e.restart_count ?? 0, oomKilled: e.oom_killed,
    startedAt: e.started_at ?? "", finishedAt: "", exitCode: e.exit_code,
  };
}

/** Apply one tick's events to the known states (what the poller keeps between ticks). */
export function applyEvents(known: Map<string, ServiceState>, cur: ServiceState[], events: ServiceEvent[]): void {
  for (const s of cur) known.set(keyOf(s.vm, s.name), s);
  for (const e of events) if (e.kind === "gone") {
    const k = keyOf(e.vm, e.name);
    const p = known.get(k);
    if (p) known.set(k, { ...p, state: "gone" });
  }
}

export interface ServiceUptime {
  vm: string;
  name: string;
  /** share of the observed part of the window the container was running, in percent (null = never observed in the window) */
  uptime_pct: number | null;
  running_s: number;
  observed_s: number;
  state: string;
  restarts: number;
  ooms: number;
  last_event: string;
}

/**
 * Time-weighted uptime per container over [from, to] (ISO). [events] are every event of the containers, oldest first or not
 * (they are sorted here), INCLUDING the newest event before [from] of each container (it gives the state at the window start).
 * Time before a container's first known state is not observed (it does not count as down).
 */
export function serviceUptime(events: ServiceEvent[], from: string, to: string): ServiceUptime[] {
  const t0 = Date.parse(from), t1 = Date.parse(to);
  const by = new Map<string, ServiceEvent[]>();
  for (const e of [...events].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const k = keyOf(e.vm, e.name);
    (by.get(k) ?? by.set(k, []).get(k)!).push(e);
  }
  const out: ServiceUptime[] = [];
  for (const es of by.values()) {
    let running = 0, observed = 0, restarts = 0, ooms = 0;
    for (let i = 0; i < es.length; i++) {
      const e = es[i];
      const ts = Date.parse(e.ts);
      if (ts >= t0 && ts <= t1) { if (e.kind === "restart") restarts++; if (e.kind === "oom") ooms++; }
      const a = Math.max(ts, t0);
      const b = Math.min(i + 1 < es.length ? Date.parse(es[i + 1].ts) : t1, t1);
      if (b <= a) continue;
      observed += b - a;
      if (e.state === "running") running += b - a;
    }
    const last = es[es.length - 1];
    out.push({
      vm: last.vm, name: last.name, uptime_pct: observed > 0 ? Math.round((running / observed) * 10000) / 100 : null,
      running_s: Math.round(running / 1000), observed_s: Math.round(observed / 1000), state: last.state, restarts, ooms, last_event: last.ts,
    });
  }
  return out.sort((a, b) => a.vm.localeCompare(b.vm) || a.name.localeCompare(b.name));
}

/** The restart and OOM events, newest first. */
export function restartHistory(events: ServiceEvent[]): ServiceEvent[] {
  return events.filter((e) => e.kind === "restart" || e.kind === "oom").sort((a, b) => b.ts.localeCompare(a.ts));
}
