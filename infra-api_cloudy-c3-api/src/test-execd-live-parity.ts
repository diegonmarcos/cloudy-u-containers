// #1875 live parity of the shadow: the REAL c3-execd binary (built by the wrapper) and the REAL shadow hook (execd-shadow.ts),
// over one throwaway sshd. Each read-only command the shadow replays runs twice, the legacy way (the `ssh` argv ssh.ts builds,
// with the bash wrap) and through the sidecar, and the hook compares the outcomes exactly as it does in production, printing
// the same [execd-shadow] MATCH / MISMATCH lines. The run ends with the count and fails on any MISMATCH or ERROR.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { sshArgv } from "./code/shared/libs/ssh-argv.ts";
import { remoteShellWrap } from "./code/shared/libs/shell-quote.ts";
import { isShadowSafe, shadowStats, shadowSsh, type ShadowResult } from "./code/shared/libs/execd-shadow.ts";

const alias = "testvm";
const commands = [
  "echo ok", "hostname", "uptime", "docker info", "docker version", "docker ps", "docker ps -a",
  'docker ps --format "{{.Names}}"', 'docker ps -a --format "{{.ID}} {{.Image}}"',
  "docker inspect no-such-container", 'docker inspect --format "{{.State.Status}}" no-such-container',
];
for (const c of commands) assert.ok(isShadowSafe(c), `the live set must be replayable commands: ${c}`);

function legacy(command: string): ShadowResult {
  const r = spawnSync("ssh", sshArgv(alias, remoteShellWrap(command), 10), { encoding: "utf-8", timeout: 30_000 });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1, ok: r.status === 0, timedOut };
}

const lines: string[] = [];
for (let round = 0; round < 3; round++) {
  for (const c of commands) {
    await shadowSsh(alias, c, 30_000, legacy(c), { log: (l) => lines.push(l) });
  }
}
for (const l of lines) console.log(l);
const { replayed, match, mismatch, error } = shadowStats;
console.log(`[execd-live-parity] replayed=${replayed} MATCH=${match} MISMATCH=${mismatch} ERROR=${error}`);
assert.equal(replayed, commands.length * 3);
assert.equal(mismatch, 0, "a MISMATCH between the legacy ssh path and the sidecar");
assert.equal(error, 0, "the sidecar did not answer a replay");
assert.equal(match, replayed);
// the hook must be able to fail: a legacy answer that the sidecar cannot reproduce is reported as a MISMATCH
const before = shadowStats.mismatch;
await shadowSsh(alias, "echo ok", 30_000, { stdout: "ok\n", stderr: "", exitCode: 7, ok: false, timedOut: false }, { log: (l) => lines.push(l) });
assert.equal(shadowStats.mismatch, before + 1, "mutation: a differing exit code must be a MISMATCH");
console.log("execd-live-parity: all assertions passed");
