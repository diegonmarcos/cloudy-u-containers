// #2082 C5: the cloud-chat mirror (mcp/tools/chat-mirror.ts) beside Telegram. No network: fetch is a stub.
// Run: node --experimental-strip-types test-chat-mirror.mts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createChatMirror, formatLine, mirrorConfig, runWithMirror, QUEUE_MAX } from "./mcp/tools/chat-mirror.ts";

let n = 0;
const t = async (name: string, fn: () => Promise<void> | void) => { await fn(); n++; console.log(`ok - ${name}`); };
const ENV = { C3_CHAT_PUBLISH_URL: "http://bridge:8887/", C3_PUBLISH_TOKEN: "tok" };
const reply = (status: number, body: unknown = {}) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
type Seen = { url: string; init: RequestInit };
const stub = (fn: (url: string, init: RequestInit, i: number) => Promise<Response>, seen: Seen[] = []) =>
  (async (url: string, init: RequestInit) => { seen.push({ url, init }); return fn(url, init, seen.length - 1); }) as unknown as typeof fetch;
const mk = (fetchImpl: typeof fetch, extra = {}) => createChatMirror({ env: ENV, fetchImpl, retryEveryMs: 0, ...extra });
const id = (s: Seen) => JSON.parse(String(s.init.body)).publish_id as string;

await t("mirrorConfig needs both the url and the token; the url loses a trailing slash", () => {
  assert.equal(mirrorConfig({}), null);
  assert.equal(mirrorConfig({ C3_CHAT_PUBLISH_URL: "http://x" }), null);
  assert.equal(mirrorConfig({ C3_PUBLISH_TOKEN: "t" }), null);
  assert.deepEqual(mirrorConfig(ENV), { url: "http://bridge:8887", token: "tok" });
});

await t("not configured: skipped, no request", async () => {
  const seen: Seen[] = [];
  const m = createChatMirror({ env: {}, fetchImpl: stub(async () => reply(200), seen), retryEveryMs: 0 });
  assert.deepEqual(await m.publishText({ chatId: "1", text: "x" }), { status: "skipped", reason: "not configured" });
  assert.equal(seen.length, 0);
});

await t("text: bearer, JSON body, ok line", async () => {
  const seen: Seen[] = [];
  const m = mk(stub(async () => reply(200, { mirrored: true, post_id: "p" }), seen));
  const out = await m.publishText({ chatId: "-100123", threadId: 6, text: "hello" });
  assert.equal(formatLine(out), "cloud-chat: ok");
  assert.equal(seen[0].url, "http://bridge:8887/c3/publish");
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, "Bearer tok");
  const b = JSON.parse(String(seen[0].init.body));
  assert.deepEqual({ ...b, publish_id: "x" }, { publish_id: "x", chat_id: "-100123", thread_id: 6, text: "hello" });
  assert.match(b.publish_id, /^[0-9a-f-]{36}$/);
});

await t("an undeclared chat is skipped with the bridge's reason", async () => {
  const m = mk(stub(async () => reply(200, { mirrored: false, reason: "chat not declared" })));
  assert.equal(formatLine(await m.publishText({ chatId: "6431508617", text: "x" })), "cloud-chat: skipped: chat not declared");
});

await t("file: raw body, query, caption in a base64 header", async () => {
  const seen: Seen[] = [];
  const m = mk(stub(async () => reply(200, { mirrored: true }), seen));
  const out = await m.publishFile({ chatId: "-100123", threadId: 7, filename: "a b.txt", caption: "ünï ✓", bytes: new Uint8Array([1, 2, 3]) });
  assert.equal(out.status, "ok");
  const u = new URL(seen[0].url);
  assert.equal(u.pathname, "/c3/publish/file");
  assert.equal(u.searchParams.get("chat_id"), "-100123");
  assert.equal(u.searchParams.get("thread_id"), "7");
  assert.equal(u.searchParams.get("filename"), "a b.txt");
  assert.match(u.searchParams.get("publish_id")!, /^[0-9a-f-]{36}$/);
  assert.equal(Buffer.from((seen[0].init.headers as Record<string, string>)["X-C3-Caption-B64"], "base64").toString("utf8"), "ünï ✓");
  assert.equal((await new Response(seen[0].init.body as Blob).arrayBuffer()).byteLength, 3);
});

await t("timeouts: 5 s for text, 60 s for a file (the signal handed to fetch)", async () => {
  const sig: AbortSignal[] = [];
  const m = createChatMirror({ env: ENV, retryEveryMs: 0, fetchImpl: (async (_u: string, init: RequestInit) => { sig.push(init.signal!); return reply(200, { mirrored: true }); }) as unknown as typeof fetch });
  await m.publishText({ chatId: "1", text: "x" });
  await m.publishFile({ chatId: "1", filename: "f", bytes: new Uint8Array([1]) });
  assert.equal(sig.length, 2);
  assert.ok(sig[0] instanceof AbortSignal && sig[1] instanceof AbortSignal);
  const src = readFileSync(new URL("./mcp/tools/chat-mirror.ts", import.meta.url), "utf8");
  assert.match(src, /TEXT_TIMEOUT_MS = 5_000/);
  assert.match(src, /FILE_TIMEOUT_MS = 60_000/);
});

await t("a hung bridge times out and never throws", async () => {
  const m = mk(stub((_u, init) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))), { textTimeoutMs: 20 });
  const keepAlive = setTimeout(() => {}, 2000); // AbortSignal.timeout is unref'd; a real socket would keep the loop alive
  const out = await m.publishText({ chatId: "1", text: "x" });
  clearTimeout(keepAlive);
  assert.equal(out.status, "failed");
  assert.match(out.reason, /^timeout, queued for retry$/);
});

await t("a retryable failure is queued and the retry reuses the SAME publish_id", async () => {
  const seen: Seen[] = [];
  let up = false;
  const m = mk(stub(async () => (up ? reply(200, { mirrored: true }) : reply(503, { error: "bridge not ready" })), seen));
  const out = await m.publishText({ chatId: "1", text: "x" });
  assert.equal(formatLine(out), "cloud-chat: failed: http 503, queued for retry");
  assert.equal(m.queueSize(), 1);
  assert.equal(await m.drain(), 0); // still down: kept
  assert.equal(m.queueSize(), 1);
  up = true;
  assert.equal(await m.drain(), 1);
  assert.equal(m.queueSize(), 0);
  assert.equal(new Set(seen.map(id)).size, 1);
  assert.equal(seen.length, 3);
});

await t("a failure no retry can fix is not queued (401, 400)", async () => {
  for (const st of [401, 400]) {
    const m = mk(stub(async () => reply(st)));
    const out = await m.publishText({ chatId: "1", text: "x" });
    assert.equal(out.status, "failed");
    assert.equal(m.queueSize(), 0);
  }
});

await t("the retry queue is bounded: the oldest entry makes room", async () => {
  const seen: Seen[] = [];
  const m = mk(stub(async () => reply(503), seen));
  for (let i = 0; i < QUEUE_MAX + 5; i++) await m.publishText({ chatId: "1", text: String(i) });
  assert.equal(m.queueSize(), 200);
  assert.equal(QUEUE_MAX, 200);
  const small = mk(stub(async () => reply(503)), { queueMax: 3 });
  for (let i = 0; i < 10; i++) await small.publishText({ chatId: "1", text: String(i) });
  assert.equal(small.queueSize(), 3);
});

await t("a file over the hold limit is not queued", async () => {
  const m = mk(stub(async () => reply(503)));
  const out = await m.publishFile({ chatId: "1", filename: "big", bytes: new Uint8Array(6 * 1024 * 1024) });
  assert.match(out.reason, /not queued/);
  assert.equal(m.queueSize(), 0);
});

// ---- the contract with Telegram -------------------------------------------------------------------------------------

await t("mirror down leaves the Telegram result unchanged and adds one line", async () => {
  const m = mk(stub(async () => { throw new Error("ECONNREFUSED"); }));
  const r = await runWithMirror(async () => ({ ok: true }), () => m.publishText({ chatId: "1", text: "x" }));
  assert.deepEqual(r.telegram, { status: "fulfilled", value: { ok: true } });
  assert.equal(r.line, "cloud-chat: failed: unreachable, queued for retry");
});

await t("a mirror that throws still cannot break the tool", async () => {
  const r = await runWithMirror(async () => "tg", async () => { throw new Error("boom"); });
  assert.deepEqual(r.telegram, { status: "fulfilled", value: "tg" });
  assert.equal(r.line, "cloud-chat: failed: unexpected: boom");
});

await t("Telegram down still calls the mirror, and the Telegram failure is returned as is", async () => {
  const seen: Seen[] = [];
  const m = mk(stub(async () => reply(200, { mirrored: true }), seen));
  const err = new Error("telegram unreachable");
  const r = await runWithMirror(async () => { throw err; }, () => m.publishText({ chatId: "1", text: "x" }));
  assert.equal(seen.length, 1);
  assert.equal(r.telegram.status, "rejected");
  assert.equal((r.telegram as PromiseRejectedResult).reason, err);
  assert.equal(r.line, "cloud-chat: ok");
});

await t("both calls start before either finishes (parallel, not sequential)", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const p = runWithMirror(
    async () => { order.push("tg-start"); await gate; order.push("tg-end"); return 1; },
    async () => { order.push("mirror-start"); release(); order.push("mirror-end"); return { status: "ok" as const, reason: "" }; }
  );
  await p;
  assert.deepEqual(order.slice(0, 2), ["tg-start", "mirror-start"]);
});

await t("telegram.ts wires send, send_file, ask and send_poll (poll + details) through runWithMirror and appends the line (static check)", () => {
  const src = readFileSync(new URL("./mcp/tools/telegram.ts", import.meta.url), "utf8");
  assert.equal((src.match(/runWithMirror\(/g) ?? []).length, 5);
  assert.match(src, /chatMirror\(\)\.publishText\(\{ chatId: targetChatId, threadId: thread_id, text \}\)/);
  assert.match(src, /chatMirror\(\)\.publishFile\(/);
  assert.match(src, /chatMirror\(\)\.publishText\(\{ chatId: targetChatId, threadId: thread_id, text: question \}\)/);
  assert.ok(!/C3_PUBLISH_TOKEN/.test(src), "the token is read in chat-mirror.ts only");
  assert.ok(!/-100\d{9,}/.test(src), "no forum chat id literal: it is declared only in chat_groups");
});

console.log(`${n} tests passed`);
