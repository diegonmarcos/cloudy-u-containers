// Owner alerts (#2091 P9, from #2080) — the logic behind POST /fleet/alert.
//
// The phone (and the vault workflow) report ONE of a CLOSED set of alert codes; the server turns it into a short Telegram text through the
// c3bot relay's POST /send (Bot A, bearer, mesh). Nothing free-form crosses: the body carries a code and an optional device id, never a
// message, so a stolen bearer cannot make the owner's bot say anything but the declared texts. Server-side dedupe (same code + device inside
// dedupe_s sends once) and a global hourly rate limit keep a looping client from flooding the owner.
//
// Every value (codes, texts, windows, relay url, the NAME of the env var that holds the relay token) comes from build.json#fleet_alert via
// compose.nix; nothing is restated here. Zero local imports so test-fleet-alert.ts loads it directly under `node`.

export interface AlertCode { text: string; severity: "info" | "warn" | "error" }

export interface FleetAlertCfg {
  codes: Record<string, AlertCode>;
  dedupeS: number;
  ratePerHour: number;
  relayUrl: string;
  relayToken: string;       // the VALUE, read from the env var build.json names; never logged
}

export type Verdict =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 429 | 200; error: string; retryAfter?: number; deduped?: true };

const DEVICE = /^[A-Za-z0-9._-]{1,40}$/;

/**
 * #2103 null when [url] can carry the relay bearer: an absolute http(s) URL whose http form names its port (a port-less http mesh name is
 * the hub's vhost, which only answers a redirect to https, and the bearer is dropped on that hop). The route also never follows a redirect.
 */
export function relayUrlProblem(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return "not a URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "not http(s)";
  if (u.protocol === "http:" && !u.port) return "an http relay address without its port reaches the hub, which only redirects";
  return null;
}

/** The parts of the config that are missing, by name (never a value). Empty = configured. */
export function missingParts(cfg: FleetAlertCfg): string[] {
  const m: string[] = [];
  if (!cfg.relayUrl || relayUrlProblem(cfg.relayUrl)) m.push("relay_url");
  if (!cfg.relayToken) m.push("relay_token");
  if (Object.keys(cfg.codes).length === 0) m.push("codes");
  if (!(cfg.dedupeS > 0)) m.push("dedupe_s");
  if (!(cfg.ratePerHour > 0)) m.push("rate_per_hour");
  return m;
}

export class AlertGate {
  private seen = new Map<string, number>();
  private sent: number[] = [];
  private readonly cfg: FleetAlertCfg;
  constructor(cfg: FleetAlertCfg) { this.cfg = cfg; }

  /** Decide one report. Only a verdict with ok=true is to be forwarded; the caller then calls nothing else (the gate has already counted it). */
  admit(body: unknown, nowMs: number): Verdict {
    const o = (body && typeof body === "object" ? body : {}) as { code?: unknown; device?: unknown };
    const code = typeof o.code === "string" ? o.code : "";
    const def = Object.prototype.hasOwnProperty.call(this.cfg.codes, code) ? this.cfg.codes[code] : undefined;
    if (!def) return { ok: false, status: 400, error: "unknown_code" };
    const device = o.device === undefined ? "" : typeof o.device === "string" ? o.device : null;
    if (device === null || (device !== "" && !DEVICE.test(device))) return { ok: false, status: 400, error: "bad_device" };
    const key = code + "\u0000" + device;
    const last = this.seen.get(key);
    if (last !== undefined && nowMs - last < this.cfg.dedupeS * 1000) {
      return { ok: false, status: 200, error: "deduped", deduped: true };
    }
    this.sent = this.sent.filter((t) => nowMs - t < 3_600_000);
    if (this.sent.length >= this.cfg.ratePerHour) {
      const retryAfter = Math.max(1, Math.ceil((this.sent[0] + 3_600_000 - nowMs) / 1000));
      return { ok: false, status: 429, error: "rate_limited", retryAfter };
    }
    this.seen.set(key, nowMs);
    this.sent.push(nowMs);
    return { ok: true, text: `[${def.severity}] ${def.text}${device ? ` (${device})` : ""}` };
  }
}
