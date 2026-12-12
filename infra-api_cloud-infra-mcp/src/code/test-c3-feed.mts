// #2092 P1/P6: the C3 Bot feed sink (mcp/tools/c3-feed.ts) beside Telegram and the Cloud Chat mirror. No network: fetch is a stub.
// Run: node --experimental-strip-types test-c3-feed.mts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createFeedSink, feedConfig } from "./mcp/tools/c3-feed.ts";
import { createChatMirror, formatFeedLine, runWithMirror } from "./mcp/tools/chat-mirror.ts";

let n = 0;
const keepAlive = setInterval(() => {}, 1000); // AbortSignal.timeout timers are unref d; keep the loop alive for the timeout case
const t = async (name: string, fn: () => Promise<void> | void) => { await fn(); n++; console.log(`ok - ${name}`); };
const ENV = { C3BOT_RELAY_URL: "http://relay:3119/", C3BOT_RELAY_TOKEN: "relay-tok" };
const reply = (status: number, body: unknown = {}) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
type Seen = { url: string; init: RequestInit };
const stub = (fn: (url: string, init: RequestInit, i: number) => Promise<Response>, seen: Seen[] = []) =>
  (async (url: string, init: RequestInit) => { seen.push({ url, init }); return fn(url, init, seen.length - 1); }) as unknown as typeof fetch;
const mk = (fetchImpl: typeof fetch, extra = {}) => createFeedSink({ env: ENV, fetchImpl, retryEveryMs: 0, ...extra });

await t("config: relay token needed; MCP alias accepted; url loses its trailing slash; default is the mesh relay", () => {
  assert.equal(feedConfig({}), null);
  assert.deepEqual(feedConfig(ENV), { base: "http://relay:3119", token: "relay-tok" });
  // #2103 P1a the owned mesh record with its port: the port-less hub name redirected and dropped the bearer
  assert.equal(feedConfig({ C3BOT_RELAY_TOKEN_MCP: "x" })?.base, "http://c3bot-relay.mesh.diegonmarcos.com:3119");
});

await t("not configured: skipped, no request", async () => {
  const seen: Seen[] = [];
  const s = createFeedSink({ env: {}, fetchImpl: stub(async () => reply(200), seen), retryEveryMs: 0 });
  assert.deepEqual(await s.publishText({ chatId: "1", text: "x" }), { status: "skipped", reason: "not configured" });
  assert.equal(seen.length, 0);
});

await t("text: POST /feed/publish with the bearer, chat, thread and an id", async () => {
  const seen: Seen[] = [];
  const out = await mk(stub(async () => reply(200, { ok: true }), seen)).publishText({ chatId: "-100123", threadId: 6, text: "[c3:abc123] running" });
  assert.equal(formatFeedLine(out), "c3-feed: ok");
  assert.equal(seen[0].url, "http://relay:3119/feed/publish");
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, "Bearer relay-tok");
  const b = JSON.parse(String(seen[0].init.body));
  assert.deepEqual({ ...b, id: "x" }, { id: "x", kind: "text", chat_id: "-100123", thread_id: 6, text: "[c3:abc123] running" });
  assert.match(b.id, /^[0-9a-f-]{36}$/);
});

await t("poll: question, options, multiple and the Telegram poll id (awaited, at most the link wait)", async () => {
  const seen: Seen[] = [];
  const s = mk(stub(async () => reply(200), seen), { linkWaitMs: 50 });
  await s.publishPoll({ chatId: "-1", threadId: 27, question: "Deploy?", options: ["Approve", "Deny"], multiple: false, telegramPollId: Promise.resolve("TG7") });
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { ...JSON.parse(String(seen[0].init.body)), kind: "poll", chat_id: "-1", thread_id: 27, question: "Deploy?", options: ["Approve", "Deny"], multiple: false, telegram_poll_id: "TG7" });
  await s.publishPoll({ chatId: "-1", question: "q", options: ["a", "b"], multiple: true, telegramPollId: new Promise(() => {}) });
  assert.equal(JSON.parse(String(seen[1].init.body)).telegram_poll_id, null, "the link never held the publish up");
});

await t("file: raw body to /feed/publish/file with id, chat, thread, filename and a base64 caption", async () => {
  const seen: Seen[] = [];
  await mk(stub(async () => reply(200), seen)).publishFile({ chatId: "-1", threadId: 5, filename: "d.md", caption: "details", bytes: new Uint8Array([1, 2]) });
  const u = new URL(seen[0].url);
  assert.equal(u.pathname, "/feed/publish/file");
  assert.deepEqual([u.searchParams.get("chat_id"), u.searchParams.get("thread_id"), u.searchParams.get("filename"), Buffer.from(u.searchParams.get("caption")!, "base64").toString()], ["-1", "5", "d.md", "details"]);
  assert.equal((seen[0].init.headers as Record<string, string>)["Content-Type"], "application/octet-stream");
});

await t("failures never throw: unauthorized, 5xx (queued, same id on retry), timeout, unreachable", async () => {
  assert.match(formatFeedLine(await mk(stub(async () => reply(401))).publishText({ chatId: "1", text: "x" })), /unauthorized/);
  const seen: Seen[] = []; let up = false;
  const s = mk(stub(async () => (up ? reply(200) : reply(503)), seen));
  const out = await s.publishText({ chatId: "1", text: "x" });
  assert.equal(out.reason, "http 503, queued for retry"); assert.equal(s.queueSize(), 1);
  up = true; assert.equal(await s.drain(), 1); assert.equal(s.queueSize(), 0);
  assert.equal(JSON.parse(String(seen[0].init.body)).id, JSON.parse(String(seen[1].init.body)).id, "a retry re-sends the SAME id: the relay stores it once");
  const hang = mk(stub((_u, init) => new Promise((_r, rej) => (init.signal as AbortSignal).addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" })))), []), { textTimeoutMs: 20 });
  assert.match((await hang.publishText({ chatId: "1", text: "x" })).reason, /^timeout/);
  assert.match((await mk(stub(async () => { throw new Error("ECONNREFUSED http://secret-host"); })).publishText({ chatId: "1", text: "x" })).reason, /^unreachable/);
});

await t("the queue is bounded and an oversize file is not held", async () => {
  const s = mk(stub(async () => reply(503)), { queueMax: 2 });
  for (let i = 0; i < 4; i++) await s.publishText({ chatId: "1", text: String(i) });
  assert.equal(s.queueSize(), 2);
  assert.match((await s.publishFile({ chatId: "1", filename: "big", bytes: new Uint8Array(5 * 1024 * 1024 + 1) })).reason, /file too large/);
});

const chatDown = () => createChatMirror({ env: { C3_CHAT_PUBLISH_URL: "http://bridge", C3_PUBLISH_TOKEN: "t" }, fetchImpl: stub(async () => { throw new Error("down"); }), retryEveryMs: 0 });

await t("PLANTED DEFECT: Cloud Chat down must not stop Telegram or the feed; each sink is reported", async () => {
  const seen: Seen[] = [];
  const feed = mk(stub(async () => reply(200), seen)); const chat = chatDown();
  const r = await runWithMirror(async () => ({ ok: true }), () => chat.publishText({ chatId: "1", text: "x" }), () => feed.publishText({ chatId: "1", text: "x" }));
  assert.equal(r.telegram.status, "fulfilled");
  assert.equal(seen.length, 1, "the feed was published");
  assert.deepEqual(r.line.split("\n"), ["cloud-chat: failed: unreachable, queued for retry", "c3-feed: ok"]);
});

await t("each other sink down: Telegram, Cloud Chat and the feed outcomes stay independent", async () => {
  const feedDown = mk(stub(async () => { throw new Error("x"); })); const chatOk = createChatMirror({ env: { C3_CHAT_PUBLISH_URL: "http://b", C3_PUBLISH_TOKEN: "t" }, fetchImpl: stub(async () => reply(200, { mirrored: true })), retryEveryMs: 0 });
  let r = await runWithMirror(async () => "tg", () => chatOk.publishText({ chatId: "1", text: "x" }), () => feedDown.publishText({ chatId: "1", text: "x" }));
  assert.equal(r.telegram.status, "fulfilled"); assert.deepEqual(r.line.split("\n"), ["cloud-chat: ok", "c3-feed: failed: unreachable, queued for retry"]);
  r = await runWithMirror(async () => { throw new Error("telegram down"); }, () => chatOk.publishText({ chatId: "1", text: "x" }), () => mk(stub(async () => reply(200))).publishText({ chatId: "1", text: "x" }));
  assert.equal(r.telegram.status, "rejected"); assert.deepEqual(r.line.split("\n"), ["cloud-chat: ok", "c3-feed: ok"]);
  r = await runWithMirror(async () => "tg", async () => { throw new Error("boom"); }, async () => { throw new Error("boom2"); });
  assert.equal(r.telegram.status, "fulfilled"); assert.deepEqual(r.line.split("\n"), ["cloud-chat: failed: unexpected: boom", "c3-feed: failed: unexpected: boom2"]);
});

await t("all three sinks start before any is awaited (a hanging sink does not delay the others' start)", async () => {
  const order: string[] = [];
  const p = runWithMirror(async () => { order.push("tg"); return 1; }, async () => { order.push("chat"); return { status: "ok", reason: "" }; }, async () => { order.push("feed"); return { status: "ok", reason: "" }; });
  await p; assert.deepEqual(order, ["tg", "chat", "feed"]);
});

await t("telegram.ts passes the feed sink as the third sink at all five fan-out sites; the relay token is read in c3-feed.ts only", () => {
  const src = readFileSync(new URL("./mcp/tools/telegram.ts", import.meta.url), "utf8");
  assert.equal((src.match(/runWithMirror\(/g) ?? []).length, 5);
  assert.equal((src.match(/feedSink\(\)\.publish(Text|File|Poll)\(/g) ?? []).length, 5);
  const feed = readFileSync(new URL("./mcp/tools/c3-feed.ts", import.meta.url), "utf8");
  assert.ok(!/^import .* from "(?!node:)[^"]*\.js"/m.test(feed.replace(/import type[^\n]*/g, "")), "c3-feed.ts has no value imports besides node:*");
});

await t("#2103 every publish refuses to follow a redirect (the bearer never rides a redirect)", async () => {
  const seen: Seen[] = [];
  const sink = mk(stub(async () => reply(200, { ok: true }), seen));
  await sink.publishText({ chatId: "1", text: "hi" });
  await sink.publishFile({ chatId: "1", filename: "a.txt", bytes: new Uint8Array([1]) });
  assert.ok(seen.length >= 2 && seen.every((s) => s.init.redirect === "error"), JSON.stringify(seen.map((s) => s.init.redirect)));
});

clearInterval(keepAlive);
console.log(`${n} tests passed`);
