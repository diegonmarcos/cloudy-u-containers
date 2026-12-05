// Tests the phone mesh-endpoint client (#1490): mesh-only base URL, bearer handling, request paths, error mapping.
// Run: npx tsx test-phone-api.mts   (no network, no SDK: the fetch is a stub)
import assert from "node:assert/strict";
import { phoneBase, appName, logsPath, legacyLogsPath, phoneLogsGet, phoneGet, phoneToken, defaultPhoneUrl, type FetchLike, type PhoneEnv } from "./mcp/tools/phone-api-core.ts";

let n = 0;
const t = async (name: string, fn: () => Promise<void> | void) => { await fn(); n++; console.log(`ok - ${name}`); };
const TOKEN = "tok-SECRET-123";
const env = (over: Partial<PhoneEnv> = {}): PhoneEnv => ({ PHONE_MESH_URL: "http://phone.mesh.diegonmarcos.com:8004", PHONE_FLEET_TOKEN: TOKEN, ...over });
const stub = (status: number, body: string, seen: { url?: string; headers?: Record<string, string> } = {}): FetchLike => async (url, init) => {
  seen.url = url; seen.headers = init.headers;
  return { status, ok: status >= 200 && status < 300, text: async () => body };
};

await t("the base URL is a mesh origin: mesh namespace or a mesh-subnet IPv4", () => {
  assert.deepEqual(phoneBase(env()), { ok: true, value: "http://phone.mesh.diegonmarcos.com:8004" });
  assert.deepEqual(phoneBase(env({ PHONE_MESH_URL: "http://10.0.0.9:8004/" })), { ok: true, value: "http://10.0.0.9:8004" });
  assert.equal(phoneBase(env({ PHONE_MESH_URL: "http://10.1.0.9:8004" })).ok, true);
});

await t("a public, loopback, wildcard, credentialed or path-carrying base URL is refused", () => {
  for (const bad of ["https://example.com", "http://8.8.8.8:8004", "http://127.0.0.1:8004", "http://0.0.0.0:8004", "http://10.2.0.9:8004", "http://10.0.0.999:1",
    "http://phone.mesh.diegonmarcos.com.attacker.com", "http://mesh.diegonmarcos.com", "http://evil-mesh.diegonmarcos.com", "http://u:p@phone.mesh.diegonmarcos.com",
    "http://phone.mesh.diegonmarcos.com/x", "http://phone.mesh.diegonmarcos.com/?a=1", "ftp://phone.mesh.diegonmarcos.com", "not a url", ""]) {
    assert.equal(phoneBase(env({ PHONE_MESH_URL: bad })).ok, false, bad);
  }
  assert.equal(phoneBase({}).ok, false);
});

await t("no token: nothing is sent", async () => {
  let called = false;
  const r = await phoneGet("/logs/calc", env({ PHONE_FLEET_TOKEN: "" }), async () => { called = true; throw new Error("x"); });
  assert.equal(r.ok, false);
  assert.equal(called, false);
});

await t("the bearer goes in the Authorization header, to the mesh base only, and never into an output", async () => {
  const seen: any = {};
  const ok = await phoneGet("/endpoints/public", env(), stub(200, "{\"title\":\"Public Endpoints\"}", seen));
  assert.deepEqual(ok, { ok: true, value: "{\"title\":\"Public Endpoints\"}" });
  assert.equal(seen.url, "http://phone.mesh.diegonmarcos.com:8004/endpoints/public");
  assert.equal(seen.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!seen.url.includes(TOKEN), "no token in the URL");
  const echo = await phoneGet("/logs/x", env(), stub(500, `server echoed ${TOKEN} back`));
  assert.ok(!echo.ok && !JSON.stringify(echo).includes(TOKEN), "an echoed token is redacted");
  const boom = await phoneGet("/logs/x", env(), async () => { throw new Error(`connect failed for ${TOKEN}`); });
  assert.ok(!boom.ok && !JSON.stringify(boom).includes(TOKEN), "a thrown error is redacted");
});

await t("status codes map to a hint", async () => {
  const e = async (s: number, body = "{}") => { const r = await phoneGet("/logs/x", env(), stub(s, body)); return r.ok ? "" : r.error; };
  assert.match(await e(401), /bearer was refused/);
  assert.match(await e(503, '{"error":"no fleet token is set (Cloud C3 Webserver > Configs > Fleet token)"}'), /has no fleet token/);
  // #2051 the listener without its Android bridge is not a missing token
  assert.match(await e(503, '{"error":"no log bridge in this process"}'), /without its Android bridge/);
  assert.doesNotMatch(await e(503, '{"error":"no log bridge in this process"}'), /has no fleet token/);
  assert.match(await e(503), /mesh listener is unavailable/);
  assert.match(await e(502), /log export did not answer/);
});

await t("apps logs: <app> is one path segment, the query is clamped, the method is the provider's", () => {
  assert.deepEqual(logsPath({ app: "calc" }), { ok: true, value: "/ipc/calc/logs" });
  assert.deepEqual(logsPath({ app: "com.diegonmarcos.cloudcalc", n: 99999, errors: true, crashes: 99, method: "export" }), { ok: true, value: "/ipc/com.diegonmarcos.cloudcalc/logs?method=export&n=2000&errors=1&crashes=20" });
  assert.deepEqual(logsPath({ app: "calc", n: -4, crashes: -1 }), { ok: true, value: "/ipc/calc/logs?n=1&crashes=0" });
  for (const bad of ["", "../x", "a/b", "a b", "..", "a..b", ".x", "x?y", "x#y", 5, undefined]) assert.equal(appName(bad).ok, false, String(bad));
  assert.equal(logsPath({ app: "calc", method: "shell" }).ok, false);
});

await t("an app name with a reserved character is encoded, never a second path segment", () => {
  const r = logsPath({ app: "a_b-c.d" });
  assert.ok(r.ok && r.value === "/ipc/a_b-c.d/logs");
});


await t("the bearer falls back to SUPERAPP_FLEET_TOKEN (the name the container carries) and PHONE_FLEET_TOKEN wins", async () => {
  assert.equal(phoneToken({ SUPERAPP_FLEET_TOKEN: "sa" }), "sa");
  assert.equal(phoneToken({ PHONE_FLEET_TOKEN: "ph", SUPERAPP_FLEET_TOKEN: "sa" }), "ph");
  assert.equal(phoneToken({ PHONE_FLEET_TOKEN: "${PHONE_FLEET_TOKEN}", SUPERAPP_FLEET_TOKEN: "sa" }), "sa");
  assert.equal(phoneToken({}), "");
  const seen: { url?: string; headers?: Record<string, string> } = {};
  const r = await phoneGet("/endpoints/mesh", { PHONE_MESH_URL: "http://10.0.0.10:8004", SUPERAPP_FLEET_TOKEN: TOKEN }, stub(200, "{}", seen));
  assert.equal(r.ok, true);
  assert.equal(seen.headers?.authorization, `Bearer ${TOKEN}`);
});

await t("with no PHONE_MESH_URL the phone origin comes from the peer registry, preferring samsung-a37, phones only", () => {
  const peers = [{ id: "gcp-proxy", kind: "vm", mcp: { url: "http://10.0.0.1:8004" } }, { id: "termux", kind: "phone", mcp: { url: "http://10.0.0.9:8004" } }, { id: "samsung-a37", kind: "phone", mcp: { url: "http://10.0.0.10:8004" } }];
  assert.equal(defaultPhoneUrl(peers), "http://10.0.0.10:8004");
  assert.equal(defaultPhoneUrl(peers, "termux"), "http://10.0.0.9:8004");
  assert.equal(defaultPhoneUrl([peers[0]]), undefined);
  assert.equal(phoneBase({ PHONE_MESH_URL: defaultPhoneUrl(peers) }).ok, true);
});

await t("phone logs (#1580): /ipc/<app>/logs is tried first; the legacy /logs/<app> only after a 404", async () => {
  const calls: string[] = [];
  const f = (codes: number[]): FetchLike => async (url) => { calls.push(new URL(url).pathname + new URL(url).search); const c = codes[calls.length - 1] ?? 200; return { status: c, ok: c < 300, text: async () => `body${c}` }; };
  const e = env();
  assert.deepEqual(legacyLogsPath({ app: "calc", n: 5, errors: true }), { ok: true, value: "/logs/calc?n=5&errors=1" });
  // 200 on the first call: exactly one request, to /ipc
  let r = await phoneLogsGet({ app: "calc" }, e, f([200]));
  assert.deepEqual(calls, ["/ipc/calc/logs"]); assert.deepEqual(r, { ok: true, value: "body200" });
  // 404 then 200: /ipc first, then /logs, the answer of the fallback
  calls.length = 0; r = await phoneLogsGet({ app: "calc", n: 7 }, e, f([404, 200]));
  assert.deepEqual(calls, ["/ipc/calc/logs?n=7", "/logs/calc?n=7"]); assert.deepEqual(r, { ok: true, value: "body200" });
  // 404 on both: the fallback's error is returned
  calls.length = 0; r = await phoneLogsGet({ app: "calc" }, e, f([404, 404]));
  assert.equal(calls.length, 2); assert.equal(r.ok, false);
  // other failures never fall back
  for (const code of [401, 502, 503, 500]) { calls.length = 0; r = await phoneLogsGet({ app: "calc" }, e, f([code])); assert.deepEqual(calls, ["/ipc/calc/logs"], String(code)); assert.equal(r.ok, false); }
  // invalid app: no request at all
  calls.length = 0; r = await phoneLogsGet({ app: "../x" }, e, f([200])); assert.equal(calls.length, 0); assert.equal(r.ok, false);
});

console.log(`${n} tests passed`);
