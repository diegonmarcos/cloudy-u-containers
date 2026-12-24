/**
 * #2300 peers.app_screenshot / peers.app_ui_tree / peers.app_action: one fleet app's OWN screen (no adb, no accessibility), through the
 * phone's mesh MCP (server/src/selfui.rs), mesh only. The app must be on screen; it audits every call.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PHONES, dialOrder, phoneAlias } from "../peers/device.js";
import { runAppScreen, type AppScreenTool } from "../peers/mesh-route.js";
import { meshPeers, realDeps } from "./mesh-peers.js";

const app = z.string().min(1).describe("Fleet app: applicationId, alias or a substring of it");

export function registerPeersAppTools(server: McpServer): void {
  const tool = (name: string, desc: string, shape: Record<string, z.ZodTypeAny>) =>
    server.tool(name, desc, { ...shape, phone: z.string().optional().describe(`Which phone: ${PHONES.join(", ")}. Omit for the one seen most recently.`) },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (input: any) => {
        const { phone, ...args } = input ?? {};
        const alias = phone ? phoneAlias(phone) : dialOrder(null)[0];
        try {
          const out = await runAppScreen(name.slice("peers.".length) as AppScreenTool, args, alias, meshPeers(), realDeps());
          return { content: [...(out.images ?? []), { type: "text" as const, text: `[phone: ${alias}] [route: mesh]\n${out.text}` }] };
        } catch (e) {
          return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true as const };
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

  tool("peers.app_screenshot", "A picture of one fleet app's own visible window on the phone (no adb, no accessibility)", {
    app, scale: z.number().min(0.1).max(1).optional(), quality: z.number().int().min(10).max(100).optional(), format: z.enum(["jpeg", "png"]).optional(),
  });
  tool("peers.app_ui_tree", "The semantic UI tree of one fleet app's current screen: role, text, description, tag, state, bounds, actions", {
    app, max_nodes: z.number().int().min(1).max(1500).optional(),
  });
  tool("peers.app_action", "Act on one of a fleet app's own nodes: click, long_click, set_text, scroll, expand, collapse, dismiss, back", {
    app, action: z.enum(["click", "long_click", "set_text", "scroll", "expand", "collapse", "dismiss", "back"]),
    ref: z.string().optional().describe("A ref from app_ui_tree"), tag: z.string().optional(), text: z.string().optional(), desc: z.string().optional(),
    role: z.string().optional(), nth: z.number().int().optional(), value: z.string().max(2000).optional(), direction: z.enum(["up", "down", "left", "right"]).optional(),
  });
}
