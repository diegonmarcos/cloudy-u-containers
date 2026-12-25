/** Builds the tool registry and the MCP server (no side effects on import). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ToolRegistry, registerGrouped, registerLegacy, registerSuperappAlias, registerTree } from "./registry.js";

// A) Observability
import { registerHealthCloudTools } from "./tools/health_cloud.js";
import { registerHealthMailTools } from "./tools/health_mail.js";
import { registerObservabilityReadTools } from "./tools/observability-read.js";
import { registerFinOpsTools } from "./tools/finops.js";
import { registerFinOpsCloudTools } from "./tools/finops-cloud.js";
import { registerObservabilityExecTools } from "./tools/observability.js";
import { registerPhoneApiTools } from "./tools/phone-api.js";
// B) DevOps
import { registerWorkflowTools } from "./tools/workflows.js";
import { registerVpsOpsTools } from "./tools/vps-ops.js";
import { registerCloudflareTools } from "./tools/cloudflare.js";
import { registerDeliveryTools } from "./tools/delivery.js";
import { registerOperationsTools } from "./tools/operations.js";
import { registerVmFilesTools } from "./tools/vm-files.js";
import { registerMailOpsTools } from "./tools/mail-ops.js";
import { registerFrontendExecTools } from "./tools/frontend.js";
import { registerTelegramTools } from "./tools/telegram.js";
import { registerBrowserTools } from "./tools/browser.js";
// C) Security
import { registerSecurityExecTools } from "./tools/security.js";
import { registerPluginTools } from "./tools/plugin.js";
// D) Peers control (#1495): the phone tools merged from cloudy-android-mcp
import { registerPeersControlTools } from "./tools/peers-control.js";
import { registerMeshPeerTools } from "./tools/mesh-peers.js";
import { registerPeersVersionTools } from "./tools/peers-versions.js";
import { registerPeersWebviewTools } from "./tools/peers-webview.js";
import { registerPeersAppTools } from "./tools/peers-app.js";
import { registerBacklogTools } from "./tools/backlog.js";
import { registerFleetMaintTools } from "./tools/fleet-maint.js";
// Resources
import { registerResources } from "./resources/index.js";

/** The ONE registry every tool is declared into. */
export function buildRegistry(): ToolRegistry {
  const reg = new ToolRegistry();
  const s = reg as unknown as McpServer; // register*Tools only call .tool()
  registerHealthCloudTools(s);
  registerHealthMailTools(s);
  registerObservabilityReadTools(s);
  registerFinOpsTools(s);
  registerFinOpsCloudTools(s);
  registerObservabilityExecTools(s);
  registerPhoneApiTools(s); // #1490 the phone's Cloud-Webserver mesh endpoint: public, mesh, apps logs
  registerWorkflowTools(s);
  registerVpsOpsTools(s);
  registerCloudflareTools(s);
  registerDeliveryTools(s);
  registerOperationsTools(s);
  registerVmFilesTools(s);
  registerMailOpsTools(s);
  registerFrontendExecTools(s);
  registerTelegramTools(s);
  registerBrowserTools(s); // #1498 browser.* (phone via the mesh /browser, or the cloudy-browser-headless container)
  registerSecurityExecTools(s);
  registerPluginTools(s);
  registerBacklogTools(s); // #1585 devops.repo.backlog_*: safe ticket read/add/update in cloudy-a-docs (never delete/blank)
  registerPeersControlTools(s); // #1495 peers-control: the phones' shell, logcat, crashes, apps, wake, call, grant, input, screencap, adb_*
  registerMeshPeerTools(s); // #1835 two routes to every mesh peer: sshd and MCP/API over the mesh; health view
  registerPeersVersionTools(s); // #2309 installed vs published per app
  registerPeersAppTools(s); // #2300 one fleet app's own screen, through the phone's mesh MCP
  registerPeersWebviewTools(s); // #2261 the phone's WebView agent engines, through its own mesh MCP
  registerFleetMaintTools(s); // #2404 image audit/prune, drift, disk report, OCI suppressions, Gitea tokens, Ship dispatch
  return reg;
}

/**
 * `variant` "android" is the cloudy-android-mcp / cloud-superapp-mcp alias endpoint (one release, #1450 alias policy, #1495): the same
 * server plus the old `superapp` + `superapp_help` dispatchers, so a client still configured under the old name keeps its tool names.
 */
export function createMcpServer(env: NodeJS.ProcessEnv = process.env, variant: "main" | "android" = "main"): McpServer {
  const server = new McpServer({ name: "cloud-infra", version: "7.0.0" });
  const reg = buildRegistry();
  registerGrouped(server, reg);
  registerTree(server, reg); // #1495 c3_<section> dispatchers + c3_tree + c3_help: the Cloud-C3 app's hierarchy
  if (variant === "android") registerSuperappAlias(server, reg);
  // Deprecated: old per-tool names, default OFF, remove after 2026-11-22 (30 days).
  if (env.MCP_LEGACY_TOOLS === "1") registerLegacy(server, reg);
  registerResources(server);
  return server;
}
