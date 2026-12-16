// #2110: every phone dial of ONE call (mesh and ssh doors, every phone) shares a single route budget, so an unreachable phone ahead
// in the default order cannot push the call past an MCP client's 60 s. Stubs only: a fake `ssh` first in PATH counts its invocations.
// Run: node --experimental-strip-types --no-warnings test-phone-budget.mts
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "phone-budget-"));
const log = join(dir, "ssh.log");
writeFileSync(join(dir, "ssh"), `#!/bin/sh\ncat >/dev/null\necho x >> "${log}"\necho "ssh: connect: refused" >&2\nexit 255\n`);
chmodSync(join(dir, "ssh"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.SUPERAPP_PHONES = "samsung-a37,samsung-s21-plus";
process.env.SUPERAPP_ROUTE_BUDGET_MS = "300"; // read once at import
const { onPhone, run } = await import("./mcp/peers/device.ts");
const sshCalls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);

let n = 0;
const t = async (name: string, fn: () => Promise<void>) => { await fn(); n++; console.log(`ok - ${name}`); };

await t("inside the budget the doors are dialled (control: the stub ssh is reached)", async () => {
  const before = sshCalls();
  await assert.rejects(onPhone(null, () => run("echo hi")), (e: Error) => { assert.match(e.message, /ssh exited 255/); assert.doesNotMatch(e.message, /budget/); return true; });
  assert.ok(sshCalls() > before, "ssh was dialled");
});

await t("once the shared budget is spent every remaining phone and door is skipped and named, with no further dial", async () => {
  await assert.rejects(onPhone(null, async () => {
    await new Promise((r) => setTimeout(r, 400)); // an earlier dial of the same call used the whole budget
    const before = sshCalls();
    try { return await run("echo hi"); } finally { assert.equal(sshCalls(), before, "no ssh dial after the budget is spent"); }
  }), (e: Error) => {
    assert.match(e.message, /samsung-a37: skipped, the \d+ s route budget is spent/);
    assert.match(e.message, /samsung-s21-plus: skipped, the \d+ s route budget is spent/);
    assert.doesNotMatch(e.message, /ssh exited/);
    return true;
  });
});

await t("the budget is per call: a new call starts a fresh clock", async () => {
  const before = sshCalls();
  await assert.rejects(onPhone(null, () => run("echo hi")), /ssh exited 255/);
  assert.ok(sshCalls() > before);
});

console.log(`${n} phone budget tests passed`);
