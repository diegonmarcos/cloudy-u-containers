/**
 * #1977 incident store: an incident is one outage of one target, from the
 * first failing observation to the first good one. The poller feeds it every
 * tick (VM unreachable) and the alert evaluator feeds it (alert fired /
 * resolved); an operator can open or resolve one by hand. Pure decision
 * logic here (no sqlite), so the tester runs it with node; db.ts stores it.
 *   incidentKey()   — kind + target, the identity of an open incident
 *   reconcile()     — open incidents + this tick's observations -> what to
 *                     open, touch (still failing) and resolve
 */

export type Severity = "info" | "warning" | "critical";
export interface Incident {
  id: number;
  kind: string;
  target: string;
  severity: Severity;
  title: string;
  detail: string | null;
  source: string;
  status: "open" | "resolved";
  opened_at: string;
  last_seen: string;
  resolved_at: string | null;
  occurrences: number;
}
/** One check of one target this tick: failing (with what), or good. */
export interface Observation { kind: string; target: string; failing: boolean; severity?: Severity; title?: string; detail?: string; source?: string }
export interface Plan {
  open: Array<Omit<Incident, "id" | "status" | "resolved_at" | "occurrences" | "last_seen">>;
  touch: Array<{ id: number; detail: string | null }>;
  resolve: number[];
}

export const SEVERITIES: Severity[] = ["info", "warning", "critical"];
export const incidentKey = (kind: string, target: string) => `${kind}\u0000${target}`;

/**
 * Only kinds that were observed this tick can resolve: a VM probe that did not
 * run says nothing about that VM, and a manual incident is never auto-resolved.
 */
export function reconcile(open: Incident[], obs: Observation[], nowIso: string): Plan {
  const plan: Plan = { open: [], touch: [], resolve: [] };
  const openBy = new Map(open.filter((i) => i.status === "open").map((i) => [incidentKey(i.kind, i.target), i]));
  const seen = new Set<string>();
  for (const o of obs) {
    const k = incidentKey(o.kind, o.target);
    if (seen.has(k)) continue;
    seen.add(k);
    const cur = openBy.get(k);
    if (o.failing && !cur) {
      plan.open.push({
        kind: o.kind, target: o.target, severity: o.severity ?? "warning", title: o.title ?? `${o.kind}: ${o.target}`,
        detail: o.detail ?? null, source: o.source ?? "poller", opened_at: nowIso,
      });
    } else if (o.failing && cur) {
      plan.touch.push({ id: cur.id, detail: o.detail ?? cur.detail });
    } else if (!o.failing && cur) {
      plan.resolve.push(cur.id);
    }
  }
  return plan;
}

/** Open incidents first (newest first), then resolved (newest first). */
export function sortIncidents(rows: Incident[]): Incident[] {
  return [...rows].sort((a, b) => (a.status === b.status ? b.opened_at.localeCompare(a.opened_at) : a.status === "open" ? -1 : 1));
}

/** Seconds an incident lasted (or has lasted so far). */
export function durationS(i: Incident, nowMs: number): number {
  const end = i.resolved_at ? Date.parse(i.resolved_at) : nowMs;
  return Math.max(0, Math.round((end - Date.parse(i.opened_at)) / 1000));
}
