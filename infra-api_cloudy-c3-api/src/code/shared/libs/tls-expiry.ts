/**
 * #1977 fleet TLS expiry: every public hostname declared by a service
 * (config.services[*].domain / domains), its certificate's notAfter and the
 * days left, classified ok / warn / critical / expired / error. Pure apart
 * from the injected cert reader, so the tester runs it with node and a fake.
 *   tlsHosts()       — declared public hostnames, deduped and sorted
 *   classifyExpiry() — notAfter + now -> days_left and status
 *   collectTlsExpiry() — reads every host through the injected reader, bounded
 *                        concurrency; a failed read is a row with status error
 */

export type TlsStatus = "ok" | "warn" | "critical" | "expired" | "error";
export interface TlsRow { host: string; services: string[]; not_after: string | null; days_left: number | null; issuer: string | null; status: TlsStatus; error?: string }
export type CertReader = (host: string, port: number) => Promise<{ notAfter: string; issuer: string }>;

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Mesh names are never public (rules/addressing.md); wildcards and paths are not hosts. */
function hostOf(raw: unknown): string | null {
  const h = String(raw ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:].*$/, "");
  if (!HOST_RE.test(h) || h.includes(".mesh.")) return null;
  return h;
}

/** host -> declaring services, from enabled services' domain (string, comma list or array) and domains. */
export function tlsHosts(services: Record<string, unknown> | undefined): Array<{ host: string; services: string[] }> {
  const acc = new Map<string, Set<string>>();
  for (const [name, raw] of Object.entries(services ?? {})) {
    const s = (raw ?? {}) as Record<string, unknown>;
    if (s.enabled === false) continue;
    const vals = [s.domain, s.domains].flatMap((v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []));
    for (const v of vals) {
      const h = hostOf(v);
      if (h) (acc.get(h) ?? acc.set(h, new Set()).get(h)!).add(name);
    }
  }
  return [...acc.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([host, s]) => ({ host, services: [...s].sort() }));
}

export function classifyExpiry(notAfter: string, nowMs: number, warnDays = 21, critDays = 7): { days_left: number | null; status: TlsStatus } {
  const t = Date.parse(notAfter);
  if (!Number.isFinite(t)) return { days_left: null, status: "error" };
  const days = Math.floor((t - nowMs) / 86_400_000);
  if (t <= nowMs) return { days_left: days, status: "expired" };
  if (days < critDays) return { days_left: days, status: "critical" };
  if (days < warnDays) return { days_left: days, status: "warn" };
  return { days_left: days, status: "ok" };
}

export async function collectTlsExpiry(
  hosts: Array<{ host: string; services: string[] }>, read: CertReader,
  opts: { nowMs?: number; warnDays?: number; critDays?: number; concurrency?: number; port?: number } = {},
): Promise<TlsRow[]> {
  const now = opts.nowMs ?? Date.now();
  const out: TlsRow[] = new Array(hosts.length);
  let next = 0;
  const worker = async () => {
    while (next < hosts.length) {
      const i = next++;
      const { host, services } = hosts[i];
      try {
        const c = await read(host, opts.port ?? 443);
        out[i] = { host, services, not_after: c.notAfter, issuer: c.issuer || null, ...classifyExpiry(c.notAfter, now, opts.warnDays, opts.critDays) };
      } catch (e) {
        out[i] = { host, services, not_after: null, days_left: null, issuer: null, status: "error", error: (e instanceof Error ? e.message : String(e)).slice(0, 160) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 8, hosts.length)) }, worker));
  return out;
}

/** Worst first (expired, critical, warn, error, ok), then fewest days left, then host. */
export function sortTlsRows(rows: TlsRow[]): TlsRow[] {
  const rank: Record<TlsStatus, number> = { expired: 0, critical: 1, warn: 2, error: 3, ok: 4 };
  return [...rows].sort((a, b) => rank[a.status] - rank[b.status] || (a.days_left ?? 1e9) - (b.days_left ?? 1e9) || a.host.localeCompare(b.host));
}
