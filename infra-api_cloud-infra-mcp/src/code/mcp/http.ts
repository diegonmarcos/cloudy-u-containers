/**
 * MCP Streamable HTTP Server: stateless (#2427).
 *
 * Every POST gets its own McpServer + transport. One shared session gave every client the same JSON-RPC id space
 * (the router starts each of its short-lived clients at the same ids), so two calls in flight could receive each
 * other's answer. No session id is issued or required, so a client's cached id survives container restarts.
 */
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { bindHost } from "../shared/libs/binds.js";

import { createMcpServer } from "./factory.js";

const log = (msg: string) => process.stderr.write(`[mcp-http] ${msg}\n`);
// #1495 two endpoints: /mcp (cloudy-c3-mcp) and /mcp-android (the cloudy-android-mcp / cloud-superapp-mcp
// alias, which adds the old `superapp` dispatchers). Caddy rewrites the alias paths to /mcp-android.
type Variant = "main" | "android";
const PATHS: Record<string, Variant> = { "/mcp": "main", "/mcp-android": "android" };

export async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, create: typeof createMcpServer = createMcpServer): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const variant = PATHS[url.pathname];
  if (!variant) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
    return;
  }
  if (req.method === "DELETE") { res.writeHead(200); res.end(); return; }
  // No server-initiated stream exists without a session; 405 is the spec's answer (the healthcheck accepts it).
  if (req.method !== "POST") { res.writeHead(405, { Allow: "POST, DELETE" }); res.end(); return; }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = create(process.env, variant);
  res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

// ── Start server ─────────────────────────────────────────────────────
export function startMcpHttpServer(port: number = 3100): Promise<void> {
  return new Promise((resolve) => {
    const httpServer = createServer(async (req, res) => {
      try {
        await handleMcpRequest(req, res);
      } catch (err) {
        log(`Error: ${err}`);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal Server Error" }));
        }
      }
    });

    const host = bindHost();
    httpServer.listen(port, host, () => {
      log(`MCP Streamable HTTP server listening on ${host}:${port}`);
      resolve();
    });
  });
}

// ── Self-start when run directly ─────────────────────────────────────
const port = parseInt(process.env.MCP_HTTP_PORT ?? "3100", 10);
startMcpHttpServer(port).catch((err) => {
  log(`Fatal: ${err}`);
  process.exit(1);
});
