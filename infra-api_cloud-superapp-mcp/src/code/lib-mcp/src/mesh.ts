/**
 * #2051 THE PRIMARY TRANSPORT: the phone's mesh gateway over HTTP, no sshd.
 *
 * The phone's Cloud C3 Webserver binds its mesh addresses (cloud-u-android ac_cloud-c3-webserver
 * server/src/meshlogs.rs, data/fleet/device-access.json gateways.mesh: port 8004, mesh peers only,
 * `Authorization: Bearer <fleet token>` on every path) and fronts each fleet app's on-device IPC at
 * /ipc/<app>/<route> (server/src/ipc.rs, data/api-ipc-map.json). This module maps the loopback
 * debug-gateway requests device.ts builds (http://127.0.0.1:38080/...) onto those mesh routes:
 *
 *   /api/fleet/apps                    -> GET  /logs                              (the fleet apps behind the door)
 *   /app/<pkg>/api/system/info         -> GET  /ipc/<pkg>/logs?method=meta
 *   /app/<pkg>/api/diagnostics/logcat  -> GET  /ipc/<pkg>/logs?method=logs[&n=]   (the app's OWN logcat)
 *   /app/<pkg>/api/diagnostics/crashes -> GET  /ipc/<pkg>/logs?method=crashes
 *   /api/adb/exec?cmd=                 -> POST /ipc/adb-owner/exec {cmd,timeoutMs} (shell broker, uid 2000)
 *
 * Anything else (docs, wake, app-specific routes, adb pairing) has no mesh route yet and stays on the
 * ssh doors, which are kept as the fallback (rule 16). Pure: no network, no env; device.ts injects both.
 */

export const MESH_PORT = 8004;
const MESH_V4 = /^(10\.0\.0|10\.1\.0)\.\d{1,3}$/;
const MESH_SUFFIX = ".mesh.diegonmarcos.com";

/** A mesh origin (no trailing slash), or null when `raw` is not one (public, loopback, credentials, a path). */
export function meshOrigin(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  const h = u.hostname.toLowerCase();
  const ok = (h.endsWith(MESH_SUFFIX) && h.length > MESH_SUFFIX.length) || (MESH_V4.test(h) && h.split(".").every((o) => Number(o) <= 255));
  return ok ? `${u.protocol}//${u.host}` : null;
}

/** SUPERAPP_MESH_URLS = "alias=http://10.0.0.10:8004,alias2=..." -> alias -> origin. A non-mesh value is dropped. */
export function parseMeshUrls(raw: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (raw ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const o = meshOrigin(part.slice(i + 1));
    if (o) m.set(part.slice(0, i).trim(), o);
  }
  return m;
}

export type MeshReq = { method: "GET" | "POST"; path: string; body?: string };

const PKG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** The mesh route for one loopback gateway URL, or null when the mesh gateway does not serve it. */
export function meshRoute(loopbackUrl: string, timeoutSec = 30): MeshReq | null {
  let u: URL;
  try { u = new URL(loopbackUrl); } catch { return null; }
  if (u.hostname !== "127.0.0.1") return null;
  const p = u.pathname.replace(/\/+$/, "");
  if (p === "/api/fleet/apps") return { method: "GET", path: "/logs" };
  if (p === "/api/adb/exec") {
    const cmd = u.searchParams.get("cmd") ?? "";
    if (!cmd.trim() || cmd.length > 2048) return null;
    return { method: "POST", path: "/ipc/adb-owner/exec", body: JSON.stringify({ cmd, timeoutMs: Math.max(1, timeoutSec) * 1000 }) };
  }
  const m = p.match(/^\/app\/([^/]+)\/api\/(.+)$/);
  if (!m || !PKG.test(m[1]) || m[1].includes("..")) return null;
  const q = new URLSearchParams();
  switch (m[2]) {
    case "system/info": q.set("method", "meta"); break;
    case "diagnostics/logcat": {
      q.set("method", "logs");
      const n = Number(u.searchParams.get("n"));
      if (Number.isFinite(n) && n > 0) q.set("n", String(Math.min(2000, Math.floor(n))));
      break;
    }
    case "diagnostics/crashes": q.set("method", "crashes"); break;
    default: return null;
  }
  return { method: "GET", path: `/ipc/${m[1]}/logs?${q}` };
}

/** The mesh /logs index ([{app, package, ...}]) as the gateway roster device.ts parses ({apps:[{id,pkg}]}). */
export function rosterFromLogsIndex(body: string): string {
  try {
    const rows = JSON.parse(body);
    if (!Array.isArray(rows)) return body;
    return JSON.stringify({ via: "mesh", apps: rows.filter((r) => r && typeof r.package === "string").map((r) => ({ id: r.app, pkg: r.package })) });
  } catch {
    return body;
  }
}

/**
 * #2051 what a refusal from the phone's mesh listener means, read from its status AND body (server/src/meshlogs.rs):
 * 401 = wrong or missing bearer; 503 "no fleet token is set" = the phone holds none; 503 "no log bridge in this process" = the
 * listener runs in a process without its Android bridge (started by the keep-alive service on a build before #2051), so it
 * cannot read a token or an app; any other 503 is named as such, never guessed.
 */
export function meshHint(status: number, body: string): string {
  if (status === 401) return " (the phone refused the fleet bearer: its Cloud C3 Webserver > Configs > Fleet token differs from the vault's SUPERAPP_FLEET_TOKEN)";
  if (status !== 503) return "";
  if (/no log bridge/i.test(body)) return " (the phone's Cloud C3 Webserver mesh listener runs without its Android bridge: open the app once, or update it; the bearer was not checked)";
  if (/no fleet token/i.test(body)) return " (the phone holds no fleet token: Cloud C3 Webserver > Configs > Fleet token)";
  return " (the phone's mesh listener is unavailable)";
}

export type HttpLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** One request to one phone's mesh gateway with the fleet bearer. Throws with an error that never carries the token. */
export async function meshFetch(origin: string, req: MeshReq, token: string, http: HttpLike, timeoutSec: number): Promise<string> {
  if (!token) throw new Error("no fleet bearer (SUPERAPP_FLEET_TOKEN): the mesh gateway refuses every path without it");
  const clean = (s: string) => s.split(token).join("***");
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
  if (req.body !== undefined) headers["content-type"] = "application/json";
  let r: { status: number; text(): Promise<string> };
  try {
    r = await http(origin + req.path, { method: req.method, headers, body: req.body, signal: AbortSignal.timeout((timeoutSec + 5) * 1000) });
  } catch (e) {
    throw new Error(`mesh ${origin}: ${clean(String((e as Error)?.message ?? e))}`);
  }
  const text = await r.text();
  if (r.status >= 200 && r.status < 300) return req.path === "/logs" ? rosterFromLogsIndex(text) : text;
  const hint = meshHint(r.status, text);
  throw new Error(`mesh ${origin}${req.path.split("?")[0]}: HTTP ${r.status}${hint} ${clean(text).slice(0, 200)}`);
}
