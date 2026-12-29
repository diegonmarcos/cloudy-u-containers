// idempotency.ts (#2427): a tool call that carries an idempotency key runs once. A repeat of the same key for the same
// tool inside the window gets the first call's result (also while it is still running). A call that threw is forgotten,
// so it can be tried again. No key (a client that is not the router) = no change.
export const KEY_META = "c3/idempotencyKey"; // gitleaks:allow (a _meta field name, not a credential)
export const WINDOW_MS = 10 * 60_000;
const MAX = 500;
const seen = new Map<string, { at: number; result: unknown }>();

export function once<T>(tool: string, extra: unknown, run: () => T, now: number = Date.now()): T {
  const key = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.[KEY_META];
  if (typeof key !== "string" || !key) return run();
  const id = `${tool} ${key}`;
  const hit = seen.get(id);
  if (hit && now - hit.at < WINDOW_MS) return hit.result as T;
  const result = run();
  seen.set(id, { at: now, result });
  if (result instanceof Promise) result.catch(() => seen.delete(id));
  if (seen.size > MAX) seen.delete(seen.keys().next().value as string);
  return result;
}
