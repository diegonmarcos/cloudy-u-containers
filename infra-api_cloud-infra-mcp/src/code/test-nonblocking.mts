// #2427: one slow call must not freeze the server, a repeated idempotency key must not act twice, and two clients must
// not share a JSON-RPC id space. No npm dependencies (node type stripping).
// Run: node --experimental-strip-types test-nonblocking.mts
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { once, KEY_META, WINDOW_MS } from "./mcp/idempotency.ts";

let n = 0;
const t = async (name: string, fn: () => unknown) => { await fn(); n++; console.log(`ok - ${name}`); };
const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const extra = (k: string) => ({ _meta: { [KEY_META]: k } });

await t("a repeated key gets the first result and acts once, also while the first call runs", async () => {
  let acts = 0;
  const run = () => Promise.resolve(++acts);
  const [a, b] = await Promise.all([once("w", extra("k1"), run), once("w", extra("k1"), run)]);
  assert.deepEqual([a, b, acts], [1, 1, 1]);
  assert.equal(await once("w", extra("k2"), run), 2);
  assert.equal(await once("other", extra("k1"), run), 3);
  assert.equal(await once("w", {}, run), 4);
  assert.equal(await once("w", undefined, run), 5);
});

await t("a failed call is forgotten and an old key expires", async () => {
  let acts = 0;
  await assert.rejects(once("f", extra("k"), () => Promise.reject(new Error("x"))));
  assert.equal(once("f", extra("k"), () => ++acts), 1);
  assert.equal(once("f", extra("k"), () => ++acts, Date.now() + WINDOW_MS + 1), 2);
});

// A synchronous SSH call (spawnSync) blocks every other request of the server.
const blocking = (src: string) => src.split("\n").filter((l) => /(?<![\w.])(sshExec|checkVmReachableSync)\s*\(/.test(l) && !l.trim().startsWith("//"));
await t("no tool of this server calls the synchronous sshExec", () => {
  const dir = new URL("./mcp/tools/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) assert.deepEqual(blocking(read(`./mcp/tools/${f}`)), [], f);
  assert.equal(blocking("const r = sshExec(vmId, cmd);").length, 1, "mutant: a sync call must be seen");
  assert.equal(blocking("const r = await sshExecAsync(vmId, cmd);").length, 0);
});

const stateless = (src: string) => /sessionIdGenerator:\s*undefined/.test(src) && !/sessionIdGenerator:\s*\(/.test(src);
await t("every request has its own transport: no shared session", () => {
  const src = read("./mcp/http.ts");
  assert.ok(stateless(src));
  assert.ok(!stateless(src.replace("sessionIdGenerator: undefined", "sessionIdGenerator: () => SESSION_ID")), "mutant");
});

await t("every registered tool is behind the idempotency guard", () => {
  assert.match(read("./mcp/registry.ts"), /handler: guarded \}/);
});
console.log(`${n} checks passed`);
