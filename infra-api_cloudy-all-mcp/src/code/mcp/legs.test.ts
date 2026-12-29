// Run: node --test mcp/legs.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { tryLegs, type Leg } from "./legs.ts";

function fake(opts: { connectFails?: string[]; runFails?: string[] }) {
  const runs: string[] = [];
  const leg: Leg<string> = {
    async connect(u) { if (opts.connectFails?.includes(u)) throw new Error("refused"); return u; },
    async close() {},
  };
  const run = async (u: string) => { runs.push(u); if (opts.runFails?.includes(u)) throw new Error("Request timed out"); return `ok ${u}`; };
  return { leg, run, runs };
}
const tag = () => "";

test("a timed-out write is sent once", async () => {
  const f = fake({ runFails: ["mesh"] });
  await assert.rejects(tryLegs(["mesh", "public"], f.leg, f.run, false, tag), /timed out.*not retried.*may still be running/);
  assert.deepEqual(f.runs, ["mesh"]);
});

test("a timed-out read is retried on the next url", async () => {
  const f = fake({ runFails: ["mesh"] });
  assert.equal(await tryLegs(["mesh", "public"], f.leg, f.run, true, tag), "ok public");
  assert.deepEqual(f.runs, ["mesh", "public"]);
});

test("a write still falls back while nothing was sent", async () => {
  const f = fake({ connectFails: ["mesh"] });
  assert.equal(await tryLegs(["mesh", "public"], f.leg, f.run, false, tag), "ok public");
  assert.deepEqual(f.runs, ["public"]);
});
