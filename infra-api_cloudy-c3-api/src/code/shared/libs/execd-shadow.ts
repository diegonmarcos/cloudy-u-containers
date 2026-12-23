// execd-shadow.ts — shadow stage of ticket #1875 (Go c3-execd sidecar).
//
// Pure (import-free) so `node test-execd-shadow.ts` loads the real code. When
// C3_EXECD_URL is set, ssh.ts replays a call to the sidecar AFTER the legacy path has
// answered and logs whether both agree. Only commands that are provably read-only and
// idempotent are replayed (a replayed `docker restart` would restart twice); the legacy
// result is always what the caller gets. With C3_EXECD_URL unset nothing happens.

import { readFileSync, renameSync, writeFileSync } from "node:fs";

export interface ShadowResult { stdout: string; stderr: string; exitCode: number; ok: boolean; timedOut: boolean }

// Whole-command allowlist. Anchored, no shell metacharacters beyond what each pattern names.
const SAFE_SSH: RegExp[] = [
  /^echo ok$/,
  /^docker ps(?: -a)?(?: --format "[^"`$\\]*")?$/,
  /^docker (?:info|version)$/,
  /^docker inspect(?: --format "[^"`$\\]*")? [a-zA-Z0-9_.-]+$/,
  /^uptime$/,
  /^hostname$/,
];

export function isShadowSafe(command: string): boolean {
  return SAFE_SSH.some((re) => re.test(command));
}

/** Fields that must agree between the legacy and the sidecar answer. `echo ok` and friends are
 * deterministic, so stdout is compared for them; the volatile ones (ps, info, uptime) compare
 * only the outcome. */
const STDOUT_STABLE: RegExp[] = [/^echo ok$/, /^hostname$/];

export function shadowDiff(command: string, legacy: ShadowResult, sidecar: ShadowResult): string[] {
  const d: string[] = [];
  if (legacy.ok !== sidecar.ok) d.push(`ok ${legacy.ok} != ${sidecar.ok}`);
  if (legacy.exitCode !== sidecar.exitCode) d.push(`exitCode ${legacy.exitCode} != ${sidecar.exitCode}`);
  if (legacy.timedOut !== sidecar.timedOut) d.push(`timedOut ${legacy.timedOut} != ${sidecar.timedOut}`);
  if (STDOUT_STABLE.some((re) => re.test(command)) && legacy.stdout !== sidecar.stdout) d.push("stdout differs");
  return d;
}

/** C3_EXECD_TOKEN, else the content of the file C3_EXECD_TOKEN_FILE names (the sidecar writes it; the
 * directory is mounted read-only into this container), else "". Read per call: the sidecar may regenerate it. */
export function execdToken(env: Record<string, string | undefined> = process.env, read: (p: string) => string = (p) => readFileSync(p, "utf-8")): string {
  if (env.C3_EXECD_TOKEN) return env.C3_EXECD_TOKEN.trim();
  if (env.C3_EXECD_TOKEN_FILE) {
    try { return read(env.C3_EXECD_TOKEN_FILE).trim(); } catch { return ""; }
  }
  return "";
}

export const shadowStats = { replayed: 0, match: 0, mismatch: 0, error: 0 };
let shadowStartedAt = new Date().toISOString();
let lastFailAt = ""; // last MISMATCH or ERROR: where the clean days start again

/** C3_EXECD_SHADOW_STATE names a file on a volume: the tally is loaded from it and saved on every change, so a restart
 * or redeploy does not reset the parity history. Unset = in memory only. A read or write failure never reaches the caller. */
const stateFile = process.env.C3_EXECD_SHADOW_STATE ?? "";
function saveState(): void {
  if (!stateFile) return;
  try {
    writeFileSync(`${stateFile}.tmp`, JSON.stringify({ since: shadowStartedAt, last_fail_at: lastFailAt, ...shadowStats }));
    renameSync(`${stateFile}.tmp`, stateFile);
  } catch (e) { process.stderr.write(`[execd-shadow] state not saved: ${(e as Error).message}\n`); }
}
if (stateFile) {
  try {
    const saved = JSON.parse(readFileSync(stateFile, "utf-8"));
    for (const k of Object.keys(shadowStats) as (keyof typeof shadowStats)[]) shadowStats[k] = Number(saved[k]) || 0;
    if (saved.since) shadowStartedAt = String(saved.since);
    lastFailAt = String(saved.last_fail_at ?? "");
  } catch (e) { if ((e as { code?: string }).code !== "ENOENT") process.stderr.write(`[execd-shadow] state not loaded: ${(e as Error).message}\n`); }
  saveState(); // the start of the history is recorded before the first replay
}

/** Counts since the history started (kept across restarts), for /health: the live MATCH/MISMATCH tally of the shadow parity record (#1875).
 * Counts only, never a command or an alias. `completed` is match + mismatch + error (a replay still in flight is not counted). */
export function shadowSummary(): { since: string; replayed: number; match: number; mismatch: number; error: number; completed: number; last_fail_at?: string } {
  const { replayed, match, mismatch, error } = shadowStats;
  return { since: shadowStartedAt, replayed, match, mismatch, error, completed: match + mismatch + error, ...(lastFailAt ? { last_fail_at: lastFailAt } : {}) };
}

/** One running-total line every SUMMARY_EVERY completed replays, so the tally survives in `docker logs` without grepping every line. */
export const SUMMARY_EVERY = 25;
export function summaryLine(): string {
  const s = shadowSummary();
  return `[execd-shadow] SUMMARY since=${s.since} replayed=${s.replayed} match=${s.match} mismatch=${s.mismatch} error=${s.error}`;
}
function maybeSummary(log: (l: string) => void): void {
  if (shadowSummary().completed % SUMMARY_EVERY === 0) log(summaryLine());
}

export function shadowLine(alias: string, command: string, diffs: string[]): string {
  return diffs.length === 0
    ? `[execd-shadow] MATCH ${alias}: "${command.slice(0, 60)}"`
    : `[execd-shadow] MISMATCH ${alias}: "${command.slice(0, 60)}" ${diffs.join("; ")}`;
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Fire-and-forget replay; never throws, never delays the caller. */
export function shadowSsh(
  alias: string,
  command: string,
  timeoutMs: number,
  legacy: ShadowResult,
  opts: { url?: string; token?: string; fetch?: Fetch; log?: (l: string) => void } = {},
): Promise<void> {
  const url = opts.url ?? process.env.C3_EXECD_URL;
  if (!url || !isShadowSafe(command)) return Promise.resolve();
  const log = opts.log ?? ((l: string) => process.stderr.write(l + "\n"));
  const f = (opts.fetch ?? (globalThis.fetch as unknown as Fetch));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs + 5_000);
  shadowStats.replayed++;
  saveState();
  return f(`${url}/v1/ssh`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-execd-token": opts.token ?? execdToken() },
    body: JSON.stringify({ alias, command, timeout_ms: timeoutMs }),
    signal: ac.signal,
  })
    .then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const side = (await r.json()) as ShadowResult;
      const diffs = shadowDiff(command, legacy, side);
      if (diffs.length === 0) shadowStats.match++; else { shadowStats.mismatch++; lastFailAt = new Date().toISOString(); }
      saveState();
      log(shadowLine(alias, command, diffs));
      maybeSummary(log);
    })
    .catch((e: unknown) => {
      shadowStats.error++;
      lastFailAt = new Date().toISOString();
      saveState();
      log(`[execd-shadow] ERROR ${alias}: ${(e as Error).message}`);
      maybeSummary(log);
    })
    .finally(() => clearTimeout(timer));
}
