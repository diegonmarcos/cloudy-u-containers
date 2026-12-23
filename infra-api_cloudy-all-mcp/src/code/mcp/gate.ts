// gate.ts — which request is a direct mesh hit (same rule as cloudy-apps-drive-mcp's vault gate).
// The router is also routed publicly behind the bearer, so a mesh-only tool answers only when
//   - the TCP peer is inside the mesh CIDR (default 10.0.0.0/24) or loopback, AND
//   - the request carries no proxy marker (Caddy adds X-Forwarded-*; the public door always carries Authorization).
// No request body can turn it on; a call with no request context (stdio) is not a mesh hit.
// No SDK import and no parameter properties: unit-testable under Node's type stripping.

export interface GateReq {
  remoteAddress?: string;
  headers: Record<string, string | string[] | undefined>;
}

const PROXY_MARKERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded", "via", "cf-connecting-ip", "authorization"];

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split("/");
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  const a = ipv4ToInt(ip), b = ipv4ToInt(base);
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

export function meshDirect(req: GateReq, env: Record<string, string | undefined> = process.env): boolean {
  for (const h of PROXY_MARKERS) if (req.headers[h] !== undefined) return false;
  const addr = (req.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (addr === "127.0.0.1" || addr === "::1") return true;
  return (env.ROUTER_MESH_CIDR || "10.0.0.0/24").split(",").some((c) => inCidr(addr, c.trim()));
}
