// #1978 report bodies of the private cloud-data repo are read through git-proxy-api (mesh, no token here); GitHub is the fallback.
// No network: both transports are injected. Usage: node test-report-readers.ts (exit 0 = PASS)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readReportBody } from "./code/shared/libs/report-readers.ts";

let n = 0;
const t = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log(`ok - ${name}`); };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const file = (text: string) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
const R = "diegonmarcos/cloud-data", P = "y_old/reports/dist/x.json";

await t("the proxy hands out the file: no token needed", async () => {
  const seen: string[] = [];
  const g = await readReportBody(R, P, async (p) => { seen.push(p); return json(200, file('{"a":1}')); }, null);
  assert.deepEqual(g, { ok: true, text: '{"a":1}', via: "proxy" });
  assert.equal(seen[0], `/repos/${R}/contents?path=${encodeURIComponent(P)}&ref=main`);
});
await t("a 404 from the proxy is NOT_FOUND, GitHub is not asked", async () => {
  let asked = false;
  const g = await readReportBody(R, P, async () => json(404, {}), async () => { asked = true; return json(200, {}); });
  assert.deepEqual(g, { ok: false, status: 404, error: "NOT_FOUND" });
  assert.equal(asked, false);
});
await t("proxy 403 (repo not declared) with no token is a 501 that names the allow-list", async () => {
  const g: any = await readReportBody(R, P, async () => json(403, {}), null);
  assert.equal(g.ok, false); assert.equal(g.status, 501); assert.match(g.error, /runtime\.feeds\.repos/);
});
await t("proxy down with a token falls back to GitHub", async () => {
  const g = await readReportBody(R, P, async () => { throw new Error("unreachable"); }, async () => new Response('{"b":2}', { status: 200 }));
  assert.deepEqual(g, { ok: true, text: '{"b":2}', via: "github" });
});
await t("a file the proxy cannot inline (empty content) falls back, and without a token is a 502", async () => {
  const empty = async () => json(200, { type: "file", encoding: "none", content: "" });
  assert.deepEqual(await readReportBody(R, P, empty, async () => new Response("big", { status: 200 })), { ok: true, text: "big", via: "github" });
  const g: any = await readReportBody(R, P, empty, null);
  assert.equal(g.status, 502);
});
await t("mutant: a proxy answer that is a directory is never returned as a body", async () => {
  const g: any = await readReportBody(R, P, async () => json(200, { type: "dir", entries: [] }), null);
  assert.equal(g.ok, false);
});
const routes = readFileSync(new URL("./code/api/routes/reports.ts", import.meta.url), "utf8");
await t("both report-body routes go through readReportBody, and a missing GITHUB_TOKEN no longer refuses them", () => {
  assert.equal((routes.match(/readReportBody\(DATA_REPO/g) ?? []).length, 2);
  assert.ok(!/GITHUB_TOKEN not configured on c3-infra-api: cloud-data is private/.test(routes));
});
console.log(`${n} passed`);
