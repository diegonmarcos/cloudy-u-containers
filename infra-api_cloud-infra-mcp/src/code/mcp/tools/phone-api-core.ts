// cloudy-c3-mcp -> the phone's Cloud-Webserver mesh endpoint (#1490). Pure: no imports, so it is testable without the MCP SDK.
//
// The phone serves, on its MESH address only and with the fleet bearer on every path:
//   GET /endpoints/public   the API tab's Public Endpoints page (JSON)
//   GET /endpoints/mesh     the API tab's Mesh Endpoints page (JSON)
//   GET /logs/<app>         the app's log export (recent logcat + crash ring), the app's <package>.logexport provider relayed
// This module builds those requests and refuses anything that is not the mesh: the base URL must be in the mesh namespace
// (*.mesh.diegonmarcos.com) or a mesh-subnet IPv4, never a public host, and the bearer is never written to any output.

export const MESH_SUFFIX = ".mesh.diegonmarcos.com";
export const LOG_METHODS = ["meta", "logs", "crashes", "export"] as const;
export type LogMethod = (typeof LOG_METHODS)[number];

export interface PhoneEnv {
  PHONE_MESH_URL?: string; // e.g. http://<phone-mesh-name-or-ip>:8004 (mesh only)
  PHONE_FLEET_TOKEN?: string; // the fleet bearer, from the sops-managed environment; never printed
  SUPERAPP_FLEET_TOKEN?: string; // the same fleet bearer under the name the container actually carries (mesh-route.ts fleetBearer); used when PHONE_FLEET_TOKEN is unset
}

/** The fleet bearer: PHONE_FLEET_TOKEN, else SUPERAPP_FLEET_TOKEN (the vault key the container is delivered). An unexpanded ${VAR} counts as unset. */
export function phoneToken(env: PhoneEnv): string {
  for (const v of [env.PHONE_FLEET_TOKEN, env.SUPERAPP_FLEET_TOKEN]) {
    const raw = (v ?? "").trim();
    if (raw && !/^\$\{[A-Za-z_][A-Za-z0-9_-]*\}$/.test(raw)) return raw;
  }
  return "";
}

/** When PHONE_MESH_URL is not set: the mesh origin the peer registry (mesh-peers.json) declares for a phone, preferring `prefer`. Pure: the caller passes the peers. */
export function defaultPhoneUrl(peers: Array<{ id: string; kind: string; mcp?: { url?: string } }>, prefer = "samsung-a37"): string | undefined {
  const phones = peers.filter((p) => p.kind === "phone" && p.mcp?.url);
  return (phones.find((p) => p.id === prefer) ?? phones[0])?.mcp?.url;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const MESH_V4 = /^(10\.0\.0|10\.1\.0)\.\d{1,3}$/;

/** The mesh base URL (no trailing slash), or why it is refused. */
export function phoneBase(env: PhoneEnv): Result<string> {
  const raw = (env.PHONE_MESH_URL ?? "").trim();
  if (!raw) return { ok: false, error: "PHONE_MESH_URL is not set (the phone's mesh endpoint, e.g. http://<mesh-name>:8004)" };
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, error: "PHONE_MESH_URL is not a URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "PHONE_MESH_URL must be http(s)" };
  if (u.username || u.password) return { ok: false, error: "PHONE_MESH_URL must not carry credentials" };
  if (u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return { ok: false, error: "PHONE_MESH_URL must be an origin only" };
  const host = u.hostname.toLowerCase();
  const mesh = host.endsWith(MESH_SUFFIX) && host.length > MESH_SUFFIX.length || (MESH_V4.test(host) && host.split(".").every((o) => Number(o) <= 255));
  if (!mesh) return { ok: false, error: `PHONE_MESH_URL host ${host} is not a mesh address (*${MESH_SUFFIX} or 10.0.0.x / 10.1.0.x): the phone's log export is never reached over a public host` };
  return { ok: true, value: `${u.protocol}//${u.host}` };
}

/** An app id or package as the phone's fleet manifest names it: one path segment. */
export function appName(s: unknown): Result<string> {
  if (typeof s !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s) || s.includes("..")) return { ok: false, error: "app must be a fleet app id or package (letters, digits, . _ -)" };
  return { ok: true, value: s };
}

export interface LogsParams { app: unknown; n?: unknown; errors?: unknown; crashes?: unknown; method?: unknown }

/** `/ipc/<app>/logs?...` (the Cloud-Webserver mesh gateway route, #1580; the legacy `/logs/<app>` is being retired) with every number clamped like the provider does. */
export function logsPath(p: LogsParams): Result<string> {
  const a = appName(p.app);
  if (!a.ok) return a;
  const q = new URLSearchParams();
  if (p.method !== undefined) {
    if (!(LOG_METHODS as readonly string[]).includes(String(p.method))) return { ok: false, error: `method must be one of ${LOG_METHODS.join(", ")}` };
    q.set("method", String(p.method));
  }
  if (p.n !== undefined) q.set("n", String(Math.min(2000, Math.max(1, Math.floor(Number(p.n)) || 1))));
  if (p.errors === true || p.errors === 1) q.set("errors", "1");
  if (p.crashes !== undefined) q.set("crashes", String(Math.min(20, Math.max(0, Math.floor(Number(p.crashes)) || 0))));
  const qs = q.toString();
  return { ok: true, value: `/ipc/${encodeURIComponent(a.value)}/logs${qs ? `?${qs}` : ""}` };
}

/** The legacy `/logs/<app>` route (same query as logsPath). Kept as the fallback while the phone still serves it; never removed (#1580). */
export function legacyLogsPath(p: LogsParams): Result<string> {
  const r = logsPath(p);
  return r.ok ? { ok: true, value: r.value.replace(/^\/ipc\/(.+?)\/logs/, "/logs/$1") } : r;
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/** GET one path of the phone's mesh endpoint with the fleet bearer. Returns the body text, or an error that never contains the token. */
export async function phoneGet(path: string, env: PhoneEnv, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 15_000): Promise<Result<string>> {
  const base = phoneBase(env);
  if (!base.ok) return base;
  const token = phoneToken(env);
  if (!token) return { ok: false, error: "no fleet bearer (PHONE_FLEET_TOKEN or SUPERAPP_FLEET_TOKEN): refusing to call the phone without it" };
  const redact = (s: string) => s.split(token).join("***");
  try {
    const r = await fetchImpl(base.value + path, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.text();
    if (r.ok) return { ok: true, value: body };
    const hint = r.status === 401 ? " (the bearer was refused)" : r.status === 503 ? (/no log bridge/i.test(body) ? " (the phone's mesh listener runs without its Android bridge: open Cloud C3 Webserver once, or update it)" : /no fleet token/i.test(body) ? " (the phone has no fleet token: Cloud C3 Webserver > Configs > Fleet token)" : " (the phone's mesh listener is unavailable)") : r.status === 502 ? " (that app's log export did not answer: is it installed and up to date?)" : "";
    return { ok: false, error: `HTTP ${r.status}${hint} ${redact(body).slice(0, 300)}` };
  } catch (e) {
    return { ok: false, error: `the phone's mesh endpoint did not answer: ${redact(String((e as Error)?.message ?? e))}` };
  }
}

/** Phone app logs (#1580): `/ipc/<app>/logs` first; only on HTTP 404 (the phone build has no /ipc gateway yet) fall back to the legacy `/logs/<app>`. Any other failure is returned as is, so a 502/401 never triggers a second call. */
export async function phoneLogsGet(p: LogsParams, env: PhoneEnv, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 15_000): Promise<Result<string>> {
  const primary = logsPath(p);
  if (!primary.ok) return primary;
  const first = await phoneGet(primary.value, env, fetchImpl, timeoutMs);
  if (first.ok || !/^HTTP 404\b/.test(first.error)) return first;
  const legacy = legacyLogsPath(p);
  if (!legacy.ok) return first;
  return phoneGet(legacy.value, env, fetchImpl, timeoutMs);
}
