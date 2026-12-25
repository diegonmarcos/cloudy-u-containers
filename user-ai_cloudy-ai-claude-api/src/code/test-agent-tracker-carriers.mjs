// #2330 coverage guard: every dispatched agent carrier publishes to Cloud C3 Stores > Agents. The carriers are read from the declarations (each service whose
// build.json mounts the agent git tree, and each engine _dispatch/fire.sh accepts), so a new one fails here until it is wired.
// Usage: node test-agent-tracker-carriers.mjs   (exit 0 = PASS)
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (p) => readFileSync(join(root, p), "utf8");
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd", "SubagentStart", "SubagentStop", "PostToolUse"];
// service -> the engine it runs
const ENGINES = { "user-ai_cloudy-ai-claude-api": "claude", "user-ai_cloudy-ai-agents-api": "goose", "user-ai_hermes-agent": "hermes" };

const carriers = readdirSync(root).filter((d) => existsSync(join(root, d, "build.json")) && JSON.parse(read(`${d}/build.json`)).agent?.git_tree === true).sort();
const fire = read("_dispatch/fire.sh").match(/Usage: fire\.sh <([a-z|]+)>/)[1].split("|").sort();

/** What is missing from the wiring, given the two files that carry it; empty = every carrier publishes. */
function missing(settings, run, services, engines) {
  const out = [];
  for (const s of services) if (!ENGINES[s]) out.push(`${s} declares an agent and has no tracker wiring named here`);
  for (const e of engines) {
    if (e === "claude") for (const ev of EVENTS) { if (!(settings.hooks?.[ev] ?? []).some((m) => m.hooks.some((h) => h.command === "bash /app/tracker/agent-tracker.sh"))) out.push(`claude ${ev}`); }
    else if (!/bash "\$TRACKER" external "\$ENGINE"/.test(run) || !/\[ "\$ENGINE" = claude \] \|\|/.test(run) || !["started", "working", "ended"].every((s) => run.includes(`track ${s}`))) out.push(`${e} run.sh`);
  }
  return out;
}

const settings = JSON.parse(read("user-ai_cloudy-ai-claude-api/src/code/claude-config/settings.json"));
const run = read("_dispatch/run.sh");
assert.ok(carriers.length >= 3, "the declarations still name the three agent containers");
assert.deepEqual(missing(settings, run, carriers, fire), []);
// the claude image bakes the mirrored tracker and its transport where the hooks call them
for (const f of ["agent-tracker.sh", "ai-usage-post.sh"]) {
  assert.ok(existsSync(join(root, ".claude/hooks/c3", f)), `the mirrored ${f} is in this repo`);
  assert.ok(read("user-ai_cloudy-ai-claude-api/src/flake.nix").includes(`../../.claude/hooks/c3/${f}`), `flake stages ${f}`);
  assert.match(read("user-ai_cloudy-ai-claude-api/src/code/Dockerfile"), new RegExp(`^COPY .*\\b${f.replace(".", "\\.")}\\b.* /app/tracker/$`, "m"), `Dockerfile copies ${f}`);
}

// mutants: each broken wiring must be reported
for (const ev of EVENTS) {
  const m = structuredClone(settings); delete m.hooks[ev];
  assert.ok(missing(m, run, carriers, fire).includes(`claude ${ev}`), `mutant: ${ev} dropped`);
}
for (const [from, to] of [["track started", "true"], ["track ended", "true"], ['external "$ENGINE"', 'external x'], ['[ "$ENGINE" = claude ] ||', "true ||"]])
  assert.ok(missing(settings, run.replaceAll(from, to), carriers, fire).length > 0, `mutant: ${from}`);
assert.ok(missing(settings, run, [...carriers, "user-ai_new-agent"], fire).length > 0, "mutant: a new agent container");
console.log("PASS test-agent-tracker-carriers");
