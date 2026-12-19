// #2201 the containers each host DECLARES (deploy.host of the container's build.json, read through config.services): the Cloud
// Chat alert router uses it to tell a real tier1 failure (a container declared on that host) from a watchdog list that names a
// container the host never runs (a config warning in the host's channel, not a page). Pure: the route passes config.services in.
export interface DeclSvc { vm?: string; containers?: string[] }
export interface Declared { generated_at: string; hosts: Record<string, string[]>; all: string[] }

/** {host: sorted container names}. A service on host "all" lands in `all` (declared on every host); "local" and empty hosts declare nothing. Pure. */
export function declaredContainers(services: Record<string, DeclSvc>, now = Date.now()): Declared {
  const hosts: Record<string, Set<string>> = {};
  const all = new Set<string>();
  for (const [name, s] of Object.entries(services ?? {})) {
    const vm = String(s?.vm ?? "").trim();
    if (!vm || vm === "local") continue;
    const names = [name, ...(Array.isArray(s.containers) ? s.containers : []).filter((c) => typeof c === "string" && c)];
    for (const n of names) (vm === "all" ? all : (hosts[vm] ??= new Set())).add(n);
  }
  const sorted = (x: Set<string>) => [...x].sort();
  return { generated_at: new Date(now).toISOString(), hosts: Object.fromEntries(Object.keys(hosts).sort().map((h) => [h, sorted(hosts[h])])), all: sorted(all) };
}
