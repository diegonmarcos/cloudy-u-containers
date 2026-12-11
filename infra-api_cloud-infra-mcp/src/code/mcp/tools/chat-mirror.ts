// #2082 C5: mirror what the c3-bot publishes on Telegram into the Cloud Chat group of the same forum topic.
// POST {C3_CHAT_PUBLISH_URL}/c3/publish (text) and /c3/publish/file (raw body) on the Mattermost bridge, bearer C3_PUBLISH_TOKEN
// (.secrets only). The Telegram call stays the source of truth for the tool result: the mirror runs in parallel, has its own
// timeout (5 s text, 60 s file), NEVER throws, and only appends one line `cloud-chat: ok|skipped|failed: <reason>`.
// A retryable failure (network, timeout, 5xx, 429, bridge not ready) goes to a bounded retry queue (200) that re-sends with the
// SAME publish_id, so the bridge's dedupe makes a late retry harmless. No imports: runs without node_modules.

import { randomUUID } from "node:crypto";

export type MirrorStatus = "ok" | "skipped" | "failed";
export interface MirrorOutcome { status: MirrorStatus; reason: string }
export interface MirrorConfig { url: string; token: string }

export const TEXT_TIMEOUT_MS = 5_000;
export const FILE_TIMEOUT_MS = 60_000;
export const QUEUE_MAX = 200;
export const LINK_WAIT_MS = 3_000;
export const QUEUE_MAX_FILE_BYTES = 5 * 1024 * 1024; // a bigger file is not held in memory for a retry
const MAX_ATTEMPTS = 8;

export function mirrorConfig(env: Record<string, string | undefined>): MirrorConfig | null {
  const url = (env.C3_CHAT_PUBLISH_URL ?? "").trim().replace(/\/+$/, "");
  const token = (env.C3_PUBLISH_TOKEN ?? "").trim();
  return url && token ? { url, token } : null;
}

export function formatLine(o: MirrorOutcome): string {
  return o.status === "ok" && !o.reason ? "cloud-chat: ok" : `cloud-chat: ${o.status}: ${o.reason}`;
}

/** #2092 the third sink's line (c3-feed.ts has no value imports, so the formatter lives here beside formatLine). */
export function formatFeedLine(o: MirrorOutcome): string {
  return o.status === "ok" && !o.reason ? "c3-feed: ok" : `c3-feed: ${o.status}: ${o.reason}`;
}

type Job =
  | { kind: "text"; publishId: string; chatId: string; threadId?: number; text: string; attempts: number }
  | { kind: "poll"; publishId: string; chatId: string; threadId?: number; question: string; options: string[]; multiple: boolean; telegramPollId?: string | null; attempts: number }
  | { kind: "file"; publishId: string; chatId: string; threadId?: number; filename: string; caption: string; bytes: Uint8Array; attempts: number };

export interface ChatMirror {
  publishText(a: { chatId: string; threadId?: number; text: string }): Promise<MirrorOutcome>;
  /**
   * #2087: a real poll (bridge POST /c3/publish/poll), not text. `telegramPollId` is awaited at most LINK_WAIT_MS so the request
   * still starts in parallel with Telegram; without the id the two polls are linked by the shared publish_id/poll_id.
   */
  publishPoll(a: { chatId: string; threadId?: number; question: string; options: string[]; multiple: boolean; telegramPollId?: Promise<string | null> }): Promise<MirrorOutcome & { pollId: string }>;
  publishFile(a: { chatId: string; threadId?: number; filename: string; caption?: string; bytes: Uint8Array }): Promise<MirrorOutcome>;
  /** One pass over the retry queue (oldest first); stops at the first retryable failure. Returns how many were delivered. */
  drain(): Promise<number>;
  queueSize(): number;
}

export function createChatMirror(opts: {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  textTimeoutMs?: number;
  fileTimeoutMs?: number;
  linkWaitMs?: number;
  queueMax?: number;
  /** ms between automatic drain passes; 0 disables the timer (tests call drain()). */
  retryEveryMs?: number;
} = {}): ChatMirror {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetchImpl ?? fetch;
  const textTimeout = opts.textTimeoutMs ?? TEXT_TIMEOUT_MS;
  const fileTimeout = opts.fileTimeoutMs ?? FILE_TIMEOUT_MS;
  const queueMax = opts.queueMax ?? QUEUE_MAX;
  const retryEvery = opts.retryEveryMs ?? 30_000;
  const linkWait = opts.linkWaitMs ?? LINK_WAIT_MS;
  const queue: Job[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  // Returns the outcome and whether a retry could help.
  async function attempt(job: Job): Promise<{ out: MirrorOutcome; retry: boolean }> {
    const cfg = mirrorConfig(env);
    if (!cfg) return { out: { status: "skipped", reason: "not configured" }, retry: false };
    try {
      let res: Response;
      if (job.kind === "text") {
        res = await doFetch(`${cfg.url}/c3/publish`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({ publish_id: job.publishId, chat_id: job.chatId, thread_id: job.threadId ?? null, text: job.text }),
          signal: AbortSignal.timeout(textTimeout),
        });
      } else if (job.kind === "poll") {
        res = await doFetch(`${cfg.url}/c3/publish/poll`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({
            publish_id: job.publishId, poll_id: job.publishId, chat_id: job.chatId, thread_id: job.threadId ?? null,
            telegram_poll_id: job.telegramPollId ?? null, question: job.question, options: job.options, multiple: job.multiple,
          }),
          signal: AbortSignal.timeout(textTimeout),
        });
      } else {
        const q = new URLSearchParams({ publish_id: job.publishId, chat_id: job.chatId, filename: job.filename });
        if (job.threadId !== undefined) q.set("thread_id", String(job.threadId));
        res = await doFetch(`${cfg.url}/c3/publish/file?${q}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            Authorization: `Bearer ${cfg.token}`,
            "X-C3-Caption-B64": Buffer.from(job.caption, "utf8").toString("base64"),
          },
          body: new Blob([job.bytes]),
          signal: AbortSignal.timeout(fileTimeout),
        });
      }
      if (res.status === 401 || res.status === 403) return { out: { status: "failed", reason: "unauthorized (check C3_PUBLISH_TOKEN)" }, retry: false };
      if (res.status === 503 || res.status === 429 || res.status >= 500) return { out: { status: "failed", reason: `http ${res.status}` }, retry: true };
      if (!res.ok) return { out: { status: "failed", reason: `http ${res.status}` }, retry: false };
      const j = (await res.json()) as { mirrored?: boolean; duplicate?: boolean; reason?: string; group?: string; topic?: string };
      if (j.mirrored === false) return { out: { status: "skipped", reason: j.reason ?? "not mirrored" }, retry: false };
      return { out: { status: "ok", reason: j.duplicate ? "duplicate" : "" }, retry: false };
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      const reason = name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable";
      return { out: { status: "failed", reason }, retry: true };
    }
  }

  function enqueue(job: Job): string {
    if (job.kind === "file" && job.bytes.byteLength > QUEUE_MAX_FILE_BYTES) return "not queued: file too large to hold";
    if (queue.length >= queueMax) queue.shift(); // bounded: the oldest entry makes room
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
      if (out.status === "failed" && retry && job.attempts < MAX_ATTEMPTS) break; // still down: keep the order, try later
      queue.shift(); // delivered, skipped, or a failure no retry can fix, or out of attempts
      if (out.status === "ok") delivered++;
    }
    return delivered;
  }

  async function run(job: Job): Promise<MirrorOutcome> {
    try {
      const { out, retry } = await attempt(job);
      if (out.status === "failed" && retry) return { status: "failed", reason: `${out.reason}, ${enqueue(job)}` };
      return out;
    } catch (e) { // attempt() does not throw; this is the never-throws guarantee, not an expected path
      return { status: "failed", reason: `unexpected: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  return {
    publishPoll: async (a) => {
      const publishId = randomUUID();
      let telegramPollId: string | null = null;
      if (a.telegramPollId) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        telegramPollId = await Promise.race([
          a.telegramPollId.catch(() => null),
          new Promise<null>((r) => { timer = setTimeout(() => r(null), linkWait); }),
        ]);
        clearTimeout(timer);
      }
      const out = await run({ kind: "poll", publishId, chatId: a.chatId, threadId: a.threadId, question: a.question, options: a.options, multiple: a.multiple, telegramPollId, attempts: 1 });
      return { ...out, pollId: publishId };
    },
    publishText: (a) => run({ kind: "text", publishId: randomUUID(), chatId: a.chatId, threadId: a.threadId, text: a.text, attempts: 1 }),
    publishFile: (a) => run({ kind: "file", publishId: randomUUID(), chatId: a.chatId, threadId: a.threadId, filename: a.filename, caption: a.caption ?? "", bytes: a.bytes, attempts: 1 }),
    drain,
    queueSize: () => queue.length,
  };
}

/**
 * Run the Telegram call and the other sinks in parallel (all started before any is awaited). The Telegram settlement is returned
 * untouched, so the tool result stays driven by Telegram; each other sink only becomes one line of `line`. One sink failing, throwing
 * or hanging never changes another sink's outcome (#2092: Telegram, Cloud Chat, and the C3 Bot feed are independent). Never throws.
 * `feed` (optional, #2092) is the third sink; its line follows the Cloud Chat one.
 */
export async function runWithMirror<T>(
  telegram: () => Promise<T>,
  mirror: () => Promise<MirrorOutcome>,
  feed?: () => Promise<MirrorOutcome>
): Promise<{ telegram: PromiseSettledResult<T>; line: string }> {
  const t = (async () => telegram())(); // Telegram first, then the sinks, all running before any is awaited
  const guard = (f: () => Promise<MirrorOutcome>) => (async (): Promise<MirrorOutcome> => {
    try { return await f(); } catch (e) { return { status: "failed", reason: `unexpected: ${e instanceof Error ? e.message : String(e)}` }; }
  })();
  const m = guard(mirror);
  const fd = feed ? guard(feed) : null;
  const [tg, mir, fed] = await Promise.allSettled([t, m, fd ?? Promise.resolve(null)]);
  const out = (r: PromiseSettledResult<MirrorOutcome | null>): MirrorOutcome => (r.status === "fulfilled" && r.value ? r.value : { status: "failed", reason: "unexpected" });
  const lines = [formatLine(out(mir))];
  if (fd) lines.push(formatFeedLine(out(fed)));
  return { telegram: tg, line: lines.join("\n") };
}

let shared: ChatMirror | null = null;
/** The process-wide mirror (one retry queue per process). */
export function chatMirror(): ChatMirror {
  return (shared ??= createChatMirror());
}
