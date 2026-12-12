/**
 * #1977 fleet per-phase timings: how long each phase of the poller tick took
 * (sample = the batched SSH probe of every VM, rollup, alerts, broadcast),
 * plus each VM's own probe time inside the sample phase. Kept in memory (the
 * last N ticks); pure, no sqlite/ssh imports, so the tester runs it with node.
 *   timePhase()     — run one phase and record its duration (also on throw)
 *   TickRing        — the last N tick timings, newest first
 *   phaseSummary()  — per phase and per VM: count, last, p50, p95, max (ms)
 */

export interface TickTiming {
  tick: number;
  started: string;
  total_ms: number;
  /** phase name -> duration (ms), in the order they ran */
  phases: Record<string, number>;
  /** VM id -> that VM's probe round trip inside the sample phase (ms) */
  vms: Record<string, number>;
  error?: string;
}

/** Run fn as the phase `name` of `t`; its duration is recorded even when it throws. */
export async function timePhase<T>(t: TickTiming, name: string, fn: () => Promise<T> | T, now: () => number = Date.now): Promise<T> {
  const t0 = now();
  try {
    return await fn();
  } finally {
    t.phases[name] = now() - t0;
  }
}

export class TickRing {
  private buf: TickTiming[] = [];
  readonly capacity: number;
  constructor(capacity = 120) { this.capacity = capacity; }
  push(t: TickTiming): void {
    this.buf.push(t);
    if (this.buf.length > this.capacity) this.buf.splice(0, this.buf.length - this.capacity);
  }
  /** newest first */
  list(limit = this.capacity): TickTiming[] {
    return this.buf.slice(-Math.max(0, limit)).reverse();
  }
}

export interface PhaseStats { count: number; last: number; p50: number; p95: number; max: number }

/** Nearest-rank percentile of an ascending array. */
function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function stats(valuesNewestFirst: number[]): PhaseStats {
  const s = [...valuesNewestFirst].sort((a, b) => a - b);
  return { count: s.length, last: valuesNewestFirst[0], p50: pct(s, 50), p95: pct(s, 95), max: s[s.length - 1] };
}

/** Ticks newest first -> stats per phase, per VM and for the whole tick. */
export function phaseSummary(ticks: TickTiming[]): { total: PhaseStats | null; phases: Record<string, PhaseStats>; vms: Record<string, PhaseStats> } {
  const by = (pick: (t: TickTiming) => Record<string, number>) => {
    const acc: Record<string, number[]> = {};
    for (const t of ticks) for (const [k, v] of Object.entries(pick(t))) if (Number.isFinite(v)) (acc[k] ??= []).push(v);
    return Object.fromEntries(Object.entries(acc).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stats(v)]));
  };
  return { total: ticks.length ? stats(ticks.map((t) => t.total_ms)) : null, phases: by((t) => t.phases), vms: by((t) => t.vms) };
}
