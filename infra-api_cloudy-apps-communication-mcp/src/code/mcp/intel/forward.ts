// #2214 the Mail Intelligence forward: GET/POST /v1/intel/<path> -> cloud-mail-intel-api /v1/<path>, for Cloud Mail's
// Intelligence pages. The intel service is mesh-only and has no fleet_endpoints entry; this MCP's entry already exists
// (mesh first, then the public hub path with the fleet bearer), so the APK reaches the service through it. A direct
// entry was rejected for its fan-out: fleet-endpoints.json is read by every app build (decision recorded on #2214).
//
// * ONLY the declared allowlist is forwarded (build.json mail_intel.forward: exact method + path, `:param` = one plain
//   segment). No wildcard, and never /v1/reindex or /v1/switches: [validateRules] refuses such a list at start.
// * A request through the public hub path (it carries X-Forwarded-For / X-Forwarded-Host) must hold the fleet bearer
//   (X-Fleet-Authorization, else Authorization), checked by the fleet verifier; a direct mesh request stays token-free.
// * The caller's identity goes to the service (X-C3-Caller) and to the log: `bearer:<sha256 prefix>` or `mesh:<ip>`.
//   The bearer itself is passed on only for the allowlisted POSTs, which the service checks again.
// Dependency-free (Node only), so its test runs without node_modules.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";

export interface ForwardRule { method: "GET" | "POST"; path: string }

export const FORBIDDEN = ["/v1/reindex", "/v1/switches"];
export const PREFIX = "/v1/intel/";
const BODY_LIMIT = 64 * 1024;

/** Refuses a list that is not exact: a wildcard, a forbidden path, a method other than GET/POST, a non-/v1 path. */
export function validateRules(rules: ForwardRule[]): ForwardRule[] {
  for (const r of rules) {
    if (r.method !== "GET" && r.method !== "POST") throw new Error(`intel forward: method ${r.method} is not allowed`);
    if (!/^\/v1(\/(:[a-z_]+|[a-z0-9_-]+))+$/.test(r.path)) throw new Error(`intel forward: ${r.path} is not an exact path`);
    if (FORBIDDEN.some((f) => r.path === f || r.path.startsWith(`${f}/`))) throw new Error(`intel forward: ${r.path} is never forwarded`);
  }
  return rules;
}

export function loadRules(raw = process.env.MAIL_INTEL_FORWARD ?? "[]"): ForwardRule[] {
  return validateRules(JSON.parse(raw) as ForwardRule[]);
}

/** Does `method path` match a rule exactly (`:param` = one non-empty segment that is not `.` or `..`)? */
export function allowed(rules: ForwardRule[], method: string, path: string): boolean {
  const segs = path.split("/");
  return rules.some((r) => {
    if (r.method !== method) return false;
    const rs = r.path.split("/");
    if (rs.length !== segs.length) return false;
    return rs.every((s, i) => (s.startsWith(":") ? segs[i] !== "" && segs[i] !== "." && segs[i] !== ".." : s === segs[i]));
  });
}

export function isPublic(req: IncomingMessage): boolean {
  return Boolean(req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]);
}

function bearerOf(req: IncomingMessage): string | null {
  const h = String(req.headers["x-fleet-authorization"] ?? req.headers["authorization"] ?? "");
  return /^bearer\s+\S+/i.test(h) ? h : null;
}

export function callerOf(req: IncomingMessage, bearer: string | null): string {
  if (bearer) return `bearer:${createHash("sha256").update(bearer.replace(/^bearer\s+/i, "")).digest("hex").slice(0, 12)}`;
  return `mesh:${String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, "")}`;
}

export interface ForwardDeps { rules: ForwardRule[]; base: string; verifyUrl: string; log?: (line: string) => void }

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > BODY_LIMIT) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/** Handles /v1/intel/*; false for any other path (the caller goes on to its other routes). */
export async function handleIntelForward(req: IncomingMessage, res: ServerResponse, deps: ForwardDeps): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://local");
  if (!url.pathname.startsWith(PREFIX)) return false;
  const method = req.method ?? "GET";
  const sub = `/v1/${url.pathname.slice(PREFIX.length).replace(/\/+$/, "")}`;
  const log = deps.log ?? ((l: string) => process.stderr.write(`[intel-forward] ${l}\n`));
  if (!allowed(deps.rules, method, sub)) {
    log(`${method} ${sub} refused: not on the allowlist`);
    reply(res, 404, { error: { type: "not_forwarded", message: `${method} ${sub} is not forwarded` } });
    return true;
  }
  const bearer = bearerOf(req);
  if (isPublic(req)) {
    let ok = false;
    if (bearer) {
      try {
        const v = await fetch(deps.verifyUrl, { headers: { authorization: bearer }, signal: AbortSignal.timeout(5000) });
        ok = v.ok;
      } catch { ok = false; }
    }
    if (!ok) {
      log(`${method} ${sub} refused: public path without a valid fleet bearer`);
      reply(res, 401, { error: { type: "unauthorized", message: "the public path needs the fleet bearer" } });
      return true;
    }
  }
  const caller = callerOf(req, bearer);
  const headers: Record<string, string> = { accept: "application/json", "x-c3-caller": caller };
  let body: string | undefined;
  if (method === "POST") {
    body = await readBody(req);
    headers["content-type"] = "application/json";
    if (bearer) headers.authorization = bearer.replace(/^bearer/i, "Bearer");
  }
  let status = 502;
  let text = JSON.stringify({ error: { type: "unreachable", message: "cloud-mail-intel-api is unreachable" } });
  try {
    const r = await fetch(`${deps.base.replace(/\/+$/, "")}${sub}${url.search}`, { method, headers, body, signal: AbortSignal.timeout(20000) });
    status = r.status;
    text = await r.text();
  } catch { /* the 502 above */ }
  log(`${method} ${sub} caller=${caller} -> ${status}`);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
  return true;
}
