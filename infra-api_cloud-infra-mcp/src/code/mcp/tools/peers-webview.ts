/**
 * #2261 peers.webview_* / peers.opendive_run_goal / peers.webbrain_run_goal: the phone's two WebView agent engines (Cloud Browser), through
 * the phone's own mesh MCP (mesh-route.ts runWebview). The engines drive their own off-screen WebViews, never the person's tabs.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PHONES, dialOrder, phoneAlias } from "../peers/device.js";
import { runWebview, type WebviewTool } from "../peers/mesh-route.js";
import { meshPeers, realDeps } from "./mesh-peers.js";

const engine = z.enum(["opendive", "webbrain"]).optional().describe("Which engine's tabs (default opendive)");
const tab = z.string().optional().describe("Tab id from webview_tabs (default: the selected one)");
const ref = z.number().int().describe("Element number from webview_read");
const goal = {
  goal: z.string().min(1).max(4000).describe("The task, in plain words"),
  url: z.string().optional().describe("http(s) start address (default: the engine's open tab)"),
  wait_ms: z.number().int().min(0).max(30000).optional().describe("How long to wait for the end before answering with the running job (default 30000)"),
  max_steps: z.number().int().min(1).max(40).optional(),
};

export function registerPeersWebviewTools(server: McpServer): void {
  const tool = (name: string, desc: string, shape: Record<string, z.ZodTypeAny>) =>
    server.tool(name, desc, { ...shape, phone: z.string().optional().describe(`Which phone: ${PHONES.join(", ")}. Omit for the one seen most recently.`) },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (input: any) => {
        const { phone, ...args } = input ?? {};
        const alias = phone ? phoneAlias(phone) : dialOrder(null)[0];
        try {
          const out = await runWebview(name.slice("peers.".length) as WebviewTool, args, alias, meshPeers(), realDeps());
          return { content: [{ type: "text" as const, text: `[phone: ${alias}] [route: mesh]\n${out}` }] };
        } catch (e) {
          return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true as const };
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

  tool("peers.webview_read", "Read the phone's agent-engine page: address, title, text and numbered elements", { engine, tab });
  tool("peers.webview_click", "Tap one element on the phone's agent-engine page", { engine, tab, ref });
  tool("peers.webview_fill", "Type into one field of the phone's agent-engine page. Password, card and code fields are refused", { engine, tab, ref, text: z.string(), submit: z.boolean().optional() });
  tool("peers.webview_navigate", "Open an http(s) address in the phone's agent-engine tab", { engine, tab, url: z.string() });
  tool("peers.webview_tabs", "The agent engine's own tabs on the phone: list, open, close or select", { engine, action: z.enum(["list", "open", "close", "select"]).optional(), url: z.string().optional(), tab });
  tool("peers.webview_scroll", "Scroll the phone's agent-engine page by dy pixels", { engine, tab, dy: z.number().int().optional() });
  tool("peers.webview_screenshot", "A JPEG (base64) of the phone's agent-engine page", { engine, tab });
  tool("peers.webview_status", "The agent engine's tabs and goal jobs on the phone", { engine, id: z.string().optional().describe("One job, with its last picture") });
  tool("peers.webview_stop", "Stop the agent engine's running goal on the phone", { engine, id: z.string().optional() });
  tool("peers.opendive_run_goal", "Open Dive on the phone: its observe-plan-act loop on a goal, in an off-screen WebView", goal);
  tool("peers.webbrain_run_goal", "Browser Use / WebBrain on the phone: the DevTools-protocol agent on a goal, in an off-screen WebView", goal);
}
