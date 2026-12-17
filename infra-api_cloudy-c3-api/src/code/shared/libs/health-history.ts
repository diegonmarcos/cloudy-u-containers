/**
 * #1977 C3 API health-history gaps (#1955 follow-up): the pure parts of the
 * per-VM health history, kept free of sqlite/ssh imports so the tester
 * (src/test-health-history.ts) runs them with plain `node`.
 *
 *   healthRecordFor()   — one health_checks row per VM per poller tick
 *                         (before #1977 nothing wrote that table, so
 *                         /db/health/history and /db/uptime/report were empty)
 *   parseFreeMem()      — `free -m` "Mem:" line -> used/total MB
 *   uptimeWindowHours() — the /db/uptime/report window: `days` is days
 *                         (it was handed on as hours before #1977)
 *   latencySeries()     — oldest-first latency points + p50/p95/max
 *   latestPerVm()       — the newest row of each VM (live memory per VM)
 *   parseWgShow()       — `wg show all` text -> interfaces and peers with
 *                         handshake_age_s
 */

export interface HealthRecordIn {
  vm: string;
  tier: number;
  reachable: boolean;
  sshOk?: boolean;
  latencyMs?: number;
  diskPercent?: string;
  memUsed?: string;
  containersUp?: number;
  containersTotal?: number;
  error?: string;
}

export interface MemReading { usedMb: number; totalMb: number; percent: number }

/** `free -m` output (or just its "Mem:" line) -> used/total MB and percent; null when absent. */
export function parseFreeMem(text: string | undefined | null): MemReading | null {
  if (!text) return null;
  const line = text.split("\n").find((l) => /^\s*Mem:/.test(l));
  if (!line) return null;
  const n = line.trim().split(/\s+/).slice(1).map((x) => parseInt(x, 10));
  const [total, used] = n;
  if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) return null;
  return { usedMb: used, totalMb: total, percent: Math.round((used / total) * 1000) / 10 };
}

/** The stored mem_used text: "<used>/<total>M", parsed back by memFromStored. */
export function memToStored(m: MemReading | null): string | undefined {
  return m ? `${m.usedMb}/${m.totalMb}M` : undefined;
}

export function memFromStored(s: string | null | undefined): MemReading | null {
  const m = s?.match(/^(\d+)\/(\d+)M$/);
  if (!m) return null;
  const used = parseInt(m[1], 10);
  const total = parseInt(m[2], 10);
  if (total <= 0) return null;
  return { usedMb: used, totalMb: total, percent: Math.round((used / total) * 1000) / 10 };
}

/**
 * One poller observation of a VM -> the health_checks row.
 * `ok` is whether the batched SSH probe answered; `latencyMs` is that probe's
 * round trip (connect + docker stats + df + free), not an ICMP ping.
 */
export function healthRecordFor(o: {
  vm: string;
  ok: boolean;
  latencyMs: number;
  containersUp: number;
  containersTotal: number;
  diskPercent?: number | null;
  memText?: string | null;
  error?: string | null;
}): HealthRecordIn {
  return {
    vm: o.vm,
    tier: 1,
    reachable: o.ok,
    sshOk: o.ok,
    latencyMs: Math.max(0, Math.round(o.latencyMs)),
    diskPercent: o.diskPercent != null && Number.isFinite(o.diskPercent) ? `${o.diskPercent}%` : undefined,
    memUsed: o.ok ? memToStored(parseFreeMem(o.memText)) : undefined,
    containersUp: o.ok ? o.containersUp : undefined,
    containersTotal: o.ok ? o.containersTotal : undefined,
    error: o.ok ? undefined : (o.error?.trim() || "ssh probe failed").slice(0, 500),
  };
}

/** The uptime window in hours: `days` wins and is days; else `hours`; else 24. Bounded to 1 h .. 365 d. */
export function uptimeWindowHours(q: { days?: number | null; hours?: number | null }): number {
  const h = q.days != null && Number.isFinite(q.days) ? q.days * 24
    : q.hours != null && Number.isFinite(q.hours) ? q.hours
    : 24;
  return Math.min(365 * 24, Math.max(1, h));
}

export interface HistRow {
  ts: string;
  vm: string;
  reachable: boolean;
  latency_ms: number | null;
  mem_used: string | null;
  disk_percent: string | null;
  containers_up: number | null;
  containers_total: number | null;
  error: string | null;
}

function pct(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** Rows (any order) -> oldest-first latency points and p50/p95/max over the reachable ones. */
export function latencySeries(rows: HistRow[]): {
  points: Array<{ ts: string; latency_ms: number | null; reachable: boolean }>;
  stats: { count: number; reachable: number; p50: number | null; p95: number | null; max: number | null };
} {
  const points = [...rows]
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .map((r) => ({ ts: r.ts, latency_ms: r.latency_ms, reachable: r.reachable }));
  const lat = points.filter((p) => p.reachable && p.latency_ms != null).map((p) => p.latency_ms as number).sort((a, b) => a - b);
  return {
    points,
    stats: {
      count: points.length,
      reachable: points.filter((p) => p.reachable).length,
      p50: pct(lat, 50),
      p95: pct(lat, 95),
      max: lat.length ? lat[lat.length - 1] : null,
    },
  };
}

/** The newest row of each VM, with its age and the memory reading parsed back; sorted by vm. */
export function latestPerVm(rows: HistRow[], nowMs: number): Array<HistRow & { age_s: number; mem: MemReading | null }> {
  const best = new Map<string, HistRow>();
  for (const r of rows) {
    const cur = best.get(r.vm);
    if (!cur || r.ts > cur.ts) best.set(r.vm, r);
  }
  return [...best.values()]
    .sort((a, b) => a.vm.localeCompare(b.vm))
    .map((r) => ({ ...r, age_s: Math.max(0, Math.round((nowMs - Date.parse(r.ts)) / 1000)), mem: memFromStored(r.mem_used) }));
}

// ── WireGuard ────────────────────────────────────────────────────────────

export interface WgPeer {
  interface: string;
  endpoint: string;
  allowedIps: string;
  latestHandshake: string;
  transfer: string;
  handshake_age_s: number | null;
  /** #2015 the peer's public key in the fleet's short form (first 5, an ellipsis, last 4: data/mesh.json public_key_fp); "" when the line held no key */
  public_key_fp: string;
  /** #2155 the peer's declared name (cloud-data native.wireguard / wireguard_public peers and clients), "" when no declaration matches */
  name?: string;
  /** #2155 true when a declaration matched (by public key, else by its declared mesh address); an undeclared peer is only a key and an address */
  declared?: boolean;
}

/** #2015 one interface's own public key, short form only (a public key is not a secret; the private key is never read). */
export interface WgInterfaceKey { interface: string; public_key_fp: string }

/** #2015 A WireGuard public key (base64, 44 characters) in the fleet's short form "8Fqo4…kQs="; "" for anything that is not one. */
export function shortKeyFp(key: string | undefined | null): string {
  const k = (key ?? "").trim();
  return /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(k) ? `${k.slice(0, 5)}\u2026${k.slice(-4)}` : "";
}

const UNIT_S: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, year: 31536000 };

/** "1 hour, 2 minutes, 3 seconds ago" -> 3723; "Now" -> 0; "" / unparseable -> null. */
export function handshakeAgeSeconds(s: string): number | null {
  const t = s.trim().toLowerCase();
  if (!t) return null;
  if (t === "now") return 0;
  let total = 0;
  let any = false;
  for (const m of t.matchAll(/(\d+)\s+(second|minute|hour|day|week|year)s?/g)) {
    total += parseInt(m[1], 10) * UNIT_S[m[2]];
    any = true;
  }
  return any ? total : null;
}

/** `wg show all` text -> the interfaces it lists and every peer, each peer tagged with its interface. */
export function parseWgShow(text: string): { interfaces: string[]; peers: WgPeer[]; interfaceKeys: WgInterfaceKey[] } {
  const interfaces: string[] = [];
  const peers: WgPeer[] = [];
  const interfaceKeys: WgInterfaceKey[] = [];
  let iface = "";
  let cur: Record<string, string> | null = null;
  const flush = () => {
    if (!cur) return;
    const hs = cur["latest handshake"] ?? "";
    peers.push({
      interface: iface,
      endpoint: cur["endpoint"] ?? "",
      allowedIps: cur["allowed ips"] ?? "",
      latestHandshake: hs,
      transfer: cur["transfer"] ?? "",
      handshake_age_s: handshakeAgeSeconds(hs),
      public_key_fp: shortKeyFp(cur["peer"]),
    });
    cur = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const m = line.match(/^([a-z ]+):\s*(.*)$/);
    if (!m) continue;
    const [, k, v] = m;
    if (k === "interface") { flush(); iface = v.trim(); interfaces.push(iface); continue; }
    if (k === "peer") { flush(); cur = { peer: v.trim() }; continue; }
    if (cur) cur[k] = v.trim();
    else if (k === "public key" && iface) interfaceKeys.push({ interface: iface, public_key_fp: shortKeyFp(v) });
  }
  flush();
  return { interfaces, peers, interfaceKeys };
}

// ── #2155 declared peer names ────────────────────────────────────────────

/** One declared WireGuard member: [name] its declared name, [ips] the mesh addresses declared for it, [fp] its public key in the short form ("" when none declared). */
export interface DeclaredWgPeer { name: string; ips: string[]; fp: string }

/**
 * The declared peers, read only from the consolidated cloud-data (native.wireguard and wireguard_public: `peers` list and `clients` map). This is the
 * one place the route reads the declaration; nothing here is a hand-kept list. Full keys are shortened here and never leave this function.
 */
export function declaredWgPeers(cfg: unknown): DeclaredWgPeer[] {
  const c = (cfg ?? {}) as Record<string, any>;
  const out: DeclaredWgPeer[] = [];
  const add = (name: string, m: any) => {
    if (!name || !m || typeof m !== "object") return;
    const ips = [m.wg_ip, ...(Array.isArray(m.extra_allowed_ips) ? m.extra_allowed_ips : [])]
      .filter((x): x is string => typeof x === "string" && x !== "").map((x) => x.split("/")[0]);
    out.push({ name, ips, fp: shortKeyFp(m.wg_public_key) });
  };
  for (const mesh of [c.native?.wireguard, c.wireguard_public ?? c.native?.wireguard_public]) {
    if (!mesh) continue;
    for (const p of Array.isArray(mesh.peers) ? mesh.peers : []) add(p?.name, p);
    for (const [n, m] of Object.entries(mesh.clients ?? {})) add(n, m);
  }
  return out;
}

/** Name every peer by its declaration: by public key first, else by a declared mesh address in its allowed IPs. No match = name "" and declared false. */
export function nameWgPeers(peers: WgPeer[], declared: DeclaredWgPeer[]): WgPeer[] {
  return peers.map((p) => {
    const ips = p.allowedIps.split(",").map((x) => x.trim().split("/")[0]).filter(Boolean);
    const d = (p.public_key_fp && declared.find((x) => x.fp === p.public_key_fp)) || declared.find((x) => ips.some((ip) => x.ips.includes(ip)));
    return { ...p, name: d ? d.name : "", declared: !!d };
  });
}
