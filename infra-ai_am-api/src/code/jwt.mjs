// jwt.mjs: Authelia bearer verification (RS256 over Authelia's JWKS), the same checks as
// infra-sec_introspect-proxy and infra-api_cloudy-drive-git-proxy-api: a token minted for any existing Authelia
// client works with no new OIDC client. The service verifies even behind the edge gate, because a direct mesh
// dial skips the edge. Last-known-good JWKS is served while Authelia is unreachable.
export function makeVerifier({ jwksUrl, issuer, cacheTtlS = 300, fetchTimeoutMs = 4000 }) {
  let cache = { keys: null, at: 0 };
  async function jwks() {
    if (cache.keys && (Date.now() - cache.at) / 1000 < cacheTtlS) return cache.keys;
    try {
      const r = await fetch(jwksUrl, { signal: AbortSignal.timeout(fetchTimeoutMs) });
      if (!r.ok) throw new Error(`jwks http ${r.status}`);
      const b = await r.json();
      cache = { keys: b.keys || [], at: Date.now() };
      return cache.keys;
    } catch {
      if (cache.keys) return cache.keys;
      const e = new Error('jwks unavailable'); e.code = 'jwks_unavailable'; throw e;
    }
  }
  const b64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const j = (s) => JSON.parse(b64(s).toString('utf8'));
  return async function verify(token) {
    const [h, p, s] = token.split('.');
    const head = j(h);
    if (head.alg !== 'RS256') throw new Error(`unsupported alg ${head.alg}`);
    const keys = await jwks();
    const jwk = keys.find((k) => k.kid === head.kid) || (keys.length === 1 ? keys[0] : null);
    if (!jwk) throw new Error('no JWKS key for kid');
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64(s), Buffer.from(`${h}.${p}`)))) throw new Error('signature does not verify');
    const c = j(p);
    if (c.iss !== issuer) throw new Error('bad issuer');
    const now = Math.floor(Date.now() / 1000);
    if (typeof c.exp === 'number' && c.exp <= now) throw new Error('expired');
    if (typeof c.nbf === 'number' && c.nbf > now + 60) throw new Error('not yet valid');
    return c;
  };
}
