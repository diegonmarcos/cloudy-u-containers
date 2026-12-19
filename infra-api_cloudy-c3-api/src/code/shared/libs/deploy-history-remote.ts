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

// ── writing: a deploy run through the MCP's deploy tool is recorded in the c3 API's table (the one the route serves) ─────────────────────
export interface DeployEvent { service: string; step: string; success: boolean; duration_ms: number | null; output: string | null }

/** The body a deploy attempt posts. Every field recordDeploy ever wrote locally (service, step, success, duration_ms, output) is carried; ts is the server's clock. */
export function deployEventBody(service: string, step: string, success: boolean, durationMs?: number, output?: string): DeployEvent {
  return { service, step, success: !!success, duration_ms: durationMs === undefined || !Number.isFinite(durationMs) ? null : Math.round(durationMs), output: output ?? null };
}

/** Validates a posted event (the route's input); throws a message naming the bad field. */
export function parseDeployEvent(b: unknown): DeployEvent {
  const o = (b ?? {}) as Record<string, unknown>;
  if (typeof o.service !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(o.service)) throw new Error("service must be 1..120 chars of [A-Za-z0-9_.:-]");
  if (typeof o.step !== "string" || o.step.length < 1 || o.step.length > 200) throw new Error("step must be a 1..200 char string");
  if (typeof o.success !== "boolean") throw new Error("success must be a boolean");
  if (o.duration_ms !== undefined && o.duration_ms !== null && (typeof o.duration_ms !== "number" || !Number.isFinite(o.duration_ms) || o.duration_ms < 0)) throw new Error("duration_ms must be a non-negative number or null");
  if (o.output !== undefined && o.output !== null && typeof o.output !== "string") throw new Error("output must be a string or null");
  return { service: o.service, step: o.step, success: o.success, duration_ms: (o.duration_ms as number | null | undefined) ?? null, output: (o.output as string | null | undefined) ?? null };
}

/** POST one deploy event to the c3 API; throws when the API refuses or cannot be reached (the caller decides what a lost write means). */
export async function postDeployEvent(ev: DeployEvent, opts: { base?: string; fetchImpl?: typeof fetch } = {}): Promise<void> {
  const base = (opts.base ?? process.env.C3_INFRA_API_URL ?? "http://c3-infra-api.mesh.diegonmarcos.com:8081").replace(/\/+$/, "");
  const r = await (opts.fetchImpl ?? fetch)(`${base}/db/deploy/history`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`c3 API POST /db/deploy/history answered HTTP ${r.status}`);
}
