// auth.mjs: the authorization DECISION of am-api (#2098), as a pure function of the request headers, the
// configured service bearers and an injected JWT verifier, so test/test-am-api.mjs can assert every refusal
// without a network. Three kinds of caller (memory.schema.json api.bearers):
//   propose   AM_PROPOSE_TOKEN    container agents; every write is forced to `proposed` (writer "container")
//   lifecycle AM_LIFECYCLE_TOKEN  the dagu lifecycle job; read + POST /sweep only (writer "lifecycle")
//   fleet     Authelia RS256 JWT  cloud sessions and the owner's tools (writer "cloud-session"); a client that
//                                 declares itself read-only (X-AM-Client in api.read_only_clients, the phone) gets
//                                 writer "phone", which the schema marks read_only
// A refusal is always a non-2xx status with {error, code}, never a 200 with an error body.
import crypto from 'node:crypto';

const eq = (a, b) => {
  if (!a || !b) return false;
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function refuse(status, code, error) { return { ok: false, status, body: { error, code } }; }

/**
 * @param {object} h  request headers (lower-case keys)
 * @param {{proposeToken?:string, lifecycleToken?:string, readOnlyClients:string[]}} cfg
 * @param {(token:string)=>Promise<object>} verify  resolves to JWT claims or throws (code 'jwks_unavailable' = 503)
 */
export async function decide(h, cfg, verify) {
  const a = h.authorization;
  if (typeof a !== 'string' || a === '') return refuse(401, 'missing_authorization', 'Authorization: Bearer required');
  if (!a.startsWith('Bearer ')) return refuse(401, 'bad_scheme', 'Authorization must use the Bearer scheme');
  const t = a.slice(7).trim();
  if (!t) return refuse(401, 'empty_token', 'Bearer token is empty');
  if (eq(t, cfg.proposeToken)) return { ok: true, who: { kind: 'propose', writer: 'container' } };
  if (eq(t, cfg.lifecycleToken)) return { ok: true, who: { kind: 'lifecycle', writer: 'lifecycle' } };
  if (!/^[\x21-\x7e]+$/.test(t) || t.split('.').length !== 3) return refuse(401, 'invalid_token', 'Bearer token is not a known service token or a JWT');
  let claims;
  try { claims = await verify(t); } catch (e) {
    if (e && e.code === 'jwks_unavailable') return refuse(503, 'jwks_unavailable', 'Cannot reach the auth key server');
    return refuse(401, 'invalid_token', 'Bearer token failed verification');
  }
  const client = String(h['x-am-client'] || '').toLowerCase();
  const ro = (cfg.readOnlyClients || []).includes(client);
  return { ok: true, who: { kind: 'fleet', writer: ro ? 'phone' : 'cloud-session', sub: claims.sub || claims.client_id || null, client: client || null } };
}

/** May this caller use this endpoint? auth is the schema endpoint's auth: none | read | write | lifecycle. */
export function allowed(who, auth, schema) {
  if (auth === 'none') return true;
  if (!who) return false;
  if (auth === 'read') return true;
  const w = schema.writers[who.writer] || {};
  if (auth === 'lifecycle') return who.writer === 'lifecycle' || (who.writer === 'cloud-session');
  if (auth === 'write') return !w.read_only && who.writer !== 'lifecycle';
  return false;
}
