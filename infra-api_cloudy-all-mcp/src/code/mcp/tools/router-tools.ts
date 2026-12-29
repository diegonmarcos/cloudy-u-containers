// router-tools.ts — wires the fixed surface (surface.ts) to the facade (#2110).
// Low-level Server, not McpServer: tools/list returns exactly SURFACE, while tools/call also accepts the
// hidden legacy list_tools / call of the pre-#2110 router so existing clients keep working.
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Router } from "../router.ts";
import type { CallContext, Facade } from "../facade.ts";
import { SURFACE } from "../surface.ts";

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
// A child's own CallToolResult (has content[]) is passed through untouched.
const passthrough = (v: any) => (v && Array.isArray(v.content) ? v : text(v));

export function registerRouterTools(server: Server, router: Router, facade: Facade, ctx?: CallContext): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: SURFACE as any }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const a = (req.params.arguments ?? {}) as Record<string, any>;
    switch (req.params.name) {
      case "search_tools": return passthrough(facade.search(a.query, a.limit));
      case "describe_tool": return passthrough(facade.describe(a.name));
      case "call_tool": {
        const key = (req.params._meta as Record<string, unknown> | undefined)?.["c3/idempotencyKey"];
        return passthrough(await facade.call(a.name, a.args, { meshDirect: ctx?.meshDirect === true, idempotencyKey: typeof key === "string" ? key : undefined }));
      }
      case "list_servers": return text(facade.listServers());
      // Hidden legacy surface (pre-#2110 clients, fetch-backends.mjs): not in tools/list.
      case "list_tools": return passthrough(await router.listTools(a.server));
      case "call": return passthrough(await router.call(a.server, a.tool, a.args));
      default:
        return { isError: true, content: [{ type: "text" as const, text: `unknown tool '${req.params.name}'. This router exposes search_tools, describe_tool, call_tool, list_servers.` }] };
    }
  });
}

/**
 * The pre-#2110 surface (list_servers, list_tools, call), byte-identical, served only with ROUTER_SURFACE=legacy.
 * Kept for the Go shadow's parity test (infra-api_cloudy-all-go-mcp), which ports this surface; the deployed
 * router serves the search surface above.
 */
export function registerLegacySurface(server: McpServer, router: Router): void {
  server.tool("list_servers", "List the fleet MCP servers behind this router (name, aliases, purpose).", {}, async () =>
    text(router.listServers()));

  server.tool("list_tools", "List one server's tools with their input schemas. Old cloud-* names work as aliases.",
    { server: z.string().describe("server name from list_servers") },
    async ({ server: s }) => passthrough(await router.listTools(s)));

  server.tool("call", "Call one tool on one fleet server.",
    {
      server: z.string().describe("server name from list_servers"),
      tool: z.string().describe("tool name from list_tools"),
      args: z.record(z.unknown()).optional().describe("tool arguments"),
    },
    async ({ server: s, tool, args }) => passthrough(await router.call(s, tool, args)));
}
