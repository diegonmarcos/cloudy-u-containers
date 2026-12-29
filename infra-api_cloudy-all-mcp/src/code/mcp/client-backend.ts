// client-backend.ts — the SDK-backed Backend: one short-lived MCP client per
// operation, trying each of the entry's urls in order (mesh first, public with
// the bearer second). Stateless on purpose: no pooled sessions to go stale.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Backend, ServerEntry, ToolInfo } from "./router.ts";
import { errorTag } from "./errclass.ts";
import { tryLegs } from "./legs.ts";

const TIMEOUT_MS = parseInt(process.env.ROUTER_TIMEOUT_MS || "30000", 10);
// #2110: a tool call may legitimately take longer than a connect or a tools/list (cloud-infra-mcp answers
// "phone unreachable" after ~53 s of gateway + ssh tries). 55 s returns the backend's own answer while
// staying inside an MCP client's 60 s.
const CALL_TIMEOUT_MS = parseInt(process.env.ROUTER_CALL_TIMEOUT_MS || "55000", 10);

function bearer(): string | undefined {
  return process.env.ROUTER_BEARER || process.env.FLEET_BEARER || undefined;
}

async function withClient<T>(entry: ServerEntry, fn: (c: Client) => Promise<T>, retrySent = true): Promise<T> {
  const urls = entry.urls.filter((u) => !u.startsWith("https://") || bearer());
  if (!urls.length && entry.urls.length) throw new Error(entry.urls.map((u) => `${u}: no ROUTER_BEARER for the public route`).join(" | "));
  return tryLegs<Client, T>(urls, {
    async connect(url) {
      const isPublic = url.startsWith("https://");
      const client = new Client({ name: "cloudy-all-mcp", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: isPublic ? { headers: { Authorization: `Bearer ${bearer()}` } } : undefined,
      });
      try {
        await client.connect(transport, { timeout: TIMEOUT_MS });
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      }
      return client;
    },
    close: (c) => c.close(),
  }, fn, retrySent, errorTag);
}

export const clientBackend: Backend = {
  async listTools(entry) {
    return withClient(entry, async (c) => {
      const out: ToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const r = await c.listTools(cursor ? { cursor } : undefined, { timeout: TIMEOUT_MS });
        for (const t of r.tools) out.push({ name: t.name, description: t.description, inputSchema: t.inputSchema });
        cursor = r.nextCursor;
      } while (cursor);
      return out;
    });
  },
  async callTool(entry, tool, args, opts) {
    const _meta = opts?.key ? { "c3/idempotencyKey": opts.key } : undefined;
    return withClient(entry, (c) => c.callTool({ name: tool, arguments: args, _meta }, undefined, { timeout: CALL_TIMEOUT_MS }), opts?.read === true);
  },
};
