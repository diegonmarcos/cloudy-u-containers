// #2092 P1: the THIRD independent sink of every c3-bot publication: the C3 Bot feed of the c3bot-relay (Cloud SI reads it directly,
// no Mattermost). POST {C3BOT_RELAY_URL}/feed/publish (text, poll) and /feed/publish/file (raw body), bearer C3BOT_RELAY_TOKEN
// (the same relay config telegram-relay.ts uses; .secrets only). Same contract as chat-mirror.ts: runs in parallel with Telegram and
// the Cloud Chat mirror, has its own timeout, NEVER throws, answers one `c3-feed: ok|skipped|failed: <reason>` line, and a retryable
// failure goes to a bounded retry queue that re-sends with the SAME publish id (the relay stores an id once, so a late retry is harmless).
// No imports but node:crypto: runs without node_modules.

import { randomUUID } from "node:crypto";
import type { MirrorOutcome } from "./chat-mirror.js";

export const FEED_TEXT_TIMEOUT_MS = 5_000;
export const FEED_FILE_TIMEOUT_MS = 30_000;
export const FEED_QUEUE_MAX = 200;
export const FEED_LINK_WAIT_MS = 3_000;
export const FEED_QUEUE_MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ATTEMPTS = 8;

export interface FeedConfig { base: string; token: string }

/**
 * #2103 P1a the relay's default address: the OWNED mesh record c3bot-relay (10.0.0.6) with its port. The former port-less
 * c3bot-relay-http-3119 name had no owned record, reached the hub, and the hub's 308 to https dropped the bearer (RC1).
 */
export const RELAY_DEFAULT = "http://c3bot-relay.mesh.diegonmarcos.com:3119";

export function feedConfig(env: Record<string, string | undefined>): FeedConfig | null {
  const token = (env.C3BOT_RELAY_TOKEN ?? env.C3BOT_RELAY_TOKEN_MCP ?? "").trim();
  if (!token) return null;
  const base = (env.C3BOT_RELAY_URL ?? RELAY_DEFAULT).trim().replace(/\/+$/, "");
  return { base, token };
}

type Job =
  | { kind: "text"; id: string; chatId: string; threadId?: number; text: string; attempts: number }
  | { kind: "poll"; id: string; chatId: string; threadId?: number; question: string; options: string[]; multiple: boolean; telegramPollId: string | null; attempts: number }
  | { kind: "file"; id: string; chatId: string; threadId?: number; filename: string; caption: string; bytes: Uint8Array; attempts: number };

export interface FeedSink {
  publishText(a: { chatId: string; threadId?: number; text: string }): Promise<MirrorOutcome>;
  publishPoll(a: { chatId: string; threadId?: number; question: string; options: string[]; multiple: boolean; telegramPollId?: Promise<string | null> }): Promise<MirrorOutcome>;
  publishFile(a: { chatId: string; threadId?: number; filename: string; caption?: string; bytes: Uint8Array }): Promise<MirrorOutcome>;
  drain(): Promise<number>;
  queueSize(): number;
}

export function createFeedSink(opts: {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  textTimeoutMs?: number;
  fileTimeoutMs?: number;
  linkWaitMs?: number;
  queueMax?: number;
  retryEveryMs?: number;
} = {}): FeedSink {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetchImpl ?? fetch;
  const textTimeout = opts.textTimeoutMs ?? FEED_TEXT_TIMEOUT_MS;
  const fileTimeout = opts.fileTimeoutMs ?? FEED_FILE_TIMEOUT_MS;
  const queueMax = opts.queueMax ?? FEED_QUEUE_MAX;
  const retryEvery = opts.retryEveryMs ?? 30_000;
  const linkWait = opts.linkWaitMs ?? FEED_LINK_WAIT_MS;
  const queue: Job[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function attempt(job: Job): Promise<{ out: MirrorOutcome; retry: boolean }> {
    const cfg = feedConfig(env);
    if (!cfg) return { out: { status: "skipped", reason: "not configured" }, retry: false };
    try {
      let res: Response;
      const auth = { Authorization: `Bearer ${cfg.token}` };
      if (job.kind === "file") {
        const q = new URLSearchParams({ id: job.id, chat_id: job.chatId, filename: job.filename, caption: Buffer.from(job.caption, "utf8").toString("base64") });
        if (job.threadId !== undefined) q.set("thread_id", String(job.threadId));
        res = await doFetch(`${cfg.base}/feed/publish/file?${q}`, { method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: new Blob([job.bytes]), redirect: "error", signal: AbortSignal.timeout(fileTimeout) });
      } else {
        const body = job.kind === "text"
          ? { id: job.id, kind: "text", chat_id: job.chatId, thread_id: job.threadId ?? null, text: job.text }
          : { id: job.id, kind: "poll", chat_id: job.chatId, thread_id: job.threadId ?? null, question: job.question, options: job.options, multiple: job.multiple, telegram_poll_id: job.telegramPollId };
        res = await doFetch(`${cfg.base}/feed/publish`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(textTimeout) });
      }
      if (res.status === 401 || res.status === 403) return { out: { status: "failed", reason: "unauthorized (check C3BOT_RELAY_TOKEN)" }, retry: false };
      if (res.status === 429 || res.status >= 500) return { out: { status: "failed", reason: `http ${res.status}` }, retry: true };
      if (!res.ok) return { out: { status: "failed", reason: `http ${res.status}` }, retry: false };
      const j = (await res.json().catch(() => ({}))) as { duplicate?: boolean };
      return { out: { status: "ok", reason: j.duplicate ? "duplicate" : "" }, retry: false };
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      return { out: { status: "failed", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable" }, retry: true };
    }
  }

  function enqueue(job: Job): string {
    if (job.kind === "file" && job.bytes.byteLength > FEED_QUEUE_MAX_FILE_BYTES) return "not queued: file too large to hold";
    if (queue.length >= queueMax) queue.shift();
    queue.push(job);
    schedule();
    return "queued for retry";
  }

  function schedule(): void {
    if (timer || retryEvery <= 0 || queue.length === 0) return;
    timer = setTimeout(() => { timer = null; void drain().finally(schedule); }, retryEvery);
    (timer as { unref?: () => void }).unref?.();
  }

  async function drain(): Promise<number> {
    let delivered = 0;
    while (queue.length > 0) {
      const job = queue[0];
      job.attempts++;
      const { out, retry } = await attempt(job);
      if (out.status === "failed" && retry && job.attempts < MAX_ATTEMPTS) break;
      queue.shift();
      if (out.status === "ok") delivered++;
    }
    return delivered;
  }

  async function run(job: Job): Promise<MirrorOutcome> {
    try {
      const { out, retry } = await attempt(job);
      if (out.status === "failed" && retry) return { status: "failed", reason: `${out.reason}, ${enqueue(job)}` };
      return out;
    } catch (e) {
      return { status: "failed", reason: `unexpected: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  return {
    publishText: (a) => run({ kind: "text", id: randomUUID(), chatId: a.chatId, threadId: a.threadId, text: a.text, attempts: 1 }),
    publishFile: (a) => run({ kind: "file", id: randomUUID(), chatId: a.chatId, threadId: a.threadId, filename: a.filename, caption: a.caption ?? "", bytes: a.bytes, attempts: 1 }),
    publishPoll: async (a) => {
      let telegramPollId: string | null = null;
      if (a.telegramPollId) {
        let t: ReturnType<typeof setTimeout> | undefined;
        telegramPollId = await Promise.race([a.telegramPollId.catch(() => null), new Promise<null>((r) => { t = setTimeout(() => r(null), linkWait); })]);
        clearTimeout(t);
      }
      return run({ kind: "poll", id: randomUUID(), chatId: a.chatId, threadId: a.threadId, question: a.question, options: a.options, multiple: a.multiple, telegramPollId, attempts: 1 });
    },
    drain,
    queueSize: () => queue.length,
  };
}

let shared: FeedSink | null = null;
/** The process-wide feed sink (one retry queue per process). */
export function feedSink(): FeedSink {
  return (shared ??= createFeedSink());
}
