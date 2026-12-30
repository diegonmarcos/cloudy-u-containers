// #2486 how often a host is probed, from its declared class (_shared/host-classes.json, env C3_HOST_CLASSES). A 1 GB micro host
// pays for every ssh login and `docker stats`, so it gets the full probe every Nth tick, no half-tick host sample and a slower,
// single-try path probe. Pure (test-probe-cadence.ts runs it with node alone). An undeclared host keeps the default cadence.

export interface Cadence { fullEveryTicks: number; hostSample: boolean; pathEveryTicks: number; pathTries: number }

export const DEFAULT_CADENCE: Cadence = { fullEveryTicks: 1, hostSample: true, pathEveryTicks: 5, pathTries: 3 };

/** `keys` are every name the host goes by (declared id, alias). Unparsable or absent declaration = default. */
export function cadenceFor(declaration: string | undefined, keys: readonly string[], fallback: Cadence = DEFAULT_CADENCE): Cadence {
  let classes: Record<string, { hosts?: string[]; probe?: Record<string, unknown> }>;
  try { classes = JSON.parse(declaration ?? "").classes ?? {}; } catch { return fallback; }
  const cls = Object.values(classes).find((c) => c.hosts?.some((h) => keys.includes(h)));
  const p = cls?.probe;
  if (!p) return fallback;
  const n = (v: unknown, d: number) => (typeof v === "number" && v >= 1 ? Math.floor(v) : d);
  return {
    fullEveryTicks: n(p.full_every_ticks, fallback.fullEveryTicks),
    hostSample: typeof p.host_sample === "boolean" ? p.host_sample : fallback.hostSample,
    pathEveryTicks: n(p.path_every_ticks, fallback.pathEveryTicks),
    pathTries: n(p.path_tries, fallback.pathTries),
  };
}

/** Ticks count from 1: the first tick always probes. */
export const due = (tick: number, every: number): boolean => (tick - 1) % every === 0;

/** A probe of one key that is already running is not started a second time (the running one's promise is returned). */
export function coalescer<T>(): (key: string, run: () => Promise<T>) => Promise<T> {
  const inflight = new Map<string, Promise<T>>();
  return (key, run) => {
    let p = inflight.get(key);
    if (!p) { p = run().finally(() => inflight.delete(key)); inflight.set(key, p); }
    return p;
  };
}
