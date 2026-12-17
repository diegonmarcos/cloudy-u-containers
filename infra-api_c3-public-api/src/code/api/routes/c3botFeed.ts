// ── C3 Bot feed for Cloud SI (#2092) — GET /c3bot/feed, GET /c3bot/feed/file/:id, POST /c3bot/feed/answer, POST /c3bot/feed/send, POST /c3bot/feed/edit, POST /c3bot/feed/delete (#2103 P6), POST /c3bot/feed/send/file (raw bytes, query: id filename mime topic chat_id thread_id reply_to caption) ──
//   Public URL: https://c3-pvt.diegonmarcos.com/c3-public-api/c3bot/feed (#2103, the c3-pvt tier) and https://api.diegonmarcos.com/pub/c3bot/feed (Caddy bearer gate; /c3bot/* is absent from public_paths[]).
//   Mesh URL:   http://c3-public-api.mesh.diegonmarcos.com:8087/c3bot/feed (mesh first, the bearer still required).
// Logic lives in shared/c3bot-feed.ts (zero imports, tested directly); this file is the HTTP shape. The relay is reached with
// C3BOT_FEED_TOKEN only; no token or upstream URL is ever logged or returned.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { feedAnswer, feedCfg, feedDelete, feedEdit, feedFile, feedMarkRead, feedRead, feedReadMarks, feedReact, feedSearch, feedSend, feedSendFile, feedWho, MAX_FILE_BYTES, RELAY_DEFAULT, relayBaseProblem, upstreamInit, type Upstream } from "../../shared/c3bot-feed.js";

export async function registerC3botFeed(app: FastifyInstance) {
  const gate = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (!feedWho(req.headers, req.socket.remoteAddress ?? "")) {
      reply.code(401).send({ error: "unauthorized", detail: "fleet bearer required (edge: X-Auth-User; mesh: a direct mesh request, no bearer)" });
      return false;
    }
    return true;
  };

  const forward = async (req: FastifyRequest, reply: FastifyReply, u: Upstream | null) => {
    if (!u) return reply.code(400).send({ error: "bad_request" });
    const cfg = feedCfg(process.env);
    if (!cfg) {
      // #2103 name what is missing: the token, or a relay address that cannot carry it (never the value of either)
      const base = (process.env.C3BOT_RELAY_URL ?? RELAY_DEFAULT).trim().replace(/\/+$/, "");
      const missing = [...((process.env.C3BOT_FEED_TOKEN ?? "").trim() ? [] : ["C3BOT_FEED_TOKEN"]), ...(relayBaseProblem(base) ? ["C3BOT_RELAY_URL"] : [])];
      req.log.warn({ missing }, "c3bot_feed.not_configured"); return reply.code(503).send({ error: "not_configured", missing });
    }
    try {
      const { url, init } = upstreamInit(cfg, u);
      const r = await fetch(url, init);
      reply.header("Cache-Control", "no-store").code(r.status);
      if (u.raw) {
        const ct = r.headers.get("content-type"); const cd = r.headers.get("content-disposition");
        if (ct) reply.header("Content-Type", ct);
        if (cd) reply.header("Content-Disposition", cd);
        reply.header("X-Content-Type-Options", "nosniff");
        return reply.send(Buffer.from(await r.arrayBuffer()));
      }
      return reply.type("application/json").send(await r.text());
    } catch (e) {
      req.log.warn({ reason: e instanceof Error ? e.name : "error" }, "c3bot_feed.upstream_failed");
      return reply.code(502).send({ error: "relay_unreachable" });
    }
  };

  app.get("/c3bot/feed", async (req, reply) => gate(req, reply) ? forward(req, reply, feedRead(req.query as Record<string, unknown>)) : reply);
  // #2103 P8 search, P4 read marks (one per chat); P3 older history is GET /c3bot/feed?before=
  app.get("/c3bot/feed/search", async (req, reply) => gate(req, reply) ? forward(req, reply, feedSearch(req.query as Record<string, unknown>)) : reply);
  app.get("/c3bot/feed/read", async (req, reply) => gate(req, reply) ? forward(req, reply, feedReadMarks()) : reply);
  app.post("/c3bot/feed/read", async (req, reply) => gate(req, reply) ? forward(req, reply, feedMarkRead(req.body)) : reply);
  app.get("/c3bot/feed/file/:id", async (req, reply) => gate(req, reply) ? forward(req, reply, feedFile((req.params as { id?: string }).id)) : reply);
  app.post("/c3bot/feed/answer", async (req, reply) => gate(req, reply) ? forward(req, reply, feedAnswer(req.body)) : reply);
  app.post("/c3bot/feed/react", async (req, reply) => gate(req, reply) ? forward(req, reply, feedReact(req.body)) : reply);
  // #2103 P6 edit (earlier texts kept) and delete (a tombstone), the owner's own items only (the relay checks the author)
  app.post("/c3bot/feed/edit", async (req, reply) => gate(req, reply) ? forward(req, reply, feedEdit(req.body)) : reply);
  app.post("/c3bot/feed/delete", async (req, reply) => gate(req, reply) ? forward(req, reply, feedDelete(req.body)) : reply);
  app.post("/c3bot/feed/send/file", { bodyLimit: MAX_FILE_BYTES + 1024 }, async (req, reply) => gate(req, reply) ? forward(req, reply, feedSendFile(req.query as Record<string, unknown>, req.body)) : reply);
  app.post("/c3bot/feed/send", async (req, reply) => gate(req, reply) ? forward(req, reply, feedSend(req.body)) : reply);
}
