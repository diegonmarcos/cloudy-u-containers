// Tester: C3 Bot feed for Cloud SI (#2092) — shared/c3bot-feed.ts and its route wiring.
//   node test-c3bot-feed.ts   (registered in ../build.json#tests)
// Proves: who may read (edge stamp or mesh + bearer, never an anonymous request, never a spoofed forwarded-for), the allowlist of what is
// forwarded (query, answer, send), the relay is reached with the FEED token only, and the route file never forwards caller headers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { feedAnswer, feedCfg, feedDelete, feedEdit, feedFile, feedMarkRead, feedRead, feedReadMarks, feedReact, feedSearch, feedSend, feedSendFile, feedWho, MAX_FILE_BYTES, RELAY_DEFAULT, relayBaseProblem, upstreamInit, WAIT_MAX_S } from "./code/shared/c3bot-feed.ts";

let failed = 0;
const t = (name: string, fn: () => void) => {
  try { fn(); console.log(`PASS ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${(e as Error).message.split("\n").join("\n     ")}`); }
};

t("A1 the edge stamp is an identity (bearer path and cookie path)", () => {
  assert.equal(feedWho({ "x-auth-user": " diego " }, "203.0.113.9"), "diego");
  assert.equal(feedWho({ "remote-user": "diego" }, "203.0.113.9"), "diego");
});
t("A2 no stamp from a public address: refused, bearer or not", () => {
  assert.equal(feedWho({}, "203.0.113.9"), null);
  assert.equal(feedWho({ authorization: "Bearer abc" }, "203.0.113.9"), null);
});
t("A3 mesh needs a bearer; a bare mesh request reads nothing", () => {
  assert.equal(feedWho({ authorization: "Bearer abc" }, "10.0.0.6"), "mesh");
  // #2200 the private mesh is token-free: a direct mesh request reads with no bearer, or with a bad Authorization scheme
  assert.equal(feedWho({}, "10.0.0.6"), "mesh");
  assert.equal(feedWho({}, "10.0.0.10"), "mesh");
  assert.equal(feedWho({ authorization: "Basic abc" }, "10.0.0.6"), "mesh");
  assert.equal(feedWho({ authorization: "Bearer " }, "10.0.0.6"), "mesh");
});
t("A3b #2200 planted defect: a request a proxy forwarded (edge or hub hop) from a mesh address is NOT token-free; the public route needs the bearer/login", () => {
  for (const h of ["x-forwarded-for", "forwarded", "x-real-ip"]) assert.equal(feedWho({ [h]: "203.0.113.9" }, "10.0.0.6"), null, h);
  assert.equal(feedWho({}, "203.0.113.9"), null);
  assert.equal(feedWho({ "x-forwarded-for": "203.0.113.9", authorization: "Bearer abc" }, "10.0.0.6"), "mesh");
});
t("A4 the route decides on the socket address, not on req.ip (forwarded-for is spoofable)", () => {
  const src = readFileSync("./code/api/routes/c3botFeed.ts", "utf8");
  assert.match(src, /req\.socket\.remoteAddress/); assert.ok(!/feedWho\(req\.headers, req\.ip\)/.test(src));
});

t("B1 config needs the feed token; the relay URL defaults to the mesh", () => {
  assert.equal(feedCfg({}), null);
  assert.deepEqual(feedCfg({ C3BOT_FEED_TOKEN: "t", C3BOT_RELAY_URL: "http://r:3119/" }), { base: "http://r:3119", token: "t" });
  // #2103 P1a the default is the OWNED mesh record of the relay with its port (no hub hop, no redirect)
  assert.equal(feedCfg({ C3BOT_FEED_TOKEN: "t" })!.base, "http://c3bot-relay.mesh.diegonmarcos.com:3119");
  assert.match(RELAY_DEFAULT, /^http:\/\/c3bot-relay\.mesh\.diegonmarcos\.com:\d+$/);
});
t("B1b #2103 planted defect: a port-less http name (the hub vhost, which only redirects to https) is not a relay address", () => {
  assert.equal(feedCfg({ C3BOT_FEED_TOKEN: "t", C3BOT_RELAY_URL: "http://c3bot-relay-http-3119.mesh.diegonmarcos.com" }), null);
  assert.ok(relayBaseProblem("http://c3bot-relay-http-3119.mesh.diegonmarcos.com"));
  for (const bad of ["c3bot-relay:3119", "ftp://r:21", "http://u:p@r:3119", "http://r:3119?x=1"]) assert.ok(relayBaseProblem(bad), bad);
  assert.equal(relayBaseProblem("http://c3bot-relay.mesh.diegonmarcos.com:3119"), null);
  assert.equal(relayBaseProblem("https://relay.example.org"), null);
});
t("B1c #2103 the upstream fetch never follows a redirect", () => {
  assert.equal((upstreamInit({ base: "http://r:1", token: "x" }, feedRead({})).init as RequestInit).redirect, "error");
});
t("B1d #2103 the route names a relay address that cannot carry the token, never its value", () => {
  const src = readFileSync("./code/api/routes/c3botFeed.ts", "utf8");
  assert.match(src, /relayBaseProblem\(base\) \? \["C3BOT_RELAY_URL"\]/);
});
t("B1e #2103 build.json declares the relay address once and compose.nix passes it", () => {
  const bj = JSON.parse(readFileSync("../build.json", "utf8"));
  assert.equal(bj.c3bot_feed?.relay_url, RELAY_DEFAULT);
  assert.equal(relayBaseProblem(bj.c3bot_feed.relay_url), null);
  assert.ok(readFileSync("compose.nix", "utf8").includes("C3BOT_RELAY_URL = buildJson.c3bot_feed.relay_url;"));
  assert.ok(bj.fleet_alert.relay_url.startsWith(RELAY_DEFAULT + "/"), "the alert route reaches the same relay address");
});
t("B2 the upstream gets the feed token and nothing the caller sent", () => {
  const { url, init } = upstreamInit({ base: "http://r", token: "FEEDTOK" }, feedRead({ after: "5" }));
  assert.equal(url, "http://r/feed?after=5&wait=0&limit=100");
  assert.deepEqual(init.headers, { authorization: "Bearer FEEDTOK" });
  const src = readFileSync("./code/api/routes/c3botFeed.ts", "utf8");
  assert.ok(!/req\.headers\.authorization|req\.headers\[/.test(src), "no caller header is read or forwarded");
});

t("C1 read: wait is capped, after/limit are numbers, unknown params are dropped", () => {
  assert.equal(feedRead({ wait: "999", after: "3", limit: "9999", token: "x", surface: "dm" }).path, `/feed?after=3&wait=${WAIT_MAX_S}&limit=500`);
  assert.equal(feedRead({ after: "abc", wait: "-4", limit: "0" }).path, "/feed?after=0&wait=0&limit=1");
});
t("C1b #2103 P3 before: older history passes before and limit only, never wait or after", () => {
  assert.equal(feedRead({ before: "40", limit: "9999", wait: "20", after: "3", token: "x" }).path, "/feed?before=40&limit=500");
  assert.equal(feedRead({ before: "abc" }).path, "/feed?before=0&limit=100");
  assert.equal(feedRead({ before: "" , after: "2" }).path, "/feed?after=2&wait=0&limit=100", "an empty before is the forward read");
  assert.equal(feedRead({ before: "7" }).timeoutMs, 10_000);
});
t("C1c #2103 P8 search passes q and a capped limit only; blank or oversize q is refused", () => {
  assert.equal(feedSearch({ q: "deploy now", limit: "999", token: "x" })!.path, "/feed/search?q=deploy+now&limit=200");
  assert.equal(feedSearch({ q: "x" })!.path, "/feed/search?q=x&limit=50");
  for (const bad of [{}, { q: "  " }, { q: "x".repeat(201) }, { q: 5 }]) assert.equal(feedSearch(bad as Record<string, unknown>), null, JSON.stringify(bad));
});
t("C1d #2103 P4 read marks: GET lists them; POST forwards a numeric chat, a numeric thread and an integer seq only", () => {
  assert.deepEqual(feedReadMarks(), { method: "GET", path: "/feed/read", timeoutMs: 10_000 });
  assert.deepEqual(feedMarkRead({ chat_id: -100123, thread_id: "5", seq: 42, evil: 1 })!.body, { seq: 42, chat_id: "-100123", thread_id: 5 });
  assert.deepEqual(feedMarkRead({ seq: 0 })!.body, { seq: 0 }, "the DM: no chat, no thread");
  for (const bad of [{}, { seq: -1 }, { seq: 1.5 }, { seq: "3" }, { seq: 1, chat_id: "x; drop" }, { seq: 1, thread_id: "../5" }, null])
    assert.equal(feedMarkRead(bad), null, JSON.stringify(bad));
  const src = readFileSync("./code/api/routes/c3botFeed.ts", "utf8");
  for (const r of [/app\.get\("\/c3bot\/feed\/search", .*feedSearch\(/, /app\.get\("\/c3bot\/feed\/read", .*feedReadMarks\(\)/, /app\.post\("\/c3bot\/feed\/read", .*feedMarkRead\(req\.body\)/])
    assert.match(src, r);
  assert.equal((src.match(/gate\(req, reply\) \? forward/g) ?? []).length, 11, "every feed route is behind the fleet-bearer gate (9 + #2103 P6 edit and delete)");
});
t("C2 file ids are plain ids: a path or traversal is refused", () => {
  assert.equal(feedFile("f1")!.path, "/feed/file/f1");
  for (const bad of ["../x", "a/b", "", "a b", undefined, 5]) assert.equal(feedFile(bad), null, String(bad));
});
t("C3 answer forwards poll_id and numeric option ids only", () => {
  assert.deepEqual(feedAnswer({ poll_id: "p1", option_ids: [0, "2", -1, 99, "x"], extra: "no" })!.body, { poll_id: "p1", option_ids: [0, 2] });
  assert.equal(feedAnswer({ poll_id: "../p", option_ids: [] }), null); assert.equal(feedAnswer({ poll_id: "p" }), null); assert.equal(feedAnswer(null), null);
});
t("C4 send forwards text, a numeric chat, a thread, reply_to and id only", () => {
  assert.deepEqual(feedSend({ text: "hi", chat_id: -100123, thread_id: "5", reply_to: "q1", id: "m1", from: "evil", poll: 1 })!.body, { text: "hi", chat_id: "-100123", thread_id: 5, reply_to: "q1", id: "m1" });
  assert.deepEqual(feedSend({ text: "hi", chat_id: "x; drop" })!.body, { text: "hi" });
  assert.deepEqual(feedSend({ text: "hi", topic: "running" })!.body, { text: "hi", topic: "running" });
  assert.deepEqual(feedSend({ text: "hi", topic: "topic-99" })!.body, { text: "hi", topic: "topic-99" });
  assert.deepEqual(feedSend({ text: "hi", topic: "../etc" })!.body, { text: "hi" });
  assert.equal(feedSend({ text: "   " }), null); assert.equal(feedSend({ text: "x".repeat(8001) }), null); assert.equal(feedSend({}), null);
});

t("C5 react forwards an emoji NAME and nothing else", () => {
  assert.deepEqual(feedReact({ id: "r1", emoji: "thumbsup", on: false, x: 1 })!.body, { id: "r1", emoji: "thumbsup", on: false });
  assert.equal(feedReact({ id: "r1", emoji: "\u{1F44D}" }), null); assert.equal(feedReact({ id: "../r", emoji: "tada" }), null); assert.equal(feedReact({}), null);
});

t("C5b #2103 P6 edit forwards id and text only, delete forwards the id only; react never forwards a reactor (the route is always the owner)", () => {
  assert.deepEqual(feedEdit({ id: "own1", text: "fixed", from: "c3-bot", versions: [] })!.body, { id: "own1", text: "fixed" });
  assert.deepEqual(feedEdit({ id: "of1", text: "" })!.body, { id: "of1", text: "" }, "an empty text reaches the relay (a file drops its caption)");
  assert.equal(feedEdit({ id: "../x", text: "a" }), null); assert.equal(feedEdit({ id: "own1" }), null); assert.equal(feedEdit({ id: "own1", text: "x".repeat(8001) }), null);
  assert.equal(feedEdit(null), null);
  assert.deepEqual(feedDelete({ id: "own1", deleted_by: "c3-bot", hard: true })!.body, { id: "own1" });
  assert.equal(feedDelete({ id: "a b" }), null); assert.equal(feedDelete({}), null);
  assert.deepEqual(Object.keys(feedReact({ id: "r1", emoji: "tada", by: "c3:abc123" })!.body as object).sort(), ["emoji", "id", "on"], "no by is forwarded");
  for (const [u, path] of [[feedEdit({ id: "own1", text: "x" })!, "/feed/edit"], [feedDelete({ id: "own1" })!, "/feed/delete"]] as const) {
    assert.equal(u.method, "POST"); assert.equal(u.path, path);
    const { init } = upstreamInit({ base: "http://relay.example:3119", token: "FEEDTOK" }, u);
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer FEEDTOK"); assert.equal(init.redirect, "error");
  }
  const src = readFileSync("./code/api/routes/c3botFeed.ts", "utf8");
  assert.match(src, /app\.post\("\/c3bot\/feed\/edit", async \(req, reply\) => gate\(req, reply\) \? forward\(req, reply, feedEdit\(req\.body\)\)/);
  assert.match(src, /app\.post\("\/c3bot\/feed\/delete", async \(req, reply\) => gate\(req, reply\) \? forward\(req, reply, feedDelete\(req\.body\)\)/);
});

t("C6 send/file forwards the checked query keys and the bytes untouched; empty, oversize and non-bytes are refused", () => {
  const b = new Uint8Array([1, 2, 3]);
  const u = feedSendFile({ id: "o1", filename: "../a b.png", mime: "image/png", topic: "questions", chat_id: "-100", thread_id: "5", reply_to: "q1", caption: "aGk=", evil: "x", token: "t" }, b)!;
  assert.equal(u.path, "/feed/send/file?id=o1&filename=.._a+b.png&mime=image%2Fpng&topic=questions&chat_id=-100&thread_id=5&reply_to=q1&caption=aGk%3D");
  assert.equal(u.bytes, b); assert.equal(u.method, "POST");
  assert.equal(feedSendFile({ id: "../x", mime: "text/x;y", topic: "../e", chat_id: "a", caption: "<b>" }, b)!.path, "/feed/send/file?filename=file");
  assert.equal(feedSendFile({}, new Uint8Array(0)), null); assert.equal(feedSendFile({}, new Uint8Array(MAX_FILE_BYTES + 1)), null);
  assert.equal(feedSendFile({}, "text"), null); assert.equal(feedSendFile({}, undefined), null);
  const { init } = upstreamInit({ base: "http://r", token: "FEEDTOK" }, u);
  assert.deepEqual(init.headers, { authorization: "Bearer FEEDTOK", "content-type": "application/octet-stream" }); assert.equal(init.body, b);
});
t("C7 the upload route lifts the body limit to the attachment cap for itself only", () => {
  const src = readFileSync("./code/api/routes/c3botFeed.ts", "utf8");
  assert.match(src, /"\/c3bot\/feed\/send\/file", \{ bodyLimit: MAX_FILE_BYTES/);
  assert.equal((src.match(/bodyLimit/g) ?? []).length, 1);
});

t("D1 build.json declares the feed token as an optional secret and the test", () => {
  const bj = JSON.parse(readFileSync("../build.json", "utf8"));
  assert.ok(bj.tests["c3bot-feed"], "test registered");
  assert.ok(JSON.stringify(bj.secrets ?? {}).includes("C3BOT_FEED_TOKEN"), "C3BOT_FEED_TOKEN declared in secrets");
  assert.ok(!(bj.secrets?.required ?? []).includes("C3BOT_FEED_TOKEN"), "optional: the service starts without it");
  assert.ok(!(bj.proxy.primary.public_paths ?? []).some((p: string) => p.includes("c3bot")), "/c3bot/* is NOT a public path: the edge gate applies");
});

// #2103 planted defect, live: an upstream that redirects (the hub's 308 to https) must fail loudly, and the token never reaches the target.
{
  let leaked = 0;
  const target = createServer((req, res) => { if (req.headers.authorization) leaked++; res.end('{"ok":true,"items":[]}'); });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const tp = (target.address() as { port: number }).port;
  const hub = createServer((req, res) => { res.writeHead(308, { location: `http://localhost:${tp}${req.url}` }); res.end(); });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", () => r()));
  const hp = (hub.address() as { port: number }).port;
  try {
    const { url, init } = upstreamInit({ base: `http://127.0.0.1:${hp}`, token: "FEEDTOK" }, feedRead({ after: "0" }));
    let threw = false;
    try { await fetch(url, init); } catch { threw = true; }
    if (threw && leaked === 0) console.log("PASS B1f a redirecting upstream fails loudly and the token never follows it");
    else { failed++; console.error(`FAIL B1f a redirecting upstream: threw=${threw} leaked=${leaked}`); }
    // the mutant: the same call with redirects followed reaches the target (the bug this guards against)
    const { redirect: _r, ...followed } = init as RequestInit & { redirect?: string };
    const r = await fetch(url, followed).catch(() => null);
    if (r && r.ok) console.log("PASS B1f mutant: with redirects followed the call silently lands on the redirect target");
    else { failed++; console.error("FAIL B1f mutant did not reproduce the followed redirect"); }
  } finally { hub.close(); target.close(); }
}

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log("all passed");
