// probe.ts — the deployed health probe of the fleet MCP layer (#2110). No SDK import.
//
// GET /probe on the router (mesh :3112, or c3-pvt /cloudy-all-mcp/probe behind the bearer gate) runs, for
// EVERY declared backend, MCP initialize + tools/list on each of its urls (mesh first, then the public c3-pvt
// path with the router's bearer), and checks the router's own surface. verdict() is the pass/fail rule the
// CI probe (src/test/probe-deployed.mjs) applies; it is unit-tested with planted failures.
import type { Catalogue } from "./search.ts";
import { SURFACE, SURFACE_NAMES, SURFACE_BUDGET_BYTES, surfaceBytes } from "./surface.ts";

export interface UrlResult { url: string; ok: boolean; init?: number; tools?: number; names?: string[]; error?: string; ms: number }
export interface ProbeReport {
  at: string;
  /** the router's own public-fallback bearer passes the c3-pvt gate (null = not configured) */
  router_bearer_ok?: boolean | null;
  surface: { names: string[]; bytes: number; budget: number };
  servers: Record<string, { urls: UrlResult[] }>;
  snapshot_missing: Record<string, string[]>;
}

type Fetch = typeof fetch;

async function rpc(f: Fetch, url: string, body: unknown, headers: Record<string, string>, sid?: string, ms = 20_000) {
  const r = await f(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers, ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
  const text = await r.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  let msg: any = null;
  try { msg = JSON.parse(line ? line.slice(6) : text); } catch { /* not JSON */ }
  return { status: r.status, sid: r.headers.get("mcp-session-id") ?? sid, msg };
}

export async function probeUrl(f: Fetch, url: string, bearer?: string): Promise<UrlResult> {
  const t0 = Date.now();
  const pub = url.startsWith("https://");
  if (pub && !bearer) return { url, ok: false, error: "no bearer for the public route", ms: 0 };
  const h: Record<string, string> = pub ? { Authorization: `Bearer ${bearer}` } : {};
  try {
    const i = await rpc(f, url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cloudy-all-mcp-probe", version: "1" } } }, h);
    if (i.status !== 200 || !i.msg?.result) return { url, ok: false, init: i.status, error: `initialize HTTP ${i.status}`, ms: Date.now() - t0 };
    await rpc(f, url, { jsonrpc: "2.0", method: "notifications/initialized" }, h, i.sid).catch(() => {});
    const l = await rpc(f, url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, h, i.sid);
    const tools = l.msg?.result?.tools;
    if (l.status !== 200 || !Array.isArray(tools)) return { url, ok: false, init: 200, error: `tools/list HTTP ${l.status}`, ms: Date.now() - t0 };
    return { url, ok: true, init: 200, tools: tools.length, names: tools.map((t: any) => t.name), ms: Date.now() - t0 };
  } catch (e) {
    return { url, ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 200), ms: Date.now() - t0 };
  }
}

/** Probe every declared server url in parallel; `snapshot` = tool names per server the catalogue was built from. */
export async function probeAll(cat: Catalogue, snapshot: Record<string, string[]>, f: Fetch = fetch, bearer = process.env.ROUTER_BEARER || process.env.FLEET_BEARER): Promise<ProbeReport> {
  const servers: ProbeReport["servers"] = {};
  // a local server is the router's own tools: there is no backend url to probe
  await Promise.all(Object.entries(cat.servers).filter(([, s]) => !s.local).map(async ([name, s]) => {
    servers[name] = { urls: await Promise.all(s.urls.map((u) => probeUrl(f, u, bearer))) };
  }));
  const snapshot_missing: Record<string, string[]> = {};
  for (const [name, r] of Object.entries(servers)) {
    const live = new Set(r.urls.find((u) => u.ok)?.names ?? []);
    const miss = [...live].filter((n) => !(snapshot[name] ?? []).includes(n));
    if (miss.length) snapshot_missing[name] = miss;
  }
  const own = process.env.ROUTER_BEARER || process.env.FLEET_BEARER;
  const first = Object.values(cat.servers).flatMap((s) => s.urls).find((u) => u.startsWith("https://"));
  const router_bearer_ok = !own || !first ? null : own === bearer ? Object.values(servers).some((s) => s.urls.some((u) => u.url.startsWith("https://") && u.ok)) : (await probeUrl(f, first, own)).ok;
  return { at: new Date().toISOString(), router_bearer_ok, surface: { names: SURFACE.map((t) => t.name), bytes: surfaceBytes(), budget: SURFACE_BUDGET_BYTES }, servers, snapshot_missing };
}

/**
 * The pass rule. A server passes when its FIRST url (mesh) answers initialize + tools/list; every public
 * url must answer too (backends stay reachable individually for ops), except servers whose mesh-only
 * tools (cloud_vault) are documented to be absent off-mesh. Live tools missing from the snapshot fail
 * (the catalogue is stale). The router surface must be exactly SURFACE_NAMES and within budget.
 */
export function verdict(r: ProbeReport): string[] {
  const bad: string[] = [];
  const want = [...SURFACE_NAMES].sort().join(",");
  if ([...r.surface.names].sort().join(",") !== want) bad.push(`router surface is ${r.surface.names.join(",")}, want ${want}`);
  if (r.surface.bytes > r.surface.budget) bad.push(`router surface ${r.surface.bytes} B > budget ${r.surface.budget} B`);
  for (const [name, s] of Object.entries(r.servers)) {
    for (const u of s.urls) if (!u.ok) bad.push(`${name} ${u.url}: ${u.error ?? "failed"}`);
    if (!s.urls.length) bad.push(`${name}: no url declared`);
  }
  for (const [name, miss] of Object.entries(r.snapshot_missing)) bad.push(`${name}: live tools not in the catalogue snapshot: ${miss.join(", ")} (run src/catalogue/fetch-backends.mjs + gen-catalogue.mjs)`);
  return bad;
}
