// #2219 Agent sessions for Cloud C3 Stores > Agents (Active | Idle | History): the usage beacon (ai-usage-post.sh, the c3-infra hook) posts to
// POST /ai/usage/claude with a session_id; this store keeps ONE record per session so GET /agents/sessions can say which agents are alive.
//   Active  = last activity within ACTIVE_S (10 min)
//   Idle    = alive but quiet: not ended, last activity within ALIVE_S
//   History = ended: the poster said so (ended=true), or nothing was heard for ALIVE_S (then `ended_by` is "timeout")
// Pure and file-backed like ai-usage.ts; no secret is stored: ids, hosts, a repo name and times only.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ACTIVE_S = 600;
export const ALIVE_S = 6 * 3600;
export const MAX_SESSIONS = 500;
export const AGENTS = ["claude", "goose", "hermes"] as const;
export type Agent = typeof AGENTS[number];
export type SessionState = "active" | "idle" | "history";

export interface SessionRec { session_id: string; agent: Agent; host: string | null; repo: string | null; first_seen: number; last_activity: number; ended: boolean; ended_by: "poster" | null }
export interface SessionStore { sessions: Record<string, SessionRec> }

export function emptySessions(): SessionStore { return { sessions: {} }; }

/** The beacon fields this store reads from a validated sample (ai-usage.ts ClaudeSample plus the optional agent / repo / ended). */
export interface SessionSample { source: string; host?: string; session_id?: string; agent?: string; repo?: string; ended?: boolean; observed_at: number }

const key = (s: SessionSample) => s.session_id ?? (s.host ? `host:${s.host}` : "");

/** Fold one beacon sample in. A sample with neither a session id nor a host names no session and is ignored. A later sample of an ended session reopens nothing: ended stays. */
export function applySession(store: SessionStore, s: SessionSample): SessionStore {
  const k = key(s);
  if (!k) return store;
  const agent: Agent = (AGENTS as readonly string[]).includes(s.agent ?? "") ? (s.agent as Agent) : "claude";
  const prev = store.sessions[k];
  const rec: SessionRec = prev
    ? { ...prev, last_activity: Math.max(prev.last_activity, s.observed_at), host: s.host ?? prev.host, repo: s.repo ?? prev.repo, agent: s.agent ? agent : prev.agent }
    : { session_id: k, agent, host: s.host ?? null, repo: s.repo ?? null, first_seen: s.observed_at, last_activity: s.observed_at, ended: false, ended_by: null };
  if (s.ended === true) { rec.ended = true; rec.ended_by = "poster"; }
  const sessions = { ...store.sessions, [k]: rec };
  const keys = Object.keys(sessions);
  if (keys.length > MAX_SESSIONS) {
    keys.sort((a, b) => sessions[a].last_activity - sessions[b].last_activity).slice(0, keys.length - MAX_SESSIONS).forEach((x) => delete sessions[x]);
  }
  return { sessions };
}

export function stateOf(r: SessionRec, now: number): SessionState {
  if (r.ended || now - r.last_activity > ALIVE_S) return "history";
  return now - r.last_activity <= ACTIVE_S ? "active" : "idle";
}

/** GET /agents/sessions: every session, newest activity first, with its derived state; `ended` is true for a poster-ended session and for a timed-out one. */
export function sessionsView(st: SessionStore, now: number, only?: string) {
  const all = Object.values(st.sessions).map((r) => {
    const state = stateOf(r, now);
    return { session_id: r.session_id, agent: r.agent, host: r.host, repo: r.repo, first_seen: r.first_seen, last_activity: r.last_activity, age_s: Math.max(0, now - r.last_activity),
      state, ended: state === "history", ended_by: r.ended ? "poster" : state === "history" ? "timeout" : null };
  }).sort((a, b) => b.last_activity - a.last_activity);
  const sessions = only && ["active", "idle", "history"].includes(only) ? all.filter((x) => x.state === only) : all;
  return { generated_at: now, active_s: ACTIVE_S, alive_s: ALIVE_S, counts: { active: all.filter((x) => x.state === "active").length, idle: all.filter((x) => x.state === "idle").length, history: all.filter((x) => x.state === "history").length }, sessions };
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
