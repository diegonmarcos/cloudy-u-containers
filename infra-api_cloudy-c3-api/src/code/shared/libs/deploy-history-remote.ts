// #2201 obs.debug.db_deploy reads the deploy history from the c3 API route that serves it (GET /db/deploy/history). The MCP server used to read its
// OWN sqlite file, which nothing writes (the ingest of the finished Ship runs lives in the c3 API process), so the tool answered [] while the route
// held the rows. Pure apart from the injected fetch. No import, so the contract test runs it as it is.
export interface DeployHistoryQuery { service?: string; limit?: number }

export function deployHistoryUrl(base: string, q: DeployHistoryQuery): string {
  const p = new URLSearchParams();
  if (q.service) p.set("service", q.service);
  if (q.limit !== undefined && Number.isFinite(q.limit)) p.set("limit", String(Math.max(1, Math.floor(q.limit))));
  return `${base.replace(/\/+$/, "")}/db/deploy/history${p.size ? `?${p}` : ""}`;
}

/** The rows exactly as the route serves them; an unreachable or refusing API throws (an empty list must never mean "could not read"). */
export async function remoteDeployHistory(q: DeployHistoryQuery, opts: { base?: string; fetchImpl?: typeof fetch } = {}): Promise<unknown[]> {
  const base = opts.base ?? process.env.C3_INFRA_API_URL ?? "http://c3-infra-api.mesh.diegonmarcos.com:8081";
  const r = await (opts.fetchImpl ?? fetch)(deployHistoryUrl(base, q), { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`c3 API /db/deploy/history answered HTTP ${r.status}`);
  const body = await r.json();
  if (!Array.isArray(body)) throw new Error("c3 API /db/deploy/history did not answer a list");
  return body;
}
