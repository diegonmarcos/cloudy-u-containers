// ── devops.docker/ssh/vm/container/service.* + obs.debug.docker_logs* ──
// SSH, Docker ops, VM/container/service lifecycle, container log tools

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sshExecAsync, checkVmReachable, vmMeshAddress } from "../../shared/libs/ssh.js";
import { getConfig, resolveVmId, getVmSshAlias, getServiceDir, composeCd } from "../../shared/libs/config.js";
import { audit } from "../../shared/libs/audit.js";
import { validPsPattern } from "../../shared/libs/gha-policy.js";
import { redactCommandString } from "../../shared/libs/redact-argv.js";
import {
  containerTop,
  containerDiff,
  containerInspectFull,
  containerEvents,
  containerPause,
  containerUnpause,
  containerExecCmd,
  caddyCertRepair,
  logsSearch,
  logsMulti,
  dockerSystemDf,
  composeUpAll,
  pullUpContainer,
  pullUpVmFleet,
  pullUpCloudFleet,
} from "../../shared/libs/docker.js";
import { CONTAINER_RE } from "../../shared/libs/caddy-cert-repair.js";
import {
  vmStart,
  vmStop,
  vmReset,
  vmSerialConsole,
  vmDrain,
  containerStart,
  containerStop,
  containerRestart,
  serviceStart,
  serviceStop,
  serviceRestart,
} from "../../shared/libs/control.js";

// ── Validation helpers ──

const SAFE_NAME_RE = /^[a-zA-Z0-9_.-]+$/;
const SAFE_SINCE_RE = /^\d+[smhd]$|^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2})?$/;

function validateContainerName(name: string): void {
  if (!SAFE_NAME_RE.test(name)) {
    throw new Error(`Invalid container name: ${name}`);
  }
}

function validateSince(since: string): void {
  if (!SAFE_SINCE_RE.test(since)) {
    throw new Error(`Invalid since format: ${since}. Expected: '1h', '30m', '2d', or '2024-01-01'`);
  }
}

function validatePath(path: string): void {
  if (!SAFE_NAME_RE.test(path)) {
    throw new Error(`Invalid path component: ${path}`);
  }
}

function formatControl(result: { ok: boolean; message: string }) {
  return {
    content: [{ type: "text" as const, text: result.message }],
    isError: !result.ok,
  };
}

export function registerOperationsTools(server: McpServer) {
  // ── SSH (1 tool) ──

  server.tool(
    "devops.ssh.check",
    "Test if a VM is reachable via SSH, optionally with system info",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      detailed: z.boolean().optional().describe("Include system info (uptime, memory, disk)"),
    },
    async ({ vm, detailed }) => {
      const vmId = resolveVmId(vm);
      const alias = getVmSshAlias(vmId);
      const config = getConfig();
      const vmConfig = config.vms[vmId];

      const ping = checkVmReachable(vmId);
      if (!ping.ok) {
        return {
          content: [
            {
              type: "text",
              text: `${alias} (${vmId}) @ ${vmMeshAddress(vmConfig)}: UNREACHABLE\n${ping.stderr}`,
            },
          ],
          isError: true,
        };
      }

      if (!detailed) {
        return {
          content: [
            { type: "text", text: `${alias} (${vmId}) @ ${vmMeshAddress(vmConfig)}: REACHABLE` },
          ],
        };
      }

      const info = await sshExecAsync(
        vmId,
        'echo "=== Uptime ===" && uptime && echo "=== Memory ===" && free -h && echo "=== Disk ===" && df -h / && echo "=== Docker ===" && docker ps --format "table {{.Names}}\\t{{.Status}}" 2>/dev/null || echo "Docker not available"',
        15_000
      );

      const header = `${alias} (${vmId}) @ ${vmMeshAddress(vmConfig)}: REACHABLE`;
      if (!info.ok) {
        return {
          content: [
            {
              type: "text",
              text: `${header}\n\n(SSH exec failed for detailed info — exit ${info.exitCode})${info.stderr ? `\n${info.stderr}` : ""}`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `${header}\n\n${info.stdout}`,
          },
        ],
      };
    }
  );

  // Raw remote command. Every other tool here is a fixed command with a fixed
  // shape, which is right for the 95% case and useless the moment a diagnosis
  // needs one more fact than some tool happened to bake in. On 2026-09-07 the
  // vm_disk chain had a section that produced no output and no error, and the
  // only way to tell "docker printed nothing" from "the `||` fallback did not
  // fire" was to run the exact string by hand — which nothing here could do.
  //
  // Deliberately unglamorous: it reports stdout, stderr and the exit code
  // SEPARATELY (a tool that merges them cannot answer "did this fail?"),
  // audits every invocation, and caps the timeout. It runs through the same
  // sshExec as everything else, so it inherits the `bash -c` wrapper that
  // oci-apps' fish login shell requires.
  server.tool(
    "devops.ssh.exec",
    "Run an arbitrary shell command on a VM over SSH and return stdout, stderr and the exit code separately. The escape hatch for diagnoses no fixed-shape tool covers; prefer a specific tool when one fits.",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      command: z.string().min(1).describe("Shell command to run remotely (runs under bash -c)"),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(300_000)
        .optional()
        .describe("Kill the command after this many ms (default 30000, max 300000)"),
    },
    async ({ vm, command, timeout_ms }) => {
      const vmId = resolveVmId(vm);
      const timeout = timeout_ms ?? 30_000;
      audit("devops.ssh.exec", vmId, `${timeout}ms: ${command}`);
      const r = await sshExecAsync(vmId, command, timeout);
      // An empty stdout is a RESULT, not a gap to paper over — that is the
      // exact signal this tool was added to be able to see — so say so
      // explicitly rather than rendering nothing.
      const parts = [
        `$ ${command}`,
        `exit: ${r.exitCode}${r.timedOut ? `  (TIMED OUT after ${timeout}ms)` : ""}`,
        `--- stdout ---`,
        r.stdout.length ? r.stdout.replace(/\n$/, "") : "(empty)",
        `--- stderr ---`,
        r.stderr.length ? r.stderr.replace(/\n$/, "") : "(empty)",
      ];
      return { content: [{ type: "text", text: parts.join("\n") }], isError: !r.ok };
    }
  );

  // #885: process listing that works on every VM. oci-apps runs BusyBox ps, which rejects
  // procps flags (`ps --sort`, `ps aux` columns), so a diagnosis through devops.ssh.exec failed
  // on the flag instead of answering "is a runner / octocode / gradle process alive?".
  server.tool(
    "devops.ssh.ps",
    "List processes on a VM (pid, elapsed time, command), optionally only those whose command line contains `match`. Works on procps and BusyBox hosts alike. Read-only.",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      match: z.string().optional().describe("Keep only processes whose command contains this (case-insensitive; letters, digits, space and ._:/@+=- only)"),
      limit: z.number().int().min(1).max(500).optional().describe("Max rows (default 100)"),
    },
    async ({ vm, match, limit }) => {
      const vmId = resolveVmId(vm);
      if (match !== undefined && !validPsPattern(match)) {
        return { content: [{ type: "text", text: `Invalid match "${match}" (letters, digits, space and ._:/@+=- only, max 80).` }], isError: true };
      }
      const n = limit ?? 100;
      // procps first (full args, wide), BusyBox second (its -o accepts pid,etime,args); the
      // filter runs remotely with grep -iF on a single-quoted literal, never a regex.
      const list = "(ps -eo pid,etime,args --no-headers -ww 2>/dev/null || ps -o pid,etime,args | tail -n +2)";
      const filt = match ? ` | grep -iF -- '${match}' | grep -v 'grep -iF'` : "";
      const r = await sshExecAsync(vmId, `${list}${filt} | head -n ${n}`, 30_000);
      // Full argv is printed, so secrets passed as arguments (--pass X, -p X,
      // URL credentials) are redacted line by line — see redact-argv.ts.
      const body = r.stdout.trim() ? r.stdout.replace(/\n$/, "").split("\n").map(redactCommandString).join("\n") : (match ? `(no process matches "${match}")` : "(no processes listed)");
      return {
        content: [{ type: "text", text: `Processes on ${getVmSshAlias(vmId)} (${vmId})${match ? ` matching "${match}"` : ""}:\n  PID ELAPSED COMMAND\n${body}${r.ok || r.stdout.trim() ? "" : `\nSSH FAILED (exit ${r.exitCode}): ${r.stderr.trim()}`}` }],
        isError: !r.ok && !r.stdout.trim(),
      };
    }
  );

  // ── Docker (14 tools, from docker.ts) ──

  server.tool(
    "devops.docker.ps",
    "List Docker containers on a VM",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      all: z.boolean().optional().describe("Include stopped containers"),
    },
    async ({ vm, all }) => {
      const vmId = resolveVmId(vm);
      const cmd = all
        ? 'docker ps -a --format "table {{.Names}}\\t{{.Status}}\\t{{.Image}}\\t{{.Ports}}"'
        : 'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Image}}\\t{{.Ports}}"';

      const result = await sshExecAsync(vmId, cmd);
      const body = result.ok
        ? (result.stdout || "No containers found")
        : `SSH FAILED (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim() || "no output"}`;
      return {
        content: [
          {
            type: "text",
            text: `Containers on ${getVmSshAlias(vmId)} (${vmId}):\n\n${body}`,
          },
        ],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.control",
    "Start/stop/restart a container via SSH. Use for debugging or when C3 API is down. Prefer container_start/stop/restart for normal operations.",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
      action: z.enum(["start", "stop", "restart"]).describe("Action to perform"),
    },
    async ({ vm, container, action }) => {
      validateContainerName(container);
      const vmId = resolveVmId(vm);
      const result = await sshExecAsync(vmId, `docker ${action} ${container}`);
      audit("devops.docker.control", `${action} ${container}@${getVmSshAlias(vmId)}`, result.ok ? "OK" : `FAILED (exit ${result.exitCode})`);

      return {
        content: [
          {
            type: "text",
            text: `docker ${action} ${container} on ${getVmSshAlias(vmId)}: ${result.ok ? "OK" : "FAILED"}\n${result.stdout}${result.stderr}`,
          },
        ],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "obs.debug.docker_logs",
    "Get Docker container logs. since format: '1h', '30m', '2024-01-01'",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
      lines: z.number().optional().describe("Number of lines (default: 100)"),
      since: z.string().optional().describe("Show logs since (e.g. '1h', '30m', '2024-01-01')"),
    },
    async ({ vm, container, lines, since }) => {
      validateContainerName(container);
      if (since) validateSince(since);
      const vmId = resolveVmId(vm);
      const safeTail = Math.max(1, Math.min(Math.floor(lines ?? 100), 10000));
      let cmd = `docker logs --tail ${safeTail}`;
      if (since) cmd += ` --since ${since}`;
      cmd += ` ${container}`;

      const result = await sshExecAsync(vmId, cmd, 15_000);
      const output = (result.stdout + result.stderr).trim();

      return {
        content: [
          {
            type: "text",
            text: `Logs for ${container} on ${getVmSshAlias(vmId)}:\n\n${output || "(empty)"}`,
          },
        ],
      };
    }
  );

  server.tool(
    "devops.docker.compose_up",
    "Recreate all containers for a service from its compose file on the VM. Does NOT rebuild images — use build_ship for full pipeline.",
    {
      service: z.string().describe("Service name (from build-cloud-infra-mcp.json services map)"),
    },
    async ({ service }) => {
      const config = getConfig();
      const svc = config.services[service];
      if (!svc) {
        return { content: [{ type: "text", text: `Unknown service: ${service}` }], isError: true };
      }
      if (svc.vm === "local" || svc.vm === "all") {
        return {
          content: [{ type: "text", text: `Cannot compose for vm=${svc.vm}` }],
          isError: true,
        };
      }

      const vmId = svc.vm;
      validatePath(service);
      const remotePath = `${config.remote_base}/${service}`;
      const cmd = `${composeCd(remotePath)} && docker compose $COMPOSE_ARGS down 2>/dev/null; docker compose $COMPOSE_ARGS up -d`;

      const result = await sshExecAsync(vmId, cmd, 60_000);
      audit("docker_compose_up", `${service}@${getVmSshAlias(vmId)}`, result.ok ? "OK" : `FAILED (exit ${result.exitCode})`);
      return {
        content: [
          {
            type: "text",
            text: `docker compose up ${service} on ${getVmSshAlias(vmId)}:\n${result.ok ? "SUCCESS" : "FAILED"}\n\n${result.stdout}${result.stderr}`,
          },
        ],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.compose_up_scoped",
    "Serial pull+up via the deployed engine (/opt/scripts/vm-images-pull-up.sh, manifest-driven). scope=container needs `target`=service name; scope=vm_fleet needs `target`=VM id/alias; scope=cloud_fleet runs every VM.",
    {
      scope: z.enum(["container", "vm_fleet", "cloud_fleet"]).describe("Blast radius: single service, one VM's fleet, or every VM"),
      target: z.string().optional().describe("Service name (scope=container) or VM id/alias (scope=vm_fleet). Unused for cloud_fleet."),
    },
    async ({ scope, target }) => {
      if (scope === "container") {
        if (!target) return { content: [{ type: "text", text: "target (service name) required for scope=container" }], isError: true };
        const r = pullUpContainer(target);
        return {
          content: [{ type: "text", text: `pull+up ${target} on ${r.vm}:\n${r.ok ? "SUCCESS" : "FAILED"}\n\n${r.output}` }],
          isError: !r.ok,
        };
      }
      if (scope === "vm_fleet") {
        if (!target) return { content: [{ type: "text", text: "target (VM id/alias) required for scope=vm_fleet" }], isError: true };
        const r = pullUpVmFleet(target);
        return {
          content: [{ type: "text", text: `pull+up fleet on ${r.vm}:\n${r.ok ? "SUCCESS" : "FAILED"}\n\n${r.output}` }],
          isError: !r.ok,
        };
      }
      const r = pullUpCloudFleet();
      const text = r.results.map((v) => `=== ${v.vm}: ${v.ok ? "OK" : "FAILED"} ===\n${v.output}`).join("\n\n");
      return {
        content: [{ type: "text", text: `pull+up cloud fleet (${r.results.length} vms):\n${r.ok ? "ALL OK" : "PARTIAL FAILURE"}\n\n${text}` }],
        isError: !r.ok,
      };
    }
  );

  server.tool(
    "devops.docker.compose_up_all",
    "Start all services on a VM by running docker compose up -d in each /opt/containers/* directory",
    {
      vm: z.string().describe("VM ID or SSH alias"),
    },
    async ({ vm }) => {
      const result = composeUpAll(vm);
      return {
        content: [
          {
            type: "text",
            text: `compose up all on ${vm}:\n${result.ok ? "ALL OK" : "PARTIAL FAILURE"}\n\n${result.output}`,
          },
        ],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.top",
    "Show running processes inside a container",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
    },
    async ({ vm, container }) => {
      validateContainerName(container);
      const result = containerTop(vm, container);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.diff",
    "Show filesystem changes in a container since it started",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
    },
    async ({ vm, container }) => {
      validateContainerName(container);
      const result = containerDiff(vm, container);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.inspect",
    "Get full container configuration (env vars redacted)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
    },
    async ({ vm, container }) => {
      validateContainerName(container);
      const result = containerInspectFull(vm, container);
      return {
        content: [{ type: "text", text: result.ok ? JSON.stringify(result.data, null, 2) : `Error: ${String(result.data)}` }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.events",
    "Stream recent Docker events for a container (last 100 events)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
      since: z.string().optional().describe("Show events since (e.g. '1h', '30m')"),
    },
    async ({ vm, container, since }) => {
      validateContainerName(container);
      if (since) validateSince(since);
      const result = containerEvents(vm, container, since);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.pause",
    "Pause a running container (freeze all processes)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
    },
    async ({ vm, container }) => {
      validateContainerName(container);
      const result = containerPause(vm, container);
      return {
        content: [{ type: "text", text: result.output }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.unpause",
    "Unpause a paused container (resume all processes)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
    },
    async ({ vm, container }) => {
      validateContainerName(container);
      const result = containerUnpause(vm, container);
      return {
        content: [{ type: "text", text: result.output }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.exec",
    "Execute a command inside a running container",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
      command: z.string().describe("Command to execute (e.g. 'ls -la /app')"),
    },
    async ({ vm, container, command }) => {
      validateContainerName(container);
      const result = containerExecCmd(vm, container, command);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  // ── Caddy cert repair (1 tool) ──
  // 2026-10-15: caddy on gcp-proxy crash-looped on "tls: private key does not match
  // public key" (mesh-CA certs) after overlapping deploys. docker.exec fails while
  // caddy restarts, so this works on the HOST side of the /data mount. Moves — never
  // deletes — and every run is audit-logged. Logic + parsers: shared/libs/caddy-cert-repair.ts.
  server.tool(
    "devops.caddy.cert_repair",
    "Repair a caddy restart loop caused by 'tls: private key does not match public key'. ASYNC (the full openssl scan takes minutes on a small VM): the first call starts a detached, nice'd scan on the host and returns immediately (status: running, 'scan started'); call again ~2 min later. A scan result younger than 10 min is returned (status: complete) instead; older results are stale and never used. The scan checks every caddy/certificates/<issuer>/<name> .crt against its .key and skips dirs unchanged since the last good scan. dry_run=false acts on the fresh result: re-checks and moves ONLY the mismatched dirs to /data/caddy/bad-cert-<name>-<ts>, restarts the container (async) and returns. all_mesh=true instead quarantines the whole certificates/mesh dir immediately (no scan). dry_run (default true) changes nothing. Caddy re-issues the moved certs on start.",
    {
      vm: z.string().optional().describe("VM ID or SSH alias (default gcp-proxy)"),
      container: z.string().regex(CONTAINER_RE).optional().describe("Caddy container name (default caddy)"),
      dry_run: z.boolean().optional().describe("Report only: no move, no restart (default true)"),
      all_mesh: z.boolean().optional().describe("Quarantine the whole certificates/mesh dir instead of only mismatched certs (default false)"),
    },
    async ({ vm, container, dry_run, all_mesh }) => {
      const name = container ?? "caddy";
      validateContainerName(name);
      const r = caddyCertRepair(vm ?? "gcp-proxy", name, dry_run ?? true, all_mesh ?? false);
      return { content: [{ type: "text" as const, text: r.output }], isError: !r.ok };
    }
  );

  server.tool(
    "obs.debug.docker_logs_search",
    "Search container logs for a pattern (grep)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      container: z.string().describe("Container name"),
      pattern: z.string().describe("Search pattern (plain text or regex)"),
      lines: z.number().optional().describe("Max log lines to search (default: 1000)"),
    },
    async ({ vm, container, pattern, lines }) => {
      validateContainerName(container);
      const result = logsSearch(vm, container, pattern, lines);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "obs.debug.docker_logs_multi",
    "Get logs from all containers for a service",
    {
      service: z.string().describe("Service name (from build-cloud-infra-mcp.json services map)"),
      lines: z.number().optional().describe("Lines per container (default: 50)"),
    },
    async ({ service, lines }) => {
      const result = logsMulti(service, lines);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  server.tool(
    "devops.docker.system_df",
    "Show Docker disk usage (images, containers, volumes)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
    },
    async ({ vm }) => {
      const result = dockerSystemDf(vm);
      return {
        content: [{ type: "text", text: result.ok ? result.output : `Error: ${result.output}` }],
        isError: !result.ok,
      };
    }
  );

  // ── Docker storage hygiene (3 tools) ──
  // 2026-09-06: added because a full disk on oci-apps (89% → 92%) was blocking
  // cgc-db's restore-all at repo 5/6 ("no space left on device") and NOTHING in
  // this server could free it: docker.system_df could SEE ~8 GB of 0-link
  // volumes but no verb could remove them, docker.exec runs inside a container
  // (no host docker), and there is no host shell by design. Rather than add a
  // raw shell, add the specific storage verbs. Each is audit-logged and refuses
  // anything ambiguous: exact names only, never a glob, never a prune-all of
  // volumes (that would take matomo/mattermost/umami data with it).
  const shq = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  const sizeToMb = (raw: string): number => {
    const m = /^([\d.]+)\s*(B|kB|MB|GB|TB)$/.exec(raw.trim());
    if (!m) return 0;
    const v = parseFloat(m[1]);
    return m[2] === "B" ? v / 1e6 : m[2] === "kB" ? v / 1e3 : m[2] === "MB" ? v : m[2] === "GB" ? v * 1e3 : v * 1e6;
  };
  // Parse the "Local Volumes space usage" table out of `docker system df -v`.
  const parseVolumeTable = (df: string): { name: string; links: number; mb: number }[] => {
    const rows: { name: string; links: number; mb: number }[] = [];
    const lines = df.split("\n");
    let i = lines.findIndex((l) => l.startsWith("Local Volumes space usage"));
    if (i < 0) return rows;
    for (i += 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) { if (rows.length) break; continue; }
      if (l.startsWith("Build cache")) break;
      const p = l.split(/\s+/);
      if (p.length !== 3) continue;
      const links = Number(p[1]);
      if (!Number.isFinite(links)) continue;
      rows.push({ name: p[0], links, mb: sizeToMb(p[2]) });
    }
    return rows;
  };
  const dfRoot = async (vmId: string) => {
    const r = await sshExecAsync(vmId, "df -h / | tail -1", 10_000);
    return r.ok ? r.stdout.trim().replace(/\s+/g, " ") : "(df failed)";
  };

  server.tool(
    "devops.docker.volume_ls",
    "List Docker volumes on a VM with link count and size, largest first. links=0 means no container references the volume (candidate for docker.volume_rm). Focused and much smaller than docker.system_df.",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      min_mb: z.number().optional().describe("Only list volumes of at least this many MB (default 0)"),
      orphaned_only: z.boolean().optional().describe("Only list volumes with 0 links"),
    },
    async ({ vm, min_mb, orphaned_only }) => {
      const vmId = resolveVmId(vm);
      const r = await sshExecAsync(vmId, "docker system df -v 2>/dev/null", 20_000);
      if (!r.ok) {
        return { content: [{ type: "text", text: `docker system df failed on ${vmId}: ${(r.stderr || r.stdout).trim() || "no output"}` }], isError: true };
      }
      const rows = parseVolumeTable(r.stdout)
        .filter((v) => v.mb >= (min_mb ?? 0) && (!orphaned_only || v.links === 0))
        .sort((a, b) => b.mb - a.mb);
      const orphanMb = rows.filter((v) => v.links === 0).reduce((s, v) => s + v.mb, 0);
      const lines = [
        `Volumes on ${vmId} — ${rows.length} listed, ${(orphanMb / 1e3).toFixed(2)} GB in 0-link volumes`,
        `disk: ${await dfRoot(vmId)}`,
        "",
        `${"VOLUME".padEnd(48)} ${"LINKS".padStart(5)} ${"SIZE".padStart(10)}`,
        ...rows.map((v) => `${v.name.padEnd(48)} ${String(v.links).padStart(5)} ${(v.mb >= 1e3 ? (v.mb / 1e3).toFixed(2) + " GB" : v.mb.toFixed(1) + " MB").padStart(10)}${v.links === 0 ? "   (orphaned)" : ""}`),
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.tool(
    "devops.docker.volume_rm",
    "Remove named Docker volumes on a VM. Explicit names only — no globs, no prune-all. Each volume must exist and have no container referencing it (checked first; the holder is named if refused). IRREVERSIBLE: the data is gone. Reports disk free before/after.",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      volumes: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "docker volume name")).min(1).max(20)
        .describe("Exact volume names to remove (see docker.volume_ls)"),
    },
    async ({ vm, volumes }) => {
      const vmId = resolveVmId(vm);
      const lines: string[] = [`before: ${await dfRoot(vmId)}`];
      let removed = 0;
      for (const name of volumes) {
        const target = `${name}@${vmId}`;
        const exists = await sshExecAsync(vmId, `docker volume inspect ${shq(name)} --format '{{.Name}}' 2>/dev/null`, 10_000);
        if (!exists.ok || exists.stdout.trim() !== name) {
          lines.push(`SKIP    ${name}: no such volume`);
          audit("docker.volume_rm", target, "SKIP no such volume");
          continue;
        }
        const holders = await sshExecAsync(vmId, `docker ps -a --filter volume=${shq(name)} --format '{{.Names}}' 2>/dev/null`, 10_000);
        const held = holders.ok ? holders.stdout.trim().split("\n").filter(Boolean) : [];
        if (held.length) {
          lines.push(`REFUSED ${name}: in use by ${held.join(", ")}`);
          audit("docker.volume_rm", target, `REFUSED in use by ${held.join(",")}`);
          continue;
        }
        const rm = await sshExecAsync(vmId, `docker volume rm ${shq(name)} 2>&1`, 60_000);
        if (rm.ok) {
          removed++;
          lines.push(`REMOVED ${name}`);
          audit("docker.volume_rm", target, "OK");
        } else {
          const why = (rm.stderr || rm.stdout).trim() || "no output";
          lines.push(`FAILED  ${name}: ${why}`);
          audit("docker.volume_rm", target, `FAILED ${why.slice(0, 120)}`);
        }
      }
      lines.push(`after:  ${await dfRoot(vmId)}`, `removed ${removed}/${volumes.length}`);
      return { content: [{ type: "text", text: lines.join("\n") }], isError: removed === 0 };
    },
  );

  server.tool(
    "devops.docker.image_prune",
    "Remove dangling Docker images on a VM (`docker image prune -f`: untagged AND unreferenced only — never a tagged or in-use image). Reports reclaimed space and disk free before/after.",
    { vm: z.string().describe("VM ID or SSH alias") },
    async ({ vm }) => {
      const vmId = resolveVmId(vm);
      const before = await dfRoot(vmId);
      const r = await sshExecAsync(vmId, "docker image prune -f 2>&1 | tail -n 3", 180_000);
      audit("docker.image_prune", vmId, r.ok ? "OK" : "FAILED");
      const body = r.ok ? (r.stdout.trim() || "nothing to prune") : `FAILED: ${(r.stderr || r.stdout).trim() || "no output"}`;
      return {
        content: [{ type: "text", text: `image prune on ${vmId}\nbefore: ${before}\n${body}\nafter:  ${await dfRoot(vmId)}` }],
        isError: !r.ok,
      };
    },
  );

  // ── Root filesystem growth (1 tool) ──
  // 2026-09-06: added for the oci-apps boot-volume resize (100 -> 150 GB).
  // Terraform ignores source_details on the instance (so a size change never
  // replaces the VM), the volume itself is resized with `oci bv boot-volume
  // update`, and the LAST step — telling the guest the disk grew — had no
  // tool: no host shell by design, and a reboot to let cloud-init growpart
  // run costs every service on the box two minutes. This is that last step,
  // and only that: rescan the disk, grow the last partition, resize ext4.
  // Idempotent (growpart exits 1 with NOCHANGE when there is nothing to do).
  server.tool(
    "devops.vm.grow_root",
    "Grow the ROOT filesystem of a VM to fill its (already enlarged) boot volume: rescan the disk, growpart the root partition, resize2fs. Online, no reboot, idempotent. Run AFTER the cloud provider resized the volume (e.g. `oci bv boot-volume update --size-in-gbs`). Reports df before/after.",
    { vm: z.string().describe("VM ID or SSH alias") },
    async ({ vm }) => {
      const vmId = resolveVmId(vm);
      const before = await sshExecAsync(vmId, "df -h / | tail -1", 10_000);
      // findmnt resolves the real root device (/dev/sda1, /dev/vda1, …); the
      // disk is the device minus its trailing partition number.
      const cmd = [
        "set -o pipefail",
        "ROOT_SRC=$(findmnt -no SOURCE /)",
        "PART_NUM=$(echo \"$ROOT_SRC\" | grep -o '[0-9]*$')",
        "DISK=$(echo \"$ROOT_SRC\" | sed 's/p\\?[0-9]*$//')",
        "echo \"root=$ROOT_SRC disk=$DISK part=$PART_NUM\"",
        "echo 1 | sudo tee /sys/class/block/$(basename \"$DISK\")/device/rescan >/dev/null 2>&1 || true",
        "sudo growpart \"$DISK\" \"$PART_NUM\" 2>&1 | grep -v '^$' || true",
        "sudo resize2fs \"$ROOT_SRC\" 2>&1 | tail -2",
      ].join(" && ");
      const r = await sshExecAsync(vmId, cmd, 120_000);
      const after = await sshExecAsync(vmId, "df -h / | tail -1", 10_000);
      audit("vm.grow_root", vmId, r.ok ? "OK" : "FAILED");
      const text = [
        `grow_root on ${vmId}`,
        `before: ${before.stdout.trim()}`,
        (r.stdout + (r.stderr ? "\n" + r.stderr : "")).trim(),
        `after:  ${after.stdout.trim()}`,
      ].join("\n");
      return { content: [{ type: "text", text }], isError: !r.ok };
    },
  );

  // ── VM Control (4 tools, from control.ts) ──

  server.tool(
    "devops.vm.start",
    "Start a VM via the C3 API (handles OCI/GCP abstraction)",
    { vm: z.string().describe("VM ID or SSH alias") },
    async ({ vm }) => formatControl(vmStart(vm)),
  );

  server.tool(
    "devops.vm.stop",
    "Stop a VM gracefully via the C3 API",
    { vm: z.string().describe("VM ID or SSH alias") },
    async ({ vm }) => formatControl(vmStop(vm)),
  );

  server.tool(
    "devops.vm.reset",
    "Reset/force-restart a VM via the C3 API",
    { vm: z.string().describe("VM ID or SSH alias") },
    async ({ vm }) => formatControl(vmReset(vm)),
  );

  // Reads the provider's serial console. This is the ONLY VM tool that works
  // on a completely wedged box: it goes to the cloud control plane, not
  // through SSH or the mesh. Added 2026-08-12 after gcp-proxy hung during a
  // deploy and there was no way to tell an OOM from a panic from a slow boot —
  // every other diagnostic routed through the fleet that had just gone down.
  server.tool(
    "devops.vm.console",
    "Read a VM's serial console output from the cloud control plane. Works when the VM is wedged and SSH/WireGuard are dead — use this to find out WHY a VM died (OOM, kernel panic, boot failure).",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      lines: z.number().int().min(1).max(5000).optional()
        .describe("Tail this many lines (default 200)"),
    },
    async ({ vm, lines }) => formatControl(vmSerialConsole(vm, lines ?? 200)),
  );

  server.tool(
    "devops.vm.drain",
    "Gracefully stop all containers on a VM before maintenance",
    { vm: z.string().describe("VM ID or SSH alias") },
    async ({ vm }) => formatControl(vmDrain(vm)),
  );

  // ── Container Control (3 tools, from control.ts) ──

  server.tool(
    "devops.container.start",
    "Start a container via the C3 API (preferred — handles VM auto-wake and validation).",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      name: z.string().describe("Container name"),
    },
    async ({ vm, name }) => formatControl(containerStart(vm, name)),
  );

  server.tool(
    "devops.container.stop",
    "Stop a container on a VM",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      name: z.string().describe("Container name"),
    },
    async ({ vm, name }) => formatControl(containerStop(vm, name)),
  );

  server.tool(
    "devops.container.restart",
    "Restart a container on a VM",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      name: z.string().describe("Container name"),
    },
    async ({ vm, name }) => formatControl(containerRestart(vm, name)),
  );

  // ── Service Control (3 tools, from control.ts) ──

  server.tool(
    "devops.service.start",
    "Start all containers for a service on a VM",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      service: z.string().describe("Service name"),
    },
    async ({ vm, service }) => formatControl(serviceStart(vm, service)),
  );

  server.tool(
    "devops.service.stop",
    "Stop all containers for a service on a VM",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      service: z.string().describe("Service name"),
    },
    async ({ vm, service }) => formatControl(serviceStop(vm, service)),
  );

  server.tool(
    "devops.service.restart",
    "Restart all containers for a service (compose down + up)",
    {
      vm: z.string().describe("VM ID or SSH alias"),
      service: z.string().describe("Service name"),
    },
    async ({ vm, service }) => formatControl(serviceRestart(vm, service)),
  );
}
