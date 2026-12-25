// #2404 fleet maintenance tools: images, prune, drift, disk report, OCI mail suppressions, Gitea tokens, Ship dispatch.
// Declaration: ../fleet-maint/decl.json (params, access, constants). Logic: ../fleet-maint/core.ts (tested with fakes).

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape, type ZodTypeAny } from "zod";
import { audit } from "../../shared/libs/audit.js";
import { getVmSshAlias, resolveVmId } from "../../shared/libs/config.js";
import { execAsync } from "../../shared/libs/exec.js";
import { createHandlers } from "../fleet-maint/core.js";
import { getTopologySlice } from "../../shared/libs/paths.js";
import { sshExecAsync } from "../../shared/libs/ssh.js";

const DECL = JSON.parse(readFileSync(new URL("../fleet-maint/decl.json", import.meta.url), "utf8"));

function shapeOf(name: string): ZodRawShape {
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, p] of Object.entries<any>(DECL.tools[name].params)) {
    let t: ZodTypeAny = p.enum ? z.enum(p.enum) : p.type === "boolean" ? z.boolean() : p.type === "array" ? z.array(z.string().min(1)) : z.string().min(1);
    if (p.default !== undefined) t = t.default(p.default);
    else if (!p.required) t = t.optional();
    shape[key] = t.describe(p.description);
  }
  return shape;
}
const desc = (name: string): string => DECL.tools[name].description;

export function registerFleetMaintTools(server: McpServer): void {
  const h = createHandlers({
    decl: DECL,
    env: process.env,
    topology: getTopologySlice,
    vm: (name) => { const id = resolveVmId(name); return { id, alias: getVmSshAlias(id) }; },
    ssh: (vm, command, timeout) => sshExecAsync(vm, command, timeout),
    oci: (args) => execAsync("oci", args, { timeout: 90_000 }),
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }),
    audit,
  });
  server.tool("devops.docker.images", desc("devops.docker.images"), shapeOf("devops.docker.images"), h.images as any);
  server.tool("devops.docker.prune", desc("devops.docker.prune"), shapeOf("devops.docker.prune"), h.prune as any);
  server.tool("devops.vm.containers_drift", desc("devops.vm.containers_drift"), shapeOf("devops.vm.containers_drift"), h.drift as any);
  server.tool("devops.vm.disk_report", desc("devops.vm.disk_report"), shapeOf("devops.vm.disk_report"), h.disk as any);
  server.tool("devops.mail.oci_suppressions", desc("devops.mail.oci_suppressions"), shapeOf("devops.mail.oci_suppressions"), h.suppressions as any);
  server.tool("devops.repo.gitea_tokens", desc("devops.repo.gitea_tokens"), shapeOf("devops.repo.gitea_tokens"), h.giteaTokens as any);
  server.tool("devops.workflows.ship_dispatch", desc("devops.workflows.ship_dispatch"), shapeOf("devops.workflows.ship_dispatch"), h.shipDispatch as any);
}
