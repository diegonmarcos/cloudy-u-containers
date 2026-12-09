// #1977 endpoint-list route: every declared health endpoint of the fleet, read from the consolidated
// service declarations (config.services), WITHOUT probing anything. One row per container role:
// the VM it is declared on, its port, its health path and the mesh URL a health check would dial.
// Pure: the route passes config.services in; tested by src/test-endpoint-list.ts.

export interface EndpointEntry {
  service: string;
  role: string;
  container: string;
  vm: string | null;
  port: number | null;
  path: string | null;
  dns: string | null;
  mesh_url: string | null;
  public_domain: string | null;
  enabled: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const healthPath = (v: unknown): string | null => {
  const s = str(v) ?? str((v as { path?: unknown } | null)?.path);
  return s && s.startsWith("/") ? s : null;
};

/** config.services (raw build.json shape, keyed by service name) -> one endpoint row per container role. */
export function endpointList(services: Record<string, unknown>): EndpointEntry[] {
  const out: EndpointEntry[] = [];
  for (const [service, raw] of Object.entries(services ?? {})) {
    const s = (raw ?? {}) as Record<string, any>;
    const roles: [string, Record<string, any>][] =
      s.containers && typeof s.containers === "object" && !Array.isArray(s.containers) && Object.keys(s.containers).length
        ? Object.entries(s.containers as Record<string, Record<string, any>>)
        : [["app", { container_name: service }]];
    for (const [role, c0] of roles) {
      const c = (c0 ?? {}) as Record<string, any>;
      const port = int(c.port) ?? (role === "app" ? int(s.port) : null);
      const path = healthPath(c.healthcheck) ?? (role === "app" ? healthPath(s.health) : null);
      const dns = str(c.dns) ?? (role === "app" ? str(s.dns) : null);
      out.push({
        service,
        role,
        container: str(c.container_name) ?? service,
        vm: str(s.vm),
        port,
        path,
        dns,
        mesh_url: dns && port ? `http://${dns}:${port}${path ?? ""}` : null,
        public_domain: str(s.domain),
        enabled: s.enabled !== false,
      });
    }
  }
  return out.sort((a, b) => a.service.localeCompare(b.service) || a.role.localeCompare(b.role));
}

/** Optional filters of the route: vm (exact), service (exact), enabled-only unless all=true. */
export function filterEndpoints(rows: EndpointEntry[], q: { vm?: string; service?: string; all?: boolean }): EndpointEntry[] {
  return rows.filter((r) => (q.all || r.enabled) && (!q.vm || r.vm === q.vm) && (!q.service || r.service === q.service));
}
