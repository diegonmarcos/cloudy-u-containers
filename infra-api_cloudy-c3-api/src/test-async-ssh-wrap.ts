// #2152 the poller's async SSH runs every command under `bash -c` (the VMs' login shell is fish, which rejects `$(...)` after `&&`).
// Usage: node test-async-ssh-wrap.ts   (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { remoteShellWrap } from "./code/shared/libs/shell-quote.ts";

const src = readFileSync(new URL("./code/shared/libs/async-ssh.ts", import.meta.url), "utf8");
assert.match(src, /alias, remoteShellWrap\(command\)/, "sshExecAsync passes the wrapped command, not the raw one");
assert.doesNotMatch(src, /alias, command,/, "no raw command goes to ssh");
const w = remoteShellWrap("echo '===PS===' && (docker ps -aq | xargs -r docker inspect || true)");
assert.match(w, /^exec bash -c /, "the body runs under bash");
console.log("PASS test-async-ssh-wrap");
