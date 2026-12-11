// #2087: devops.telegram.send_poll helpers. Pure (no imports, no module state) so test-telegram-poll.mts runs without node_modules.
// Telegram limits: question 1..300 chars, 2..10 options of 1..100 chars each. The poll is NON-anonymous so that the poll_answer
// update names the voter (an anonymous poll never reaches the bot as an answer).

export const POLL_MAX_QUESTION = 300;
export const POLL_MAX_OPTION = 100;
export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 10;

export type PollCheck = { ok: true } | { ok: false; error: string };

export function validatePoll(question: string, options: string[]): PollCheck {
  if (!question.trim()) return { ok: false, error: "question is empty" };
  if (question.length > POLL_MAX_QUESTION) return { ok: false, error: `question is ${question.length} chars; Telegram allows ${POLL_MAX_QUESTION}` };
  if (options.length < POLL_MIN_OPTIONS || options.length > POLL_MAX_OPTIONS) {
    return { ok: false, error: `${options.length} options; a poll needs ${POLL_MIN_OPTIONS} to ${POLL_MAX_OPTIONS}` };
  }
  for (let i = 0; i < options.length; i++) {
    if (!options[i].trim()) return { ok: false, error: `option ${i + 1} is empty` };
    if (options[i].length > POLL_MAX_OPTION) return { ok: false, error: `option ${i + 1} is ${options[i].length} chars; Telegram allows ${POLL_MAX_OPTION}` };
  }
  return { ok: true };
}

/** The sendPoll body. is_anonymous:false is the point of this tool; do not make it a parameter. */
export function sendPollBody(a: { chatId: string; question: string; options: string[]; multiple: boolean; threadId?: number }): Record<string, unknown> {
  const body: Record<string, unknown> = {
    chat_id: a.chatId,
    question: a.question,
    options: a.options.map((text) => ({ text })),
    is_anonymous: false,
    allows_multiple_answers: a.multiple,
  };
  if (a.threadId !== undefined) body.message_thread_id = a.threadId;
  return body;
}

/** message_id and poll id out of a sendPoll result (`result.message_id`, `result.poll.id`). */
export function pollIdsFrom(result: unknown): { messageId: number | null; pollId: string | null } {
  const r = (result ?? {}) as { message_id?: unknown; poll?: { id?: unknown } };
  return {
    messageId: typeof r.message_id === "number" ? r.message_id : null,
    pollId: typeof r.poll?.id === "string" ? r.poll.id : null,
  };
}

export interface PollInfo {
  pollId: string;
  chatId: string;
  threadId?: number;
  messageId: number | null;
  question: string;
  options: string[];
}

/**
 * Tell the c3bot-relay where the poll lives (POST {base}/polls/register, relay bearer): a Telegram `poll` update carries only the
 * question and options, never the chat, thread or message id. Never throws; the answer is one short status for the tool result.
 */
export async function registerPollWithRelay(
  cfg: { base: string; token: string } | null,
  info: PollInfo,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  if (!cfg) return "relay: not configured";
  try {
    const res = await fetchImpl(`${cfg.base}/polls/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({
        poll_id: info.pollId, chat_id: Number.isFinite(Number(info.chatId)) ? Number(info.chatId) : info.chatId,
        thread_id: info.threadId ?? null, message_id: info.messageId, question: info.question, options: info.options,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok ? "relay: registered" : `relay: failed: http ${res.status}`;
  } catch (e) {
    return `relay: failed: ${e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "unreachable"}`;
  }
}
