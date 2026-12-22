// ── Pure drift-matching helpers (ticket #476) ───────────────────────────
//
// Extracted verbatim from code/shared/libs/health.ts so that healthDrift()
// and its tester can share ONE implementation without dragging in the
// runtime (config.json, SSH, docker, filesystem). This module has ZERO
// imports by design: importing it must never load the VM/container runtime,
// which is what let the old test-drift-multi-container.ts justify an inline
// port that silently drifted from production.
//
// The behaviour here is the canonical one — it is what healthDrift() in
// health.ts used before the extraction. Do not "improve" it in one caller
// and forget the other; change it here and both move together.
//
// Motivations (kept from the original sites):
//   - "Up" prefix (case-insensitive) is liveness, not existence: `docker ps
//     -a` lists Exited/Created/Dead containers too, and a declared service
//     only counts as deployed while at least one of its containers is
//     actually running (ticket #395 — umami was reported deployed=true
//     status=ok while all three of its containers were Exited).
//   - Glob patterns like "photoprism_*" (from build.json container_name
//     entries) match any deployed container whose name fits, falling back to
//     an exact-name match for legacy single-container services.

export interface DriftContainer {
  name?: string;
  status?: string;
}

export function hasGlob(pat: string): boolean {
  return pat.includes("*") || pat.includes("?");
}

export function globToRegex(pat: string): RegExp {
  return new RegExp("^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}

// True when ANY deployed name matches ANY declared pattern (exact or glob).
export function isDeployed(declared: string[], deployed: string[]): boolean {
  return deployed.some((name) =>
    declared.some((pat) => (hasGlob(pat) ? globToRegex(pat).test(name) : pat === name))
  );
}

// Liveness, not existence (ticket #395): only statuses starting with "Up"
// (case-insensitive) count as running.
export function isRunning(status: string | undefined): boolean {
  return (status ?? "").toLowerCase().startsWith("up");
}

// Reduce a docker ps -a listing to the names of the containers actually
// running. `?? ""` mirrors health.ts: a declared-but-unnamed container still
// enters the set (the empty string simply never matches a declared name).
export function runningNames(containers: DriftContainer[]): string[] {
  return containers.filter((c) => isRunning(c.status)).map((c) => c.name ?? "");
}
// ── On-demand containers (#2133) ─────────────────────────────────────────
// A container declared `on_demand: true` (build.json containers.<role>.on_demand) is stopped by design while idle and woken by
// a request (the embeddings front). Stopped is a real STATE, "stopped (on-demand)", never "missing" or "down", and the wake that
// follows is not a crash restart. These helpers keep that rule in one pure place, shared by healthDrift(), the poller's alert
// path and the unit test.

export const STOPPED_ON_DEMAND = "stopped (on-demand)";

export type DriftStatus = "ok" | "missing" | "extra" | "unknown" | "stopped-on-demand";

export interface OnDemandState {
  container: string;
  state: string;
}

// The container names of one declared service whose role carries `on_demand: true` (object form of `containers`, as the
// consolidated data keeps it; the string[] form carries no flags, so it has none).
export function onDemandNames(svc: unknown): string[] {
  const c = ((svc ?? {}) as Record<string, any>).containers;
  if (!c || typeof c !== "object" || Array.isArray(c)) return [];
  return Object.values(c as Record<string, any>)
    .filter((r) => r && typeof r === "object" && r.on_demand === true && typeof r.container_name === "string")
    .map((r) => r.container_name as string);
}

// Every on-demand container name across all declared services.
export function onDemandSet(services: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const svc of Object.values(services ?? {})) for (const n of onDemandNames(svc)) out.add(n);
  return out;
}

// One service's drift verdict. [declared] = every declared container name, [onDemand] = the on-demand ones among them,
// [running] = the names actually running. A service whose other containers run is "ok" and lists its stopped on-demand ones;
// a service with NOTHING running is "stopped-on-demand" only when every declared container is on-demand, else "missing".
export function classifyService(declared: string[], onDemand: string[], running: string[]): { deployed: boolean; status: DriftStatus; onDemand: OnDemandState[] } {
  const deployed = isDeployed(declared, running);
  const stopped = onDemand.filter((n) => !isDeployed([n], running)).map((n) => ({ container: n, state: STOPPED_ON_DEMAND }));
  if (deployed) return { deployed, status: "ok", onDemand: stopped };
  if (declared.length > 0 && declared.every((n) => onDemand.includes(n))) return { deployed, status: "stopped-on-demand", onDemand: stopped };
  return { deployed, status: "missing", onDemand: stopped };
}

// #2230 the containers declared `one_shot: true` (a setup job that runs once and exits): their removal is not an outage.
export function oneShotSet(services: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const svc of Object.values(services ?? {})) {
    const c = ((svc ?? {}) as Record<string, any>).containers;
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    for (const r of Object.values(c as Record<string, any>))
      if (r && typeof r === "object" && r.one_shot === true && typeof r.container_name === "string") out.add(r.container_name);
  }
  return out;
}

// #2230 a deploy removes a container and creates it again: one tick that does not list it is not an outage. A "gone" alert is held
// until the NEXT tick of the same VM still does not list it (notify-policy deploy_grace, one poll interval).
// [held] keeps what is waiting per vm/name; returns the held alerts whose container is still absent from [present].
export function confirmGone<T>(held: Map<string, T>, vm: string, present: ReadonlySet<string>, fresh: ReadonlyMap<string, T>): T[] {
  const due: T[] = [];
  for (const [key, alert] of [...held]) {
    if (!key.startsWith(vm + "/")) continue;
    held.delete(key);
    if (!present.has(key.slice(vm.length + 1))) due.push(alert);
  }
  for (const [name, alert] of fresh) held.set(vm + "/" + name, alert);
  return due;
}

// The poller posts crash-class events to a service's alert channel. A "restart" of an on-demand container is its wake (the
// start time changed because a request started it), not a crash: no alert. OOM and gone stay alerts for every container.
// #2201 (alert audit) a "started again at <time> (was <time>)" restart with the restart count UNCHANGED is a recreate (a Ship deploy, a manual compose
// up): the new container starts at count 0. It is history, not an error, and it posted a warning to the service's channel after every deploy (12 in a
// day on cloud-cgc-pub-mcp). A crash the restart policy brought back raises the restart count ("restart count 2 -> 3") and still alerts. `detail`
// undefined keeps the older answer.
export function shouldAlertEvent(kind: string, name: string, onDemand: ReadonlySet<string>, detail?: string, oneShot: ReadonlySet<string> = new Set()): boolean {
  if (kind === "gone" && oneShot.has(name)) return false;
  if (kind === "restart") return !onDemand.has(name) && (detail === undefined || /^restart count \d+ -> \d+/.test(detail));
  return kind === "oom" || kind === "gone";
}
