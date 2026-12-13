import type { HttpResult } from "../shared/http.js";

// #2105 fetch-based request for calls that carry a credential (Umami login/JWT, Matomo token_auth): the body and
// headers never reach a process argument list (shared rawHttpRequest passes them to curl as argv, visible in ps).
// Same HttpResult shape as rawHttpRequest. Lives here, not in the shared tree, so this fix ships only this service.
export async function httpFetch(
  method: string,
  url: string,
  body?: string,
  timeout = 30_000,
  headers: Record<string, string> = {},
  contentType = "application/json",
): Promise<HttpResult> {
  try {
    const r = await fetch(url, {
      method,
      headers: body !== undefined ? { "Content-Type": contentType, ...headers } : headers,
      body,
      signal: AbortSignal.timeout(timeout),
    });
    const raw = (await r.text()).trim();
    let data: unknown = raw;
    try { data = JSON.parse(raw); } catch { /* keep as string */ }
    return { ok: r.status >= 200 && r.status < 400, status: r.status, data, raw, error: r.status >= 400 ? `HTTP ${r.status}` : undefined };
  } catch (e) {
    return { ok: false, status: 0, data: null, raw: "", error: e instanceof Error ? e.message : String(e) };
  }
}
