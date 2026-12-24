/**
 * #2309 peers.versions (router: phone.versions) and the preflight line of every app-targeted phone tool. Computed here from each app's
 * `system/info` (SuperApp gateway or the Webserver mesh route) and the public publish log, so it answers for any build on the phone.
 * Its own file: peers-control.ts lists only tools the phone's own mesh MCP serves.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PHONES, call, dialOrder, onPhone, phoneAlias } from "../peers/device.js";
import { fleetIds, getText, line, parseInstalled, published, verdict } from "../peers/versions.js";
import { apps, resolve } from "./peers-control.js";

async function row(a: ReturnType<typeof resolve>, ids: Map<string, string>) {
  const id = ids.get(a.pkg) ?? "";
  const installed = parseInstalled(await call(a, "system/info", {}, 8).catch(() => ""));
  const pub = id ? await published(id, getText).catch(() => null) : null;
  return { verdict: verdict(installed, pub), text: line(id || a.pkg, installed, pub) };
}

/** "STALE BUILD: ..." for the app a tool is about to test, "" when it is current or cannot be told. Never throws, never over 10 s. */
export async function preflight(phone: string | null, app: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = onPhone(phone, async () => {
    const r = await row(resolve(await apps(), app), await fleetIds(getText));
    return r.verdict === "STALE BUILD" ? r.text : "";
  }).then((r) => r.value, () => "");
  try {
    return await Promise.race([work, new Promise<string>((done) => { timer = setTimeout(() => done(""), 10_000); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerPeersVersionTools(server: McpServer): void {
  server.tool(
    "peers.versions",
    "Version preflight: the build installed on the phone against the published build of every constellation app (or one). STALE BUILD lines give both versions: update the app (Cloud Store) before testing a feature on it.",
    {
      app: z.string().optional().describe("applicationId, alias or substring; omit for every app"),
      phone: z.string().optional().describe(`Which phone to dial: ${PHONES.join(", ")}. Omit for the phone seen online most recently.`),
    },
    async ({ app, phone }: { app?: string; phone?: string }) => {
      const r = await onPhone(phone ? phoneAlias(phone) : dialOrder(null)[0], async () => {
        const list = await apps(true);
        const ids = await fleetIds(getText);
        const rows = await Promise.all((app ? [resolve(list, app)] : list.filter((a) => a.pkg)).map((a) => row(a, ids)));
        const order = ["STALE BUILD", "UNKNOWN", "CURRENT"];
        rows.sort((x, y) => order.indexOf(x.verdict) - order.indexOf(y.verdict));
        const count = (v: string) => rows.filter((x) => x.verdict === v).length;
        return [`${count("STALE BUILD")} stale, ${count("CURRENT")} current, ${count("UNKNOWN")} unknown`, ...rows.map((x) => x.text)].join("\n");
      });
      return { content: [{ type: "text" as const, text: `[phone: ${r.phone ?? "none"}]\n${r.value}` }] };
    },
  );
}
