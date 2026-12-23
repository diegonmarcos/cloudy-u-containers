// Stateless Streamable HTTP: a fresh server + transport per request (the router
// holds no session state, so the singleton-session workaround of the sibling
// MCPs is not needed).
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Router } from "./router.ts";
import { SELF, loadCatalog, loadCatalogue } from "./catalog.ts";
import { Facade, type CallContext } from "./facade.ts";
import { meshDirect } from "./gate.ts";
import { probeAll, verdict } from "./probe.ts";
import { clientBackend } from "./client-backend.ts";
import { registerLegacySurface, registerRouterTools } from "./tools/router-tools.ts";

const log = (m: string) => process.stderr.write(`[cloudy-all-mcp] ${m}\n`);
export const router = new Router(loadCatalog(), clientBackend, { selfName: SELF });
export const facade = new Facade(loadCatalogue(), router);

// #2110: low-level Server so tools/list is exactly the fixed search surface (surface.ts).
// ROUTER_SURFACE=legacy serves the old list_servers/list_tools/call surface unchanged (Go shadow parity test only).
export function createMcpServer(ctx?: CallContext): Server | McpServer {
  if (process.env.ROUTER_SURFACE === "legacy") {
    const legacy = new McpServer({ name: SELF, version: "1.0.0" });
    registerLegacySurface(legacy, router);
    return legacy;
  }
  const server = new Server({ name: SELF, version: "2.0.0" }, { capabilities: { tools: {} } });
  registerRouterTools(server, router, facade, ctx);
  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (url.pathname === "/health") { res.writeHead(200); res.end("ok"); return; }
  // #2110 deployed probe: initialize + tools/list on every declared backend url, router surface, snapshot drift.
  if (url.pathname === "/probe" && req.method === "GET") {
    // Public c3-pvt paths are probed with the CALLER's bearer (the path a real client takes; the request already
    // passed the same gate), the router's own ROUTER_BEARER is reported separately (router_bearer_ok).
    const caller = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    const report = await probeAll(facade.cat, facade.cat.snapshot_tools, fetch, caller || process.env.ROUTER_BEARER || process.env.FLEET_BEARER);
    const problems = verdict(report);
    res.writeHead(problems.length ? 503 : 200, { "Content-Type": "application/json" });
    const warnings = report.router_bearer_ok === false ? ["the router's own ROUTER_BEARER is refused by the c3-pvt gate: its public fallback is down (mesh routes unaffected); rotate it in the vault"] : [];
    res.end(JSON.stringify({ ok: !problems.length, problems, warnings, report }));
    return;
  }
  if (url.pathname !== "/mcp") { res.writeHead(404); res.end(JSON.stringify({ error: "Not Found" })); return; }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = createMcpServer({ meshDirect: meshDirect({ remoteAddress: req.socket.remoteAddress, headers: req.headers }) });
  res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export function startMcpHttpServer(port: number): Promise<void> {
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      handle(req, res).catch((err) => {
        log(`Error: ${err}`);
        if (!res.headersSent) { res.writeHead(500); res.end(JSON.stringify({ error: "Internal Server Error" })); }
      });
    });
    s.listen(port, process.env.MCP_HTTP_HOST || "0.0.0.0", () => { log(`listening on :${port}`); resolve(); });
  });
}
