// #2219 CONTRACT of GET /agents/sessions (Cloud C3 Stores > Agents): what the usage beacon's samples become, and the exact response shape the app parses.
// Usage: node test-ai-sessions.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySession, emptySessions, loadSessions, saveSessions, sessionsView, stateOf, ACTIVE_S, ALIVE_S, MAX_SESSIONS } from "./code/shared/libs/ai-sessions.ts";
import { validateClaudeBody } from "./code/shared/libs/ai-usage.ts";
import { isAllowed } from "./code/shared/libs/auth-decision.ts";

const NOW = 1_790_000_000;
const ok = (b: unknown) => { const r = validateClaudeBody(b, NOW); assert.ok(r.ok, JSON.stringify(r)); return r.ok ? r.sample : (null as never); };
const w = { used_percentage: 10, resets_at: NOW + 3600 };

// ── the beacon body: agent / repo / ended are validated, unknown values rejected ──
assert.equal(ok({ source: "statusline", five_hour: w, session_id: "s1", agent: "goose", repo: "cloudy-u-android" }).agent, "goose");
assert.equal(ok({ source: "cloud-hook", session_id: "s1", ended: true }).ended, true, "an ended-only body is a valid beacon");
for (const [b, re] of [[{ source: "s", five_hour: w, agent: "gpt" }, /agent/], [{ source: "s", five_hour: w, repo: 5 }, /repo/], [{ source: "s", five_hour: w, ended: "yes" }, /ended/]] as const) {
  const r = validateClaudeBody(b, NOW); assert.ok(!r.ok); assert.match(JSON.stringify(r.ok ? [] : r.errors), re);
}
assert.ok(!validateClaudeBody({ source: "s" }, NOW).ok, "a body with nothing to record is still rejected");
// a pure heartbeat (what the hook sends: source, host, session_id, agent, repo, observed_at; no usage) is accepted and keeps its session fields
const hb = ok({ source: "hook", host: "laptop", session_id: "h1", agent: "claude", repo: "cloudy-u-android", observed_at: NOW - 5 });
assert.equal(hb.five_hour, undefined); assert.equal(hb.session_id, "h1"); assert.equal(hb.repo, "cloudy-u-android");
assert.ok(!validateClaudeBody({ source: "hook", session_id: "h1" }, NOW).ok, "a session id without an agent and without usage is still nothing to record");
// the route: a heartbeat records the session and never the usage store; a usage sample still does
const routeSrc = readFileSync(new URL("./code/api/routes/aiUsage.ts", import.meta.url), "utf8");
assert.match(routeSrc, /if \(v\.sample\.five_hour \|\| v\.sample\.seven_day \|\| v\.sample\.rate_limited\) saveStore\(DIR, applySample\(loadStore\(DIR\), v\.sample\)\)/);
assert.ok(!/v\.sample\.ended \|\|/.test(routeSrc), "an ended-only sample is not special-cased into the usage store");
const beat = sessionsView(applySession(emptySessions(), hb), NOW);
assert.equal(beat.sessions[0].state, "active", "a live heartbeat shows up as Active");
assert.equal(beat.sessions[0].repo, "cloudy-u-android");

// ── the three states, by age and by the poster's word ──
let st = emptySessions();
st = applySession(st, ok({ source: "statusline", five_hour: w, session_id: "a", host: "laptop", repo: "r1", observed_at: NOW - 30 }));
st = applySession(st, ok({ source: "statusline", five_hour: w, session_id: "b", agent: "hermes", observed_at: NOW - ACTIVE_S - 60 }));
st = applySession(st, ok({ source: "statusline", five_hour: w, session_id: "c", agent: "claude", observed_at: NOW - ALIVE_S - 60 }));
st = applySession(st, ok({ source: "statusline", five_hour: w, session_id: "d", observed_at: NOW - 10 }));
st = applySession(st, ok({ source: "cloud-hook", session_id: "d", ended: true, observed_at: NOW - 5 }));
const by = Object.fromEntries(sessionsView(st, NOW).sessions.map((s) => [s.session_id, s]));
assert.equal(by.a.state, "active"); assert.equal(by.a.ended, false);
assert.equal(by.b.state, "idle", "alive but quiet"); assert.equal(by.b.agent, "hermes"); assert.equal(by.b.ended, false);
assert.equal(by.c.state, "history", "nothing heard for the alive window"); assert.equal(by.c.ended, true); assert.equal(by.c.ended_by, "timeout");
assert.equal(by.d.state, "history", "the poster ended it, however fresh"); assert.equal(by.d.ended_by, "poster");
assert.equal(stateOf(st.sessions.a, NOW + ACTIVE_S + 1), "idle");

// ── the response shape the app parses (field names are the contract) ──
const v = sessionsView(st, NOW);
assert.deepEqual(Object.keys(v).sort(), ["active_s", "alive_s", "counts", "generated_at", "sessions"]);
assert.deepEqual(Object.keys(v.sessions[0]).sort(), ["age_s", "agent", "ended", "ended_by", "first_seen", "host", "last_activity", "repo", "session_id", "state"]);
assert.deepEqual(v.counts, { active: 1, idle: 1, history: 2 });
assert.deepEqual(v.sessions.map((s) => s.session_id), ["d", "a", "b", "c"], "newest activity first");
assert.deepEqual(sessionsView(st, NOW, "idle").sessions.map((s) => s.session_id), ["b"], "the state filter");
assert.equal(sessionsView(st, NOW, "nonsense").sessions.length, 4, "an unknown filter lists everything");

// ── a session later heard again keeps its first_seen and takes the newest activity; an older sample never rewinds it ──
st = applySession(st, ok({ source: "statusline", five_hour: w, session_id: "a", observed_at: NOW - 10, repo: "r2" }));
st = applySession(st, ok({ source: "statusline", five_hour: w, session_id: "a", observed_at: NOW - 900 }));
assert.equal(st.sessions.a.first_seen, NOW - 30); assert.equal(st.sessions.a.last_activity, NOW - 10); assert.equal(st.sessions.a.repo, "r2");
// a sample with no session id is keyed by its host, one with neither names no session
assert.deepEqual(Object.keys(applySession(emptySessions(), ok({ source: "s", five_hour: w, host: "phone" })).sessions), ["host:phone"]);
assert.deepEqual(applySession(emptySessions(), ok({ source: "s", five_hour: w })), emptySessions());
// the store is bounded
let big = emptySessions();
for (let i = 0; i < MAX_SESSIONS + 20; i++) big = applySession(big, ok({ source: "s", five_hour: w, session_id: `x${i}`, observed_at: NOW - 80_000 + i }));
assert.equal(Object.keys(big.sessions).length, MAX_SESSIONS);

// ── persistence ──
const dir = mkdtempSync(join(tmpdir(), "ais-"));
saveSessions(dir, st); assert.deepEqual(loadSessions(dir), st); rmSync(dir, { recursive: true });
assert.deepEqual(loadSessions(join(dir, "missing")), emptySessions());

// ── auth: no credential, off the mesh -> refused; a bearer verified by Caddy passes ──
assert.equal(isAllowed("/agents/sessions", "203.0.113.9", {}), false);
assert.equal(isAllowed("/agents/sessions", "203.0.113.9", { "x-auth-user": "ft_token" }), true);

// ── the route is declared: registered with GET, in the route file, and posts feed the store ──
const route = readFileSync(new URL("./code/api/routes/aiUsage.ts", import.meta.url), "utf8");
assert.match(route, /app\.get\("\/agents\/sessions"/);
assert.match(route, /applySession\(loadSessions\(DIR\), v\.sample\)/);
console.log("PASS test-ai-sessions");
