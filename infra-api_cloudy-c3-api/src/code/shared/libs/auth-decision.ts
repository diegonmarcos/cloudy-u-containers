// Pure auth decision shared by plugins/auth.ts and the tests (no fastify import, so `node` can run it).
// Public: health/docs/public logs. Trusted: the WireGuard mesh and Docker bridge. Otherwise Caddy must have
// authenticated the caller (introspect-proxy sets X-Auth-User for a bearer, Authelia sets Remote-User for a cookie).

const PUBLIC_PATHS = new Set(["/health", "/docs", "/docs/", "/docs/json", "/docs/yaml"]);

export function isPublicPath(url: string): boolean {
  if (url.startsWith("/docs")) return true;
  if (url.startsWith("/public/")) return true;
  return PUBLIC_PATHS.has(url);
}

// The two WireGuard meshes of the fleet (addressing rule 13: the mesh is the trust boundary, no bearer needed on it):
// wg0 10.0.0.0/24 + fd0c:1d00::/64 and wg-public 10.1.0.0/24 + fd0c:1d01::/64 (#2130: only 10.0.0.x was trusted, so a phone on the
// wg-public profile was refused on the mesh and needed the public bearer). 172.x = Docker bridge (host/other VMs via WG), plus loopback.
const MESH_V4 = ["10.0.0.", "10.1.0."];
const MESH_V6 = [[0xfd0c, 0x1d00], [0xfd0c, 0x1d01]];

// The first four hextets of an IPv6 address (the /64), or null when it is not IPv6. Handles "::" compression and a zone suffix.
function v6Prefix(ip: string): number[] | null {
  const a = ip.split("%")[0].toLowerCase();
  if (!a.includes(":")) return null;
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = a.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = a.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  if (groups.length !== 8) return null;
  const n = groups.slice(0, 4).map((g) => parseInt(g, 16));
  return n.some((x) => Number.isNaN(x)) ? null : n;
}

export function isMeshIp(ip: string): boolean {
  const a = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (MESH_V4.some((p) => a.startsWith(p)) || a.startsWith("172.") || a === "127.0.0.1" || a === "::1") return true;
  const v6 = v6Prefix(a);
  return v6 !== null && MESH_V6.some((m) => m[0] === v6[0] && m[1] === v6[1] && v6[2] === 0 && v6[3] === 0);
}

export function isCaddyAuthenticated(headers: Record<string, unknown>): boolean {
  return !!(headers["x-auth-user"] || headers["remote-user"]);
}

export function isAllowed(url: string, ip: string, headers: Record<string, unknown>): boolean {
  return isPublicPath(url) || isMeshIp(ip) || isCaddyAuthenticated(headers);
}
