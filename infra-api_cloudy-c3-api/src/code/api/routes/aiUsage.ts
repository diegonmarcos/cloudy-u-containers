import type { FastifyInstance } from "fastify";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { applySample, claudeView, getOpenRouter, loadStore, saveStore, validateClaudeBody } from "../../shared/libs/ai-usage.js";
import { applySession, loadSessions, saveSessions, sessionsView } from "../../shared/libs/ai-sessions.js";
import { applyTokens, loadTokStore, saveTokStore, tokensView, validateTokensBody } from "../../shared/libs/ai-tokens.js";

// Cloud SuperApp Notify > Resources AI card (ticket #1151).
//   POST /ai/usage/claude  pushed by Claude Code posters (auth: the global auth plugin; bearer via Caddy, or mesh)
//   POST /ai/usage/claude/tokens  per UTC day x model token totals from `my-ai usage` (ai-usage-post.sh tokens, #1543)
//   GET  /agents/sessions  the agent sessions the beacon reported, with their state (#2219)
//   GET  /ai/usage         Claude (latest + small history) merged with OpenRouter (server-side, cached ~5 min)
const DIR = join(process.env.C3_DATA_DIR ?? (existsSync("/app/data") ? "/app/data" : join(homedir(), ".local/share/c3")), "ai-usage");

export async function registerAiUsageRoutes(app: FastifyInstance) {
  app.post("/ai/usage/claude", { schema: { tags: ["AI"], summary: "Record a Claude Code usage sample (five_hour / seven_day rate limits, or rate_limited)" } }, async (req, reply) => {
    const v = validateClaudeBody(req.body, Math.floor(Date.now() / 1000));
    if (!v.ok) return reply.code(400).send({ error: "invalid body", details: v.errors });
    // only a sample that carries usage (a window or rate_limited) is the latest sample of the usage card: a heartbeat or an `ended` only touches its session
    if (v.sample.five_hour || v.sample.seven_day || v.sample.rate_limited) saveStore(DIR, applySample(loadStore(DIR), v.sample));
    // #2219 the session this post belongs to (Stores > Agents). Only a post that names its agent is one: the usage beacon's idle CLI (#2330) posts its statusline
    // samples under a fresh session id every few minutes, which is usage and not an agent.
    if (v.sample.agent) saveSessions(DIR, applySession(loadSessions(DIR), v.sample));
    return reply.code(202).send({ ok: true });
  });

  app.post("/ai/usage/claude/tokens", { schema: { tags: ["AI"], summary: "Record Claude token totals per UTC day and model (#1543)" } }, async (req, reply) => {
    const now = Math.floor(Date.now() / 1000);
    const v = validateTokensBody(req.body, now);
    if (!v.ok) return reply.code(400).send({ error: "invalid body", details: v.errors });
    saveTokStore(DIR, applyTokens(loadTokStore(DIR), v.sample, now));
    return reply.code(202).send({ ok: true, rows: v.sample.days.length });
  });

  // #2219 GET /agents/sessions?state=active|idle|history: the agent sessions the usage beacon reported (Cloud C3 Stores > Agents)
  app.get("/agents/sessions", { schema: { tags: ["AI"], summary: "Agent sessions with their nested subagents: ids, agent, repo, last activity, state (active within 5 min, idle, history) and counts (#2330)" } }, async (req, reply) => {
    const q = (req.query as { state?: string } | undefined)?.state;
    return reply.send(sessionsView(loadSessions(DIR), Math.floor(Date.now() / 1000), q));
  });

  app.get("/ai/usage", { schema: { tags: ["AI"], summary: "Claude + OpenRouter usage for the SuperApp AI card" } }, async (_req, reply) => {
    const now = Date.now();
    const openrouter = await getOpenRouter(process.env, fetch, now);
    return reply.send({ generated_at: Math.floor(now / 1000), claude: claudeView(loadStore(DIR), Math.floor(now / 1000)),
      claude_tokens: tokensView(loadTokStore(DIR), Math.floor(now / 1000)), openrouter });
  });
}
