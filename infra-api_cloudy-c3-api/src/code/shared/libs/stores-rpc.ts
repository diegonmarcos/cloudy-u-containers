// Minimal MCP server side (JSON-RPC 2.0 over plain HTTP responses, stateless): initialize, ping, tools/list, tools/call.
import type { Caller } from "./stores.ts";
import { callTool, type Deps } from "./stores-mcp.ts";

export const PROTOCOL = "2025-03-26";

type Rpc = { jsonrpc?: string; id?: number | string | null; method?: string; params?: any };
const err = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export async function handleRpc(body: unknown, caller: Caller, d: Deps, tools: unknown[]): Promise<unknown | null> {
  if (Array.isArray(body)) { const outs = (await Promise.all(body.map((b) => handleRpc(b, caller, d, tools)))).filter((x) => x !== null); return outs.length ? outs : null; }
  const m = body as Rpc;
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return err(m?.id, -32600, "invalid JSON-RPC request");
  if (m.id === undefined || m.method.startsWith("notifications/")) return null;
  switch (m.method) {
    case "initialize": return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "cloudy-c3-stores-mcp", version: "1.0.0" }, instructions: "c3-store: per-host Fetch/Download state of the fleet's pull agents. Start with store.hosts.list. Writes need dry_run or an idempotency_key; install and rollback go through the CI-gated deploy path." } };
    case "ping": return { jsonrpc: "2.0", id: m.id, result: {} };
    case "tools/list": return { jsonrpc: "2.0", id: m.id, result: { tools } };
    case "tools/call": {
      if (typeof m.params?.name !== "string") return err(m.id, -32602, "params.name required");
      const out = await callTool(m.params.name, m.params.arguments, caller, d);
      return { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(out) }], isError: !out.ok } };
    }
    default: return err(m.id, -32601, `method not found: ${m.method}`);
  }
}
