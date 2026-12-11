// #2082 C1 guard: the Telegram forum chat id of the C3 Bot group is declared ONCE, in
// user-comm_chat-mattermost/build.json#chat_groups. Every other file reads it from there (env / MM_CHAT_GROUPS /
// the bridge's /c3/publish routing). A second copy is a second source of truth and fails this guard.
// Usage: node test-chat-id-literal.mjs [repo-root]   (default: the repo containing this file)
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ID = "-100" + "6028612484"; // split so this file is not itself a copy
const ALLOWED = new Set(["user-comm_chat-mattermost/build.json"]);
// Generated renders of that declaration (render-dist output carries the MM_CHAT_GROUPS env verbatim; never edited by hand).
const DERIVED = [
  "user-comm_chat-mattermost/dist/",
  // Owner documentation mirrored from 0_claude-sot (git-repos-master) by deploy-all.sh: the rule text names the forum chat.
  // The source lives in the other repo, so this copy cannot be fixed here; exact paths only, never a directory.
  ".claude/skills/c3-infra/rules/relay-inbox.md",
  "_dotfiles/apps/src/claude/skills/c3-infra/rules/relay-inbox.md",
  "_dotfiles/apps/dist/dotfiles/claude/skills/c3-infra/rules/relay-inbox.md",
];

export function offenders(files, read) {
  return files.filter((f) => !ALLOWED.has(f) && !DERIVED.some((d) => f === d || (d.endsWith("/") && f.startsWith(d)))).filter((f) => { try { return read(f).includes(ID); } catch { return false; } });
}

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.argv[2] ?? join(here, "..", "..", ".."));
const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 1 << 28 })
  .toString().split("\0").filter(Boolean);
const bad = offenders(files, (f) => {
  if (lstatSync(join(root, f)).isSymbolicLink()) return ""; // src/build.json -> ../build.json is the same file
  return readFileSync(join(root, f), "utf8");
});
let fail = 0;
if (bad.length) { fail++; console.error(`FAIL the forum chat id literal appears outside the declaration: ${bad.join(", ")}`); }
else console.log(`PASS the forum chat id literal appears only in the declaration (${files.length} files scanned)`);
if (![...ALLOWED].every((f) => files.includes(f))) { fail++; console.error("FAIL the declaration file is missing"); }
else if (!readFileSync(join(root, [...ALLOWED][0]), "utf8").includes(ID)) { fail++; console.error("FAIL the declaration no longer contains the chat id"); }
// planted defect: a stray copy must be reported
const planted = offenders(["x/a.ts", "user-comm_chat-mattermost/build.json"], (f) => (f === "x/a.ts" ? `const c = "${ID}";` : ID));
if (planted.join() !== "x/a.ts") { fail++; console.error("FAIL planted stray literal was not caught"); } else console.log("PASS planted stray literal is caught");
process.exit(fail ? 1 : 0);
