// ── Owner alerts — POST /fleet/alert {code, device?} → 202 (forwarded) | 200 {error:"deduped"} | 400 | 429 | 502/503 ──
//   Public URL: https://c3-public-api.diegonmarcos.com/fleet/alert (mesh first, public bearer fallback). Bearer-gated at Caddy like /profile/*
//   (not in proxy.primary.public_paths[]); the in-app check refuses a request without the stamped identity (#360) or, over the mesh, without a bearer (feedWho).
// Logic lives in shared/fleet-alert.ts (zero imports, tester loads it directly); this file is only the HTTP shape.
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../shared/config.js";
import { AlertGate, missingParts } from "../../shared/fleet-alert.js";
import { identity } from "../../shared/profile-connect.js";
import { feedWho } from "../../shared/c3bot-feed.js";

export async function registerFleetAlert(app: FastifyInstance, cfg: AppConfig) {
  const fa = cfg.fleetAlert;
  const gate = new AlertGate(fa);
  app.post("/fleet/alert", async (req, reply) => {
    // mesh first (#2091 P9 transport): the edge stamps the identity on the public path; a call over the mesh carries the fleet bearer and its socket address is the mesh check (same rule as the C3 Bot feed)
    const user = identity(req.headers) ?? feedWho(req.headers, req.socket.remoteAddress ?? "");
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    const missing = missingParts(fa);
    if (missing.length) {
      req.log.warn({ missing }, "fleet_alert.not_configured");
      return reply.code(503).send({ error: "not_configured", missing });
    }
    reply.header("Cache-Control", "no-store");
    const v = gate.admit(req.body, Date.now());
    if (!v.ok) {
      if (v.retryAfter) reply.header("Retry-After", String(v.retryAfter));
      return reply.code(v.status).send(v.deduped ? { ok: true, deduped: true } : { error: v.error, ...(v.retryAfter ? { retry_after: v.retryAfter } : {}) });
    }
    try {
      const r = await fetch(fa.relayUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fa.relayToken}` },
        body: JSON.stringify({ text: v.text }),
        // #2103 never follow a redirect with the relay bearer: a redirecting relay address fails loudly (502 relay_unreachable)
        redirect: "error",
        signal: AbortSignal.timeout(cfg.limits.request_timeout_ms),
      });
      if (!r.ok) { req.log.error({ status: r.status }, "fleet_alert.relay_refused"); return reply.code(502).send({ error: "relay_refused" }); }
    } catch (err) {
      req.log.error({ err: (err as Error).message }, "fleet_alert.relay_unreachable");
      return reply.code(502).send({ error: "relay_unreachable" });
    }
    req.log.info({ user }, "fleet_alert.sent");
    return reply.code(202).send({ ok: true });
  });
}
