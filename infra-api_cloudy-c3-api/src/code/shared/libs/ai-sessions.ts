// #2219 + #2330 Agent sessions AND their subagents for Cloud C3 Stores > Agents (Active | Idle | History). The plugin's agent tracker (c3-infra hooks/agent-tracker.sh,
// design: rules/agent-tracker.md) posts to POST /ai/usage/claude; this store keeps ONE record per session with its subagents nested, so GET /agents/sessions can say which
// agents are alive.
//   Active  = last activity within ACTIVE_S (5 min); a subagent that has not stopped stays active while quiet for up to RUNNING_S (1 h), since a long tool call
//             or a wait on its own background command posts nothing (#2435), and so does the session that holds it
//   Idle    = not ended, quiet for ACTIVE_S or more
//   History = ended: the poster said so (ended=true), or nothing was heard for ALIVE_S (24 h; then `ended_by` is "timeout")
// Rows older than RETENTION_S (30 days) are dropped. Pure and file-backed like ai-usage.ts; no secret is stored: ids, hosts, names and times only.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ACTIVE_S = 300;
export const ALIVE_S = 24 * 3600;
export const RUNNING_S = 3600;
export const RETENTION_S = 30 * 86_400;
export const MAX_SESSIONS = 2000;
export const MAX_SUBAGENTS = 300;
export type SessionState = "active" | "idle" | "history";
export type Kind = "session" | "external";

interface Common { first_seen: number; last_activity: number; ended: boolean; ended_at?: number | null; status?: string | null; name?: string | null; model?: string | null; tool?: string | null }
export interface SubRec extends Common { agent_id: string; agent_type: string | null; repo: string | null; host: string | null; reconciled?: boolean }
export interface SessionRec extends Common { session_id: string; agent: string; host: string | null; repo: string | null; ended_by: "poster" | null; kind?: Kind; subagents?: Record<string, SubRec> }
export interface SessionStore { sessions: Record<string, SessionRec> }

export function emptySessions(): SessionStore { return { sessions: {} }; }

/** The beacon fields this store reads from a validated sample (ai-usage.ts ClaudeSample). */
export interface SessionSample { source: string; host?: string; session_id?: string; agent?: string; repo?: string; ended?: boolean; observed_at: number;
  kind?: "session" | "subagent" | "external"; agent_id?: string; agent_type?: string; name?: string; model?: string; status?: string; tool?: string; started_at?: number; running_agents?: string[] }

const key = (s: SessionSample) => s.session_id ?? (s.host ? `host:${s.host}` : "");

/** The newest `max` entries by last activity, none older than the retention. */
function bounded<T extends Common>(m: Record<string, T>, max: number, now: number): Record<string, T> {
  const keep = Object.entries(m).filter(([, r]) => now - r.last_activity <= RETENTION_S).sort((a, b) => b[1].last_activity - a[1].last_activity).slice(0, max);
  return keep.length === Object.keys(m).length ? m : Object.fromEntries(keep);
}

/**
 * Fold one sample into a row. Posts are sent detached, so they can arrive out of order: an older one never rewinds a newer one, and an ended row is only
 * reopened by a start (status "started") that is later than its end, which is what a resumed session or subagent sends.
 */
function touch<T extends Common>(r: T, s: SessionSample): T {
  const n: T = { ...r };
  const newest = s.observed_at >= r.last_activity;
  if (n.ended && s.ended !== true && s.status === "started" && s.observed_at > (n.ended_at ?? n.last_activity)) { n.ended = false; n.ended_at = null; }
  n.first_seen = Math.min(r.first_seen, s.started_at ?? r.first_seen);
  n.last_activity = Math.max(r.last_activity, s.observed_at);
  if (s.name) n.name = s.name;
  if (s.model) n.model = s.model;
  if (newest && s.tool) n.tool = s.tool;
  if (s.ended === true) { n.ended = true; n.ended_at = s.observed_at; n.status = s.status ?? "ended"; }
  else if (newest && s.status && !n.ended) n.status = s.status;
  return n;
}

/** Fold one beacon sample in. A sample with neither a session id nor a host names no session and is ignored. */
export function applySession(store: SessionStore, s: SessionSample): SessionStore {
  const k = key(s);
  if (!k) return store;
  const agent = s.agent || "claude";
  const fresh = (): SessionRec => ({ session_id: k, agent, host: s.host ?? null, repo: s.repo ?? null, first_seen: s.started_at ?? s.observed_at, last_activity: s.observed_at, ended: false, ended_by: null });
  const prev = store.sessions[k];
  let rec: SessionRec;
  if (s.kind === "subagent" && s.agent_id) {
    const p = prev ?? fresh();
    const subs = p.subagents ?? {};
    const sub = subs[s.agent_id] ?? { agent_id: s.agent_id, agent_type: null, repo: null, host: null, first_seen: s.started_at ?? s.observed_at, last_activity: s.observed_at, ended: false };
    // a row closed only because the registry did not list it (below) is reopened by anything it says later
    const open = sub.reconciled && sub.ended && s.ended !== true && s.observed_at > (sub.ended_at ?? sub.last_activity) ? { ...sub, ended: false, ended_at: null, reconciled: false } : sub;
    const next = { ...touch<SubRec>(open, s), agent_type: s.agent_type ?? sub.agent_type, repo: s.repo ?? sub.repo, host: s.host ?? sub.host };
    // a working subagent is its session working: the parent's activity moves, nothing else of the parent does
    rec = { ...p, last_activity: Math.max(p.last_activity, s.observed_at), subagents: bounded({ ...subs, [s.agent_id]: next }, MAX_SUBAGENTS, s.observed_at) };
  } else {
    const p = prev ?? fresh();
    rec = { ...touch<SessionRec>(p, s), host: s.host ?? p.host, repo: s.repo ?? p.repo, agent: s.agent ? agent : p.agent };
    if (s.kind) rec.kind = s.kind === "external" ? "external" : "session";
    rec.ended_by = rec.ended ? "poster" : null;
    // #2435 the session's Stop lists the subagents still in flight: any other running row lost its stop. A waiting one is not listed and stays.
    if (s.running_agents && rec.subagents) rec.subagents = Object.fromEntries(Object.entries(rec.subagents).map(([id, a]) => [id,
      a.ended || a.status === "waiting" || a.last_activity > s.observed_at || s.running_agents!.includes(id) ? a : { ...a, ended: true, ended_at: s.observed_at, status: "completed", reconciled: true }]));
    if (s.ended === true && rec.subagents) rec.subagents = Object.fromEntries(Object.entries(rec.subagents).map(([id, a]) => [id, a.ended ? a : { ...a, ended: true, ended_at: s.observed_at, status: "session_ended" }]));
  }
  return { sessions: bounded({ ...store.sessions, [k]: rec }, MAX_SESSIONS, s.observed_at) };
}

export function stateOf(r: { ended: boolean; last_activity: number }, now: number): SessionState {
  if (r.ended || now - r.last_activity > ALIVE_S) return "history";
  return now - r.last_activity < ACTIVE_S ? "active" : "idle";
}

/** A subagent runs from its start to its stop: quiet (a long command, a CI wait) is not idle until RUNNING_S. */
export function subStateOf(r: { ended: boolean; last_activity: number }, now: number): SessionState {
  const s = stateOf(r, now);
  return s === "idle" && now - r.last_activity < RUNNING_S ? "active" : s;
}

const STATES: SessionState[] = ["active", "idle", "history"];
const tally = (rows: { state: SessionState }[]) => ({ active: rows.filter((x) => x.state === "active").length, idle: rows.filter((x) => x.state === "idle").length, history: rows.filter((x) => x.state === "history").length });

/** The derived fields of a row: its state, whether it is over, its age. */
function derived(r: Common, now: number, state: SessionState = stateOf(r, now)) {
  return { first_seen: r.first_seen, started_at: r.first_seen, last_activity: r.last_activity, age_s: Math.max(0, now - r.last_activity), state, ended: state === "history",
    ended_at: r.ended_at ?? null, status: r.status ?? null, name: r.name ?? null, model: r.model ?? null, tool: r.tool ?? null };
}

/** GET /agents/sessions: every session, newest activity first, each with its subagents nested; `ended` is true for a poster-ended row and for a timed-out one. */
export function sessionsView(st: SessionStore, now: number, only?: string) {
  const all = Object.values(st.sessions).filter((r) => now - r.last_activity <= RETENTION_S).map((r) => {
    const subagents = Object.values(r.subagents ?? {}).filter((a) => now - a.last_activity <= RETENTION_S)
      .map((a) => ({ agent_id: a.agent_id, parent_session_id: r.session_id, agent_type: a.agent_type, repo: a.repo, host: a.host, ...derived(a, now, subStateOf(a, now)) }))
      .sort((a, b) => b.last_activity - a.last_activity);
    const own = stateOf(r, now);
    const d = derived(r, now, own === "idle" && subagents.some((a) => a.state === "active") ? "active" : own);
    return { session_id: r.session_id, kind: r.kind ?? "session", agent: r.agent, host: r.host, repo: r.repo, ...d, ended_by: r.ended ? "poster" : d.state === "history" ? "timeout" : null,
      subagent_count: subagents.length, subagents };
  }).sort((a, b) => b.last_activity - a.last_activity);
  const sessions = only && STATES.includes(only as SessionState) ? all.filter((x) => x.state === only || x.subagents.some((a) => a.state === only)) : all;
  return { generated_at: now, active_s: ACTIVE_S, alive_s: ALIVE_S, retention_s: RETENTION_S, counts: tally(all), subagent_counts: tally(all.flatMap((x) => x.subagents)), sessions };
}

export function loadSessions(dir: string): SessionStore {
  try { return { ...emptySessions(), ...JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8")) }; } catch { return emptySessions(); }
}
export function saveSessions(dir: string, st: SessionStore): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = join(dir, "sessions.json.tmp");
  writeFileSync(tmp, JSON.stringify(st));
  renameSync(tmp, join(dir, "sessions.json"));
}
