// catalog.ts — the fleet servers the router fronts. Ports are the deployed ones
// (build.json ports.app); hosts are the mesh DNS names, with the public bearer
// route as fallback (same order as .claude/mcp-connect.mjs: mesh first).
// ROUTER_SERVERS (JSON array of ServerEntry) replaces the default wholesale.
import type { ServerEntry } from "./router.ts";

import { readFileSync } from "node:fs";
import type { Catalogue } from "./search.ts";

export const SELF = "cloudy-all-mcp";

// #2110: the backend list (names, aliases, purpose, mesh-first urls) is declared ONCE in
// src/catalogue/catalogue.rules.json and rendered into catalogue.json with the tool catalogue.
// #2057: cloudy-c3-mcp and cloudy-android-mcp are both served by cloud-infra-mcp on oci-apps :3100
// (android = its /mcp-android endpoint since the #1495 merge). Their mesh names are owned rows in
// infra-net_hickory-dns. Guard: src/test/test-catalog-mesh-rows.sh.
export function loadCatalogue(): Catalogue {
  return JSON.parse(readFileSync(new URL("./catalogue.json", import.meta.url), "utf8"));
}

// A local server (the router's own tools) is not a backend to route to.
export const DEFAULT_CATALOG: ServerEntry[] = Object.entries(loadCatalogue().servers).filter(([, s]) => !s.local).map(([name, s]) => ({
  name, aliases: s.aliases, description: s.description, urls: s.urls,
}));

export function loadCatalog(env: Record<string, string | undefined> = process.env): ServerEntry[] {
  const raw = env.ROUTER_SERVERS;
  if (!raw) return DEFAULT_CATALOG;
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((e) => !e || typeof e.name !== "string" || !Array.isArray(e.urls))) {
    throw new Error("ROUTER_SERVERS must be a JSON array of {name, description, urls[], aliases?[]}");
  }
  return parsed;
}
