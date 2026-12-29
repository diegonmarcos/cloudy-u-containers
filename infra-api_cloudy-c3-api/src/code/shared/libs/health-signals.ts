// ── #2248 edge status codes, device probe targets, DAG and runner events (Cloud C3 > Obsv > Health) ─────────────────────
// Pure and dependency-free (test-health-signals.ts runs it with node alone): the Caddy access-log command and its parser, the
// declared devices the hub probes, and the two event shapes GET /events adds. What a source did not say is absent, never 0.

export const EDGE_WINDOW_S = 900;
export const CADDY_LOG = "/var/log/caddy/access.log";

/** Counts the edge's requests of the last window by host and status class, inside the caddy container (the log is root-only). */
export function edgeCmd(windowS = EDGE_WINDOW_S): string {
  const awk = '{ if (!match($0,/"ts":[0-9.]+/)) next; t=substr($0,RSTART+5,RLENGTH-5)+0; if (t<since) next; h="?"; ' +
    'if (match($0,/"host":"[^"]*"/)) h=substr($0,RSTART+8,RLENGTH-9); if (!match($0,/"status":[1-5][0-9][0-9]/)) next; n[h" "substr($0,RSTART+9,1)]++ } ' +
    'END { for (k in n) print "C", k, n[k]; print "END" }';
  return `docker exec caddy awk -v since=$(($(date +%s)-${Math.trunc(windowS)})) '${awk}' ${CADDY_LOG}`;
}

export interface EdgeHost { host: string; total: number; s2xx: number; s3xx: number; s4xx: number; s5xx: number }
export interface EdgeStatus { window_s: number; total: number; s2xx: number; s3xx: number; s4xx: number; s5xx: number; hosts: EdgeHost[] }

const CLASS = { "1": "s2xx", "2": "s2xx", "3": "s3xx", "4": "s4xx", "5": "s5xx" } as const;

/** Null when the log was not read to its end (a failed read is not "no requests"). Hosts with the most 5xx first. */
export function parseEdge(out: string, windowS = EDGE_WINDOW_S): EdgeStatus | null {
  const lines = out.split("\n").map((l) => l.trim());
  if (!lines.includes("END")) return null;
  const hosts = new Map<string, EdgeHost>();
  for (const l of lines) {
    const m = l.match(/^C (\S+) ([1-5]) (\d+)$/);
    if (!m) continue;
    const h = hosts.get(m[1]) ?? { host: m[1], total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 };
    h[CLASS[m[2] as keyof typeof CLASS]] += Number(m[3]);
    h.total += Number(m[3]);
    hosts.set(m[1], h);
  }
  const all = [...hosts.values()].sort((a, b) => b.s5xx - a.s5xx || b.total - a.total || a.host.localeCompare(b.host));
  const sum = (k: "total" | "s2xx" | "s3xx" | "s4xx" | "s5xx") => all.reduce((n, h) => n + h[k], 0);
  return { window_s: windowS, total: sum("total"), s2xx: sum("s2xx"), s3xx: sum("s3xx"), s4xx: sum("s4xx"), s5xx: sum("s5xx"), hosts: all };
}

/** The declared devices (not VMs, not retired) with a mesh address: what the hub probes apart from the VM matrix. */
export function deviceTargets(meshPeers: any): Array<{ to: string; family: "v4"; ip: string }> {
  return ((meshPeers?.peers ?? []) as any[])
    .filter((p) => p.class === "device" && p.status === "active")
    .flatMap((p) => {
      const ip = String(p.meshes?.wg0?.ip4 ?? p.meshes?.["wg-public"]?.ip4 ?? "");
      return ip ? [{ to: String(p.id), family: "v4" as const, ip }] : [];
    });
}

export interface SignalEvent { type: "dag" | "runner"; ts: string; summary: string; detail: Record<string, unknown> }

const DAG_SLOW_MS = 60_000;

/** Dagu GET /dag-runs: the runs that did not succeed or ran a minute or longer (the every-ten-minutes checks would bury the rest). */
export function dagEvents(body: any): SignalEvent[] {
  return ((body?.dagRuns ?? []) as any[]).flatMap((r) => {
    const start = Date.parse(r.startedAt ?? "");
    if (Number.isNaN(start)) return [];
    const end = Date.parse(r.finishedAt ?? "");
    const ms = Number.isNaN(end) ? null : end - start;
    if (r.statusLabel === "succeeded" && (ms ?? 0) < DAG_SLOW_MS) return [];
    return [{
      type: "dag" as const, ts: new Date(start).toISOString(),
      summary: `DAG ${r.name}: ${r.statusLabel}${ms === null ? "" : ` (${Math.round(ms / 1000)} s)`}`,
      detail: { target: r.name, status: r.statusLabel, durationMs: ms },
    }];
  });
}

/** The Ship jobs a runner took, from the /ship/progress feed. A build on a GitHub-hosted runner loads no VM of the fleet. */
export function runnerEvents(feed: any): SignalEvent[] {
  return ((feed?.runs ?? []) as any[]).flatMap((run) => ((run.jobs ?? []) as any[]).flatMap((j) => {
    if (!j.runner || !j.startedAt) return [];
    const vm = j.kind === "build" && String(j.runner).startsWith("GitHub Actions") ? "github" : j.vm;
    return [{
      type: "runner" as const, ts: new Date(j.startedAt * 1000).toISOString(),
      summary: `${j.name} on ${j.runner}: ${j.state}${j.runS == null ? "" : ` (${j.runS} s)`}`,
      detail: { vm, runner: j.runner, run: run.number, state: j.state, url: j.url, durationMs: j.runS == null ? null : j.runS * 1000 },
    }];
  }));
}
