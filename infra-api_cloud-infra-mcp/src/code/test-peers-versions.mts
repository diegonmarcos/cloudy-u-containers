// #2309 version preflight + #2310 gateway-down answer. No network, no phone: the fetcher and `ssh` are stubs.
// Run: node --experimental-strip-types --no-warnings test-peers-versions.mts
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HISTORY, line, parseInstalled, published, verdict } from "./mcp/peers/versions.ts";

let n = 0;
const t = async (name: string, fn: () => Promise<void> | void) => { await fn(); n++; console.log(`ok - ${name}`); };

await t("installed is read from an app's info, the SuperApp's and the mesh meta", () => {
  assert.deepEqual(parseInstalled('{"versionName":"0.3.5 (sha-a)","versionCode":3000005}'), { name: "0.3.5 (sha-a)", code: 3000005 });
  assert.deepEqual(parseInstalled('{"version":"0.1.7","vc":3000007}'), { name: "0.1.7", code: 3000007 });
  assert.deepEqual(parseInstalled('{"version":"0.1.7"}'), { name: "0.1.7", code: null });
  assert.equal(parseInstalled("unauthorized"), null);
});

await t("STALE BUILD by code, or by name when a side has no code; both versions are named", () => {
  const pub = { name: "0.3.30869691", code: 33869691 };
  assert.equal(verdict({ name: "0.3.30482375", code: 33482375 }, pub), "STALE BUILD");
  assert.equal(verdict({ name: "0.3.30482375 (sha-x)", code: null }, pub), "STALE BUILD");
  assert.equal(verdict({ name: "0.3.30869691", code: null }, pub), "CURRENT");
  assert.equal(verdict({ name: "0.3.30999999", code: null }, pub), "CURRENT");
  assert.equal(verdict(null, pub), "UNKNOWN");
  assert.equal(verdict({ name: "upstream", code: null }, pub), "UNKNOWN");
  assert.match(line("c3-webserver", { name: "0.3.30482375", code: 33482375 }, pub), /^STALE BUILD: c3-webserver installed 0\.3\.30482375 \(33482375\), published 0\.3\.30869691 \(33869691\)$/);
});

await t("published falls back to the log when the newest run published nothing", async () => {
  const files: Record<string, string> = {
    [`${HISTORY}/index.json`]: JSON.stringify({ apps: { x: { years: ["2026"], latest: { version_code: null } } } }),
    [`${HISTORY}/apps/x/2026.jsonl`]: '{"version_code":7,"version_name":"0.1.7"}\n{"version_code":null}\n',
  };
  assert.deepEqual(await published("x", async (u) => files[u]), { name: "0.1.7", code: 7 });
  assert.equal(await published("nope", async (u) => files[u]), null);
});

const dir = mkdtempSync(join(tmpdir(), "gateway-down-"));
writeFileSync(join(dir, "ssh"), "#!/bin/sh\ncat >/dev/null\necho __C3_GATEWAY_DOWN__\n");
chmodSync(join(dir, "ssh"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.SUPERAPP_PHONES = "samsung-a37";
const { PORT_DEVCONTROL, get, onPhone } = await import("./mcp/peers/device.ts");

await t("a gateway that does not listen is answered by name, not as an empty reply", async () => {
  await assert.rejects(onPhone("samsung-a37", () => get(PORT_DEVCONTROL, "adb/status"), { sshOnly: true }), /SuperApp debug gateway down \(no answer since this server started\) on samsung-a37/);
});

console.log(`${n} phone version tests passed`);
