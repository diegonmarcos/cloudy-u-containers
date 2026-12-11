// #2087: devops.telegram.send_poll. No network: fetch is a stub. Run: node --experimental-strip-types test-telegram-poll.mts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pollIdsFrom, registerPollWithRelay, sendPollBody, validatePoll } from "./mcp/tools/telegram-poll.ts";
import { createChatMirror } from "./mcp/tools/chat-mirror.ts";

let n = 0;
const t = async (name: string, fn: () => Promise<void> | void) => { await fn(); n++; console.log(`ok - ${name}`); };
const reply = (status: number, body: unknown = {}) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
type Seen = { url: string; init: RequestInit };
const stub = (fn: (url: string, init: RequestInit) => Promise<Response>, seen: Seen[] = []) =>
  (async (url: string, init: RequestInit) => { seen.push({ url, init }); return fn(url, init); }) as unknown as typeof fetch;
const OPTS = ["Approve", "Deny", "Later"];

await t("validatePoll enforces Telegram's limits", () => {
  assert.deepEqual(validatePoll("[c3:abc123] Deploy?", OPTS), { ok: true });
  assert.deepEqual(validatePoll("q".repeat(300), ["a".repeat(100), "b"]), { ok: true });
  assert.equal(validatePoll("", OPTS).ok, false);
  assert.equal(validatePoll("q".repeat(301), OPTS).ok, false);
  assert.equal(validatePoll("q", ["only"]).ok, false);
  assert.equal(validatePoll("q", Array.from({ length: 11 }, (_, i) => `o${i}`)).ok, false);
  assert.equal(validatePoll("q", Array.from({ length: 10 }, (_, i) => `o${i}`)).ok, true);
  assert.equal(validatePoll("q", ["a", "x".repeat(101)]).ok, false);
  assert.equal(validatePoll("q", ["a", "  "]).ok, false);
});

await t("sendPollBody is NON-anonymous, carries thread and multiple, options as {text}", () => {
  const b = sendPollBody({ chatId: "-100", question: "q", options: OPTS, multiple: false, threadId: 27 });
  assert.equal(b.is_anonymous, false);
  assert.equal(b.allows_multiple_answers, false);
  assert.equal(b.message_thread_id, 27);
  assert.deepEqual(b.options, [{ text: "Approve" }, { text: "Deny" }, { text: "Later" }]);
  assert.equal("message_thread_id" in sendPollBody({ chatId: "1", question: "q", options: OPTS, multiple: true }), false);
  assert.equal(sendPollBody({ chatId: "1", question: "q", options: OPTS, multiple: true }).allows_multiple_answers, true);
});

await t("pollIdsFrom reads message_id and poll.id", () => {
  assert.deepEqual(pollIdsFrom({ message_id: 555, poll: { id: "P1" } }), { messageId: 555, pollId: "P1" });
  assert.deepEqual(pollIdsFrom(undefined), { messageId: null, pollId: null });
});

await t("registerPollWithRelay posts chat, thread, message id, question and options with the relay bearer; never throws", async () => {
  const seen: Seen[] = [];
  const info = { pollId: "P1", chatId: "-100123", threadId: 27, messageId: 555, question: "q", options: OPTS };
  assert.equal(await registerPollWithRelay({ base: "http://r", token: "tok" }, info, stub(async () => reply(200), seen)), "relay: registered");
  assert.equal(seen[0].url, "http://r/polls/register");
  assert.equal((seen[0].init.headers as Record<string, string>).authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { poll_id: "P1", chat_id: -100123, thread_id: 27, message_id: 555, question: "q", options: OPTS });
  assert.equal(await registerPollWithRelay(null, info), "relay: not configured");
  assert.match(await registerPollWithRelay({ base: "http://r", token: "t" }, info, stub(async () => reply(401))), /http 401/);
  assert.match(await registerPollWithRelay({ base: "http://r", token: "t" }, info, stub(async () => { throw new Error("down"); })), /unreachable/);
});

await t("mirror publishPoll posts a real poll to /c3/publish/poll, linked to the Telegram poll", async () => {
  const seen: Seen[] = [];
  const m = createChatMirror({ env: { C3_CHAT_PUBLISH_URL: "http://bridge:8887", C3_PUBLISH_TOKEN: "tok" }, retryEveryMs: 0, fetchImpl: stub(async () => reply(200, { mirrored: true }), seen) });
  const out = await m.publishPoll({ chatId: "-100123", threadId: 27, question: "q", options: OPTS, multiple: false, telegramPollId: Promise.resolve("tg-1") });
  assert.equal(out.status, "ok");
  assert.equal(seen[0].url, "http://bridge:8887/c3/publish/poll");
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, "Bearer tok");
  const b = JSON.parse(String(seen[0].init.body));
  assert.deepEqual({ ...b, publish_id: "x", poll_id: "x" }, { publish_id: "x", poll_id: "x", chat_id: "-100123", thread_id: 27, telegram_poll_id: "tg-1", question: "q", options: OPTS, multiple: false });
  assert.equal(b.publish_id, b.poll_id);
  assert.equal(out.pollId, b.poll_id);
});

await t("a Telegram poll id that never comes does not hold the mirror back; failures stay isolated", async () => {
  const seen: Seen[] = [];
  const m = createChatMirror({ env: { C3_CHAT_PUBLISH_URL: "http://b", C3_PUBLISH_TOKEN: "tok" }, retryEveryMs: 0, linkWaitMs: 20, fetchImpl: stub(async () => reply(200, { mirrored: true }), seen) });
  const out = await m.publishPoll({ chatId: "1", question: "q", options: OPTS, multiple: true, telegramPollId: new Promise(() => {}) });
  assert.equal(out.status, "ok");
  assert.equal(JSON.parse(String(seen[0].init.body)).telegram_poll_id, null);
  const down = createChatMirror({ env: { C3_CHAT_PUBLISH_URL: "http://b", C3_PUBLISH_TOKEN: "tok" }, retryEveryMs: 0, fetchImpl: stub(async () => { throw new Error("x"); }) });
  const o2 = await down.publishPoll({ chatId: "1", question: "q", options: OPTS, multiple: false });
  assert.equal(o2.status, "failed");
  assert.equal(down.queueSize(), 1, "a retryable failure is queued with the same publish_id");
  const off = createChatMirror({ env: {}, retryEveryMs: 0 });
  assert.equal((await off.publishPoll({ chatId: "1", question: "q", options: OPTS, multiple: false })).status, "skipped");
});

await t("telegram.ts registers the tool, uses sendPoll with the non-anonymous body and sends details as \"details\" (static check)", () => {
  const src = readFileSync(new URL("./mcp/tools/telegram.ts", import.meta.url), "utf8");
  assert.match(src, /"devops\.telegram\.send_poll"/);
  for (const p of ["question: z.string()", "options: z.array(z.string()).min(2).max(10)", "allows_multiple_answers: z.boolean().optional()", "chat_id: z.string().optional()", "thread_id: z.number().int().optional()", "details_file: z.string().optional()"]) assert.ok(src.includes(p), p);
  assert.match(src, /tgPost\("sendPoll", sendPollBody\(/);
  assert.equal((src.match(/caption: "details"/g) ?? []).length, 4, "details caption on the upload, its unthreaded retry, the Cloud Chat mirror and the C3 Bot feed (#2092)");
  assert.match(src, /chatMirror\(\)\.publishPoll\(/);
  assert.match(src, /registerPollWithRelay\(/);
  assert.ok(!/is_anonymous:\s*true/.test(src));
});

console.log(`${n} tests passed`);
