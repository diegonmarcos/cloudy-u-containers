// #2119 the pure half of the probe system (no I/O, no import of the engine: test-probes.ts runs it with node alone):
// which targets may be dialled, and how a JSON field is read. The runner is probes.ts.
import net from "node:net";

export type ProbeKind = "url" | "ip" | "service" | "api";
export interface ProbeReq { kind: ProbeKind; target: string; port?: number; method?: string; expect_status?: number; expect_json?: { path: string; equals?: unknown }; timeout_ms?: number }

const ZONE = /(^|\.)diegonmarcos\.com$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"]);
export const isPrivateIp = (ip: string): boolean => net.isIPv4(ip) && (/^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip));

/** Why a target may not be dialled, or null when it may. Pure apart from the declared VM list. */
export function refuse(req: ProbeReq, vmIps: string[], hasChannel: (id: string) => boolean): string | null {
  if (!req || !["url", "ip", "service", "api"].includes(req.kind)) return "kind must be url, ip, service or api";
  const t = String(req.target ?? "").trim();
  if (!t || t.length > 300) return "target is required (at most 300 characters)";
  if (req.kind === "service") return hasChannel(t) ? null : `${t} is not a catalogue channel (see GET /tests/probe/targets)`;
  if (req.kind === "ip") {
    if (!net.isIPv4(t)) return "an IPv4 address is required";
    if (!isPrivateIp(t) && !vmIps.includes(t)) return "only mesh/private addresses and declared VMs are probed";
    const p = Number(req.port ?? 22);
    return Number.isInteger(p) && p > 0 && p < 65536 ? null : "port must be 1-65535";
  }
  let u: URL;
  try { u = new URL(t); } catch { return "not a URL"; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only http and https";
  if (u.username || u.password) return "no credentials in the URL";
  if (!ZONE.test(u.hostname) && !vmIps.includes(u.hostname)) return "only the fleet's own domain and declared VM addresses are probed";
  if (req.kind === "api" && req.method && !METHODS.has(req.method.toUpperCase())) return "method must be one of " + [...METHODS].join(", ");
  return null;
}

/** Walks `a.b.0.c` into a parsed JSON body. */
export function jsonAt(body: unknown, path: string): unknown {
  let cur: any = body;
  for (const k of path.split(".").filter(Boolean)) { if (cur == null || typeof cur !== "object") return undefined; cur = cur[k]; }
  return cur;
}

