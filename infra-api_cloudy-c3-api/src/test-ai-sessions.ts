// #2219 CONTRACT of GET /agents/sessions (Cloud C3 Stores > Agents): what the usage beacon's samples become, and the exact response shape the app parses.
// Usage: node test-ai-sessions.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySession, emptySessions, loadSessions, saveSessions, sessionsView, stateOf, ACTIVE_S, ALIVE_S, RUNNING_S, MAX_SESSIONS, MAX_SUBAGENTS, RETENTION_S } from "./code/shared/libs/ai-sessions.ts";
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
st = applySession(st, { source: "statusline", session_id: "c", agent: "claude", observed_at: NOW - ALIVE_S - 60 });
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
assert.deepEqual(Object.keys(v).sort(), ["active_s", "alive_s", "counts", "generated_at", "retention_s", "sessions", "subagent_counts"]);
assert.deepEqual(Object.keys(v.sessions[0]).sort(), ["age_s", "agent", "ended", "ended_at", "ended_by", "first_seen", "host", "kind", "last_activity", "model", "name", "repo", "session_id", "started_at", "state", "status", "subagent_count", "subagents", "tool"]);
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

// ── #2330 payload v2: sessions with nested subagents ──
const v2 = (o: object) => ok({ source: "hook", schema: 2, kind: "session", session_id: "p", agent: "claude", ...o });
const sub = (id: string, o: object) => v2({ kind: "subagent", parent_session_id: "p", agent_id: id, agent_type: "Explore", ...o });
for (const [b, re] of [[{ kind: "robot" }, /kind/], [{ kind: "subagent" }, /agent_id/], [{ agent_type: "x".repeat(97) }, /agent_type/], [{ session_id: undefined }, /session_id/], [{ agent: "a b" }, /agent/]] as const) {
  const r = validateClaudeBody({ source: "hook", schema: 2, kind: "session", session_id: "p", agent: "claude", ...b }, NOW); assert.ok(!r.ok); assert.match(JSON.stringify(r.ok ? [] : r.errors), re);
}
assert.ok(!("prompt" in v2({ prompt: "x", tool_input: "y", tool_response: "z" })) && !("tool_input" in v2({ tool_input: "y" })), "unknown keys never reach the store");
assert.equal(v2({ kind: "external", agent: "openclaw" }).agent, "openclaw", "schema 2 takes any agent name");
let t = applySession(emptySessions(), v2({ status: "started", observed_at: NOW - 5000, started_at: NOW - 5000, repo: "r" }));
t = applySession(t, sub("a1", { status: "started", observed_at: NOW - 900, started_at: NOW - 900 }));
t = applySession(t, sub("a2", { status: "started", observed_at: NOW - RUNNING_S - 100, started_at: NOW - RUNNING_S - 100 }));
t = applySession(t, sub("a1", { status: "working", tool: "Bash", observed_at: NOW - 20, model: "m1" }));
let pv = sessionsView(t, NOW).sessions[0];
assert.equal(pv.state, "active", "a working subagent keeps its session active"); assert.equal(pv.status, "started", "and changes nothing else of it");
assert.equal(pv.subagent_count, 2);
assert.deepEqual(pv.subagents.map((a) => [a.agent_id, a.state, a.status, a.tool, a.parent_session_id]), [["a1", "active", "working", "Bash", "p"], ["a2", "idle", "started", null, "p"]]);
assert.equal(pv.subagents[0].started_at, NOW - 900); assert.equal(pv.subagents[0].agent_type, "Explore"); assert.equal(pv.subagents[0].model, "m1");
assert.deepEqual(sessionsView(t, NOW).subagent_counts, { active: 1, idle: 1, history: 0 });
assert.equal(sessionsView(t, NOW, "idle").sessions.length, 1, "a state filter keeps the session of a subagent in that state");
assert.equal(stateOf({ ended: false, last_activity: NOW - ACTIVE_S }, NOW), "idle"); assert.equal(stateOf({ ended: false, last_activity: NOW - ACTIVE_S + 1 }, NOW), "active");
// SubagentStop ends it; a late start or activity of before the stop does not reopen; a later start (resume) does
t = applySession(t, sub("a1", { status: "completed", ended: true, observed_at: NOW - 10 }));
assert.equal(t.sessions.p.ended, false, "a subagent's end is not its session's end");
t = applySession(t, sub("a1", { status: "started", observed_at: NOW - 15 }));
t = applySession(t, sub("a1", { status: "working", observed_at: NOW - 5 }));
assert.deepEqual([t.sessions.p.subagents!.a1.ended, t.sessions.p.subagents!.a1.status], [true, "completed"]);
t = applySession(t, sub("a1", { status: "started", observed_at: NOW - 2 }));
assert.equal(t.sessions.p.subagents!.a1.ended, false, "resumed");
// SessionEnd ends the running subagents with it; a resumed session reopens
t = applySession(t, v2({ status: "ended", ended: true, observed_at: NOW - 1 }));
pv = sessionsView(t, NOW).sessions[0];
assert.deepEqual([pv.state, ...pv.subagents.map((a) => a.state + ":" + a.status)], ["history", "history:session_ended", "history:session_ended"]);
t = applySession(t, v2({ status: "started", observed_at: NOW }));
assert.equal(sessionsView(t, NOW).sessions[0].state, "active");
// bounds and retention
for (let i = 0; i < MAX_SUBAGENTS + 5; i++) t = applySession(t, sub(`n${i}`, { observed_at: NOW }));
assert.equal(Object.keys(t.sessions.p.subagents!).length, MAX_SUBAGENTS);
assert.equal(sessionsView(t, NOW + RETENTION_S + 1).sessions.length, 0, "dropped after 30 days");
assert.deepEqual(Object.keys(applySession(t, { source: "hook", session_id: "later", observed_at: NOW + RETENTION_S + 1 }).sessions), ["later"]);

// ── #2435 a recorded sequence (the fan-out of 2026-12-25, names neutral): the Active set is exactly the subagents still running ──
type Ev = [at: number, event: "start" | "activity" | "waiting" | "stop" | "turn", agent: string, extra?: object];
const RECORDED: Ev[] = [
  // parallel spawns of one type, then activity; names are what each agent's own record says
  [-2400, "start", "sa", { name: "superapp" }], [-2400, "start", "dd", { name: "dedupe" }], [-2399, "start", "dg", { name: "dagu" }],
  [-2398, "start", "eg", { name: "edge" }], [-2397, "start", "mn", { name: "money" }], [-2000, "start", "cm", { name: "camera" }],
  [-1900, "activity", "eg"], [-1500, "activity", "dg"], [-1200, "stop", "dd"], [-700, "waiting", "mn"],
  [-600, "start", "lost", { name: "killed" }], [-500, "activity", "cm"], [-400, "activity", "dg"], [-100, "activity", "sa"],
  [-60, "turn", "", { running_agents: ["sa", "dg", "eg", "cm"] }],
  // eg has said nothing for 1900 s (one long command) and mn waits on its own CI watch for 700 s: both are running
];
const TRUTH = ["camera", "dagu", "edge", "money", "superapp"];
function replay(m: Lib, seq: Ev[], byName = false) {
  let s = m.applySession(m.emptySessions(), v2({ status: "started", observed_at: NOW - 2500, started_at: NOW - 2500 }));
  for (const [at, ev, id, extra] of seq) {
    const base = { observed_at: NOW + at, ...extra };
    const body = ev === "turn" ? v2({ status: "waiting", ...base })
      : sub(byName ? "build" : id, { agent_type: "build", ...base, ...(ev === "start" ? { status: "started", started_at: NOW + at } : ev === "activity" ? { status: "working", tool: "Bash" } : ev === "waiting" ? { status: "waiting" } : { status: "completed", ended: true }) });
    s = m.applySession(s, body);
  }
  return s;
}
const activeNames = (m: Lib, s: ReturnType<Lib["emptySessions"]>) => m.sessionsView(s, NOW).sessions.flatMap((x) => x.subagents.filter((a) => a.state === "active").map((a) => a.name)).sort();
const real = await import("./code/shared/libs/ai-sessions.ts");
assert.deepEqual(activeNames(real, replay(real, RECORDED)), TRUTH);
const after = replay(real, RECORDED);
assert.equal(after.sessions.p.subagents!.mn.status, "waiting", "waiting on its own background command is a running state");
assert.equal(after.sessions.p.subagents!.lost.status, "completed", "the lost stop is closed by the session's registry");
assert.equal(sessionsView(applySession(after, sub("lost", { status: "working", observed_at: NOW - 1 })), NOW).sessions[0].subagents.find((a) => a.agent_id === "lost")!.state, "active", "and reopened by anything it says later");
assert.equal(sessionsView(applySession(after, sub("dd", { status: "working", observed_at: NOW - 1 })), NOW).sessions[0].subagents.find((a) => a.agent_id === "dd")!.state, "history", "a stopped one is not");
assert.equal(sessionsView(replay(real, RECORDED), NOW + RUNNING_S).sessions[0].subagents.filter((a) => a.state === "active").length, 0, "a row nobody hears of for an hour leaves Active");
// the session holding a quiet running subagent is active itself
assert.equal(sessionsView(applySession(applySession(emptySessions(), v2({ status: "waiting", observed_at: NOW - 900 })), sub("q", { status: "started", observed_at: NOW - 900, started_at: NOW - 900 })), NOW).sessions[0].state, "active");
assert.ok(!validateClaudeBody({ source: "hook", schema: 2, kind: "session", session_id: "p", agent: "claude", running_agents: "a" }, NOW).ok);
// mutants: each must change the Active set (or drop a state) of the recorded sequence
// the stop events stand on their own: before (or without) any registry list, the Active set is the truth plus the one whose stop was lost
const NO_TURN = RECORDED.filter(([, e]) => e !== "turn"), UNLISTED = [...TRUTH, "killed"].sort();
assert.deepEqual(activeNames(real, replay(real, NO_TURN)), UNLISTED);
const recorded = (m: Lib) => {
  const s = replay(m, RECORDED); assert.deepEqual(activeNames(m, s), TRUTH); assert.equal(s.sessions.p.subagents!.mn.status, "waiting");
  assert.deepEqual(activeNames(m, replay(m, NO_TURN)), UNLISTED);
};
assert.throws(() => assert.deepEqual(activeNames(real, replay(real, NO_TURN.filter(([, e]) => e !== "stop"))), UNLISTED), "dropping the stop event is caught");
assert.throws(() => assert.deepEqual(activeNames(real, replay(real, RECORDED, true)), TRUTH), "keying by name is caught");
const src = readFileSync(new URL("./code/shared/libs/ai-sessions.ts", import.meta.url), "utf8");
const rdir = mkdtempSync(join(tmpdir(), "air-"));
for (const [i, [from, to]] of ([
  ['s === "idle" && now - r.last_activity < RUNNING_S ? "active" : s', "s"],
  ['if (s.ended === true) { n.ended = true;', 'if (false) { n.ended = true;'],
  ["if (s.running_agents && rec.subagents)", "if (false)"],
  ['a.ended || a.status === "waiting" ||', "a.ended ||"],
  ["const subs = p.subagents ?? {};", "const subs = {} as Record<string, SubRec>;"],
] as [string, string][]).entries()) {
  assert.ok(src.includes(from), `recorded mutant ${i} still applies`);
  const file = join(rdir, `r${i}.ts`); writeFileSync(file, src.replace(from, to));
  const m = (await import(file)) as Lib;
  assert.throws(() => recorded(m), `recorded mutant ${i} (${from}) is caught`);
}
rmSync(rdir, { recursive: true });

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
assert.match(route, /if \(v\.sample\.agent\) saveSessions\(DIR, applySession\(loadSessions\(DIR\), v\.sample\)\)/, "a usage sample that names no agent (the beacon CLI) creates no session");
// ── mutants (#2330): the state and nesting contract, run against broken copies of the store, must fail on each ──
type Lib = typeof import("./code/shared/libs/ai-sessions.ts");
function nesting(m: Lib) {
  const p = (o: object) => ({ source: "hook", session_id: "p", agent: "claude", observed_at: NOW, ...o });
  const a = (o: object) => p({ kind: "subagent", agent_id: "a1", ...o });
  let t = m.applySession(m.emptySessions(), p({ observed_at: NOW - 1000 }));
  t = m.applySession(t, a({ status: "started", observed_at: NOW - 10 }));
  const view = m.sessionsView(t, NOW);
  assert.equal(view.sessions.length, 1, "nested, not a row of its own"); assert.equal(view.sessions[0].subagent_count, 1); assert.equal(view.sessions[0].state, "active"); assert.equal(view.sessions[0].last_activity, NOW - 10, "a working subagent moves its session's activity");
  assert.equal(m.stateOf({ ended: false, last_activity: NOW - 300 }, NOW), "idle"); assert.equal(m.stateOf({ ended: false, last_activity: NOW - 90_000 }, NOW), "history");
  const done = m.applySession(t, a({ ended: true, status: "completed" }));
  assert.deepEqual([done.sessions.p.ended, done.sessions.p.subagents!.a1.ended], [false, true]);
  assert.equal(m.applySession(done, a({ status: "working", observed_at: NOW + 1 })).sessions.p.subagents!.a1.ended, true, "activity does not reopen");
  assert.equal(m.applySession(t, p({ ended: true })).sessions.p.subagents!.a1.ended, true, "the session's end ends its subagents");
  assert.equal(m.sessionsView(t, NOW + 30 * 86_400 + 1).sessions.length, 0);
}
const lib = readFileSync(new URL("./code/shared/libs/ai-sessions.ts", import.meta.url), "utf8");
nesting(await import("./code/shared/libs/ai-sessions.ts"));
const MUTANTS: [string, string][] = [
  ['s.kind === "subagent" && s.agent_id', "false"],
  ["last_activity: Math.max(p.last_activity, s.observed_at), subagents", "subagents"],
  ["ACTIVE_S = 300", "ACTIVE_S = 600"],
  ["ALIVE_S = 24 * 3600", "ALIVE_S = 48 * 3600"],
  ['n.ended && s.ended !== true && s.status === "started"', "n.ended && s.ended !== true"],
  ["s.ended === true && rec.subagents", "false"],
  ["RETENTION_S = 30 * 86_400", "RETENTION_S = 300 * 86_400"],
  ["subagent_count: subagents.length", "subagent_count: 0"],
];
const mdir = mkdtempSync(join(tmpdir(), "aim-"));
for (const [i, [from, to]] of MUTANTS.entries()) {
  assert.ok(lib.includes(from), `mutant ${i} still applies`);
  const file = join(mdir, `m${i}.ts`); writeFileSync(file, lib.replace(from, to));
  const mutant = (await import(file)) as Lib;
  assert.throws(() => nesting(mutant), `mutant ${i} (${from}) is caught`);
}
rmSync(mdir, { recursive: true });
console.log("PASS test-ai-sessions");
