// ── Security Routes — "Is it safe" ──
// Security scanning, auditing, topology, secrets status

import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { securityScan, securityDocker, securitySshKeys, securityTokens } from "../../shared/libs/security.js";
import { sshExec } from "../../shared/libs/ssh.js";
import { getConfig, getVmSshAlias, resolveVmId } from "../../shared/libs/config.js";
import { getSecretsStatus } from "../../shared/libs/files.js";
import { getConfigPath } from "../../shared/libs/paths.js";
import { readFileSync } from "fs";
import { declaredWgPeers, nameWgPeers, parseWgShow, type WgInterfaceKey, type WgPeer } from "../../shared/libs/health-history.js";

const securityScanSchema = z.object({
  vm: z.string().optional(),
});

const vmSchema = z.object({
  vm: z.string(),
});

export const registerSecurityRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/security/scan",
    {
      schema: {
        tags: ["Security"],
        summary: "Full security scan across VMs",
        querystring: zodToJsonSchema(securityScanSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { vm } = securityScanSchema.parse(req.query);
      const vmId = vm ? resolveVmId(vm) : undefined;
      return securityScan(vmId);
    }
  );

  app.get(
    "/security/docker",
    {
      schema: {
        tags: ["Security"],
        summary: "Docker-specific security checks",
        querystring: zodToJsonSchema(vmSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { vm } = vmSchema.parse(req.query);
      const vmId = resolveVmId(vm);
      return securityDocker(vmId);
    }
  );

  app.get(
    "/security/ssh",
    {
      schema: {
        tags: ["Security"],
        summary: "SSH key permissions and config check",
        querystring: zodToJsonSchema(vmSchema),
        response: { 200: { type: "object" } },
      },
    },
    async (req) => {
      const { vm } = vmSchema.parse(req.query);
      const vmId = resolveVmId(vm);
      return securitySshKeys(vmId);
    }
  );

  app.get(
    "/security/tokens",
    {
      schema: {
        tags: ["Security"],
        summary: "Check for exposed secrets/tokens in containers",
        response: { 200: { type: "object" } },
      },
    },
    async () => {
      return securityTokens();
    }
  );

  // ── Security topology (derived from _cloud-data-consolidated.json) ──
  // 2026-04-27 migrated: cloud-data-topology.json -> _cloud-data-consolidated.json (top-level)

  app.get(
    "/cloud-data/topology/security",
    { schema: { tags: ["Security"] } },
    async () => {
      const topo = JSON.parse(readFileSync(getConfigPath(), "utf-8"));
      const exposed = Object.entries(topo.services as Record<string, any>)
        .filter(([, s]) => s.domain)
        .map(([name, s]: [string, any]) => ({ name, domain: s.domain, vm: s.vm }));
      return { exposedServices: exposed, vms: Object.entries(topo.vms as Record<string, any>).map(([id, vm]: [string, any]) => ({ id, alias: vm.ssh_alias, ip: vm.ip, method: vm.method })) };
    }
  );

  // ── Network topology (from _cloud-data-consolidated.json — networks per VM) ──
  // 2026-04-27 migrated: cloud-data-topology.json -> _cloud-data-consolidated.json (top-level)

  app.get(
    "/cloud-data/topology/network",
    { schema: { tags: ["Security"], summary: "Docker networks and container isolation per VM" } },
    async () => {
      const topo = JSON.parse(readFileSync(getConfigPath(), "utf-8"));
      return Object.entries(topo.vms as Record<string, any>).map(([id, vm]: [string, any]) => {
        const vmServices = Object.entries(topo.services as Record<string, any>).filter(([, s]: [string, any]) => s.vm === id);
        const netMap: Record<string, string[]> = {};
        for (const [name, svc] of vmServices) {
          for (const n of (svc as any).networks || []) {
            if (!netMap[n]) netMap[n] = [];
            netMap[n].push(name);
          }
        }
        return {
          vm: vm.ssh_alias,
          networks: Object.entries(netMap).map(([name, svcs]) => ({ name, driver: "bridge", containers: svcs })),
        };
      });
    }
  );

  // ── WireGuard mesh status ──

  app.get(
    "/security/wireguard",
    { schema: { tags: ["Security"], summary: "WireGuard peer status across all VMs" } },
    async () => {
      const config = getConfig();
      // #1977 add-only: every VM row also says ok / error / interface(s), every peer its interface and handshake_age_s.
      const declared = declaredWgPeers(config);
      const results: Array<{
        vm: string;
        ok: boolean;
        error: string | null;
        interface: string | null;
        interfaces: string[];
        peers: WgPeer[];
        /** #2015 each interface's own public key, short form */
        interface_keys: WgInterfaceKey[];
      }> = [];
      for (const vmId of Object.keys(config.vms)) {
        const alias = getVmSshAlias(vmId);
        const r = sshExec(vmId, "sudo wg show all 2>/dev/null || echo 'no-wg'", 8_000);
        if (!r.ok || r.stdout.includes("no-wg")) {
          const error = !r.ok ? (r.stderr?.trim().slice(0, 300) || "ssh failed") : "no WireGuard interface (wg show all answered nothing)";
          results.push({ vm: alias, ok: false, error, interface: null, interfaces: [], peers: [], interface_keys: [] });
          continue;
        }
        const parsed = parseWgShow(r.stdout);
        const { interfaces, interfaceKeys } = parsed;
        const peers = nameWgPeers(parsed.peers, declared);
        results.push({ vm: alias, ok: true, error: null, interface: interfaces[0] ?? null, interfaces, peers, interface_keys: interfaceKeys });
      }
      return results;
    }
  );

  // ── Secrets status (from files.ts) ──

  app.get<{ Params: { service: string } }>(
    "/files/secrets/:service",
    { schema: { tags: ["Security"], params: { type: "object" as const, properties: { service: { type: "string" as const } }, required: ["service"] } } },
    async (req) => {
      return { content: getSecretsStatus(req.params.service) };
    },
  );
};
