// errclass.ts — names WHY a backend leg failed, as a short tag in front of the SDK's message (#1874).
// fetch() reports a refused connection, a reset, a failed lookup and a connect timeout all as "fetch failed";
// the real reason is only in err.cause.code, so without the tag the parity sampler cannot compare the two
// routers' failures by class. No SDK import, so it runs under `node --test`.

export function errorTag(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null | undefined;
  if (!e || typeof e !== "object") return "";
  // StreamableHTTPError carries the HTTP status in `code`.
  if (typeof e.code === "number" && e.code >= 500 && e.code <= 599) return `[HTTP ${e.code}] `;
  // McpError RequestTimeout (-32001), or an aborted fetch.
  if (e.code === -32001 || e.name === "TimeoutError" || e.name === "AbortError") return "[TIMEOUT] ";
  const cause = e.cause?.code;
  return typeof cause === "string" && /^[A-Z0-9_]+$/.test(cause) ? `[${cause}] ` : "";
}
