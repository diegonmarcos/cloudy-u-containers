// #2214 M7 the Mail Intelligence service (cloud-mail-intel-api, oci-apps wg0) as methods of the `mail` tool:
// semantic and hybrid search (module search_semantic) and the knowledge graph built from the headers
// (module search_graph). This client has no dependency beyond Node, so its test runs without node_modules.
//
// The service answers ids, headers and snippets; a body is read with the existing mail_read method. The
// reasoning is done by whichever client holds the MCP session, so a question costs the service nothing.
// A module that is off answers `switched_off`, which is passed on as such (never an empty answer).

export interface IntelMethod {
  path: (p: Record<string, unknown>) => string;
  query: string[];
  describe: string;
}

export const INTEL_METHODS: Record<string, IntelMethod> = {
  mail_semantic_search: {
    path: () => "/v1/search",
    query: ["q", "mode", "folder", "from", "after", "limit"],
    describe: "search mail by meaning (mode semantic or hybrid; keyword also works), filters folder/from/after",
  },
  mail_graph_neighbors: {
    path: () => "/v1/graph/neighbors",
    query: ["node", "edge", "depth", "limit"],
    describe: "nodes within depth (1..3) of a node: an address, domain, person, thread or kind:key",
  },
  mail_graph_path: {
    path: () => "/v1/graph/path",
    query: ["a", "b", "max_depth"],
    describe: "the shortest chain of mails and people between two nodes (at most 6 hops)",
  },
  mail_graph_threads: {
    path: () => "/v1/graph/threads",
    query: ["node", "state", "limit"],
    describe: "threads a person, address or domain took part in; state awaiting_me or awaiting_them",
  },
  mail_thread: {
    path: (p) => `/v1/graph/thread/${encodeURIComponent(String(p.id ?? ""))}`,
    query: [],
    describe: "one thread: its messages oldest first with sender and recipients (ids and headers)",
  },
};

export class IntelError extends Error {
  kind: string;
  status: number;
  // explicit fields: Node's strip-only TypeScript (the test runner) has no parameter properties
  constructor(kind: string, message: string, status: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** The service base: MAIL_INTEL_URL (compose.nix, the service's wg0 address), never a public route. */
export function intelBase(): string {
  return (process.env.MAIL_INTEL_URL ?? "http://10.0.0.6:4193").replace(/\/+$/, "");
}

export function intelUrl(base: string, method: string, params: Record<string, unknown>): string {
  const m = INTEL_METHODS[method];
  if (!m) throw new Error(`Unknown intel method: ${method}`);
  const qs = new URLSearchParams();
  for (const k of m.query) {
    const v = params[k];
    if (v === undefined || v === null || v === "") continue;
    qs.set(k, String(v));
  }
  const q = qs.toString();
  return `${base}${m.path(params)}${q ? `?${q}` : ""}`;
}

export async function intelCall(method: string, params: Record<string, unknown>, base = intelBase(), timeoutMs = 15000): Promise<unknown> {
  const url = intelUrl(base, method, params);
  let resp: Response;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  } catch (e) {
    throw new IntelError("unreachable", `cloud-mail-intel-api unreachable at ${base}: ${(e as Error).message}`, 0);
  }
  const text = await resp.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!resp.ok) {
    const kind = body?.error?.type ?? `http_${resp.status}`;
    const msg = body?.error?.message ?? text.slice(0, 200);
    throw new IntelError(kind, msg, resp.status);
  }
  return body;
}

/** The MCP result of one method: the service's JSON, or its typed error as an error result. */
export async function intelResult(method: string, params: Record<string, unknown>, base = intelBase(), timeoutMs = 15000) {
  try {
    const v = await intelCall(method, params, base, timeoutMs);
    return { content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] };
  } catch (e) {
    if (e instanceof IntelError) {
      const why = e.kind === "switched_off" ? `switched off: ${e.message}` : `${e.kind}: ${e.message}`;
      return { content: [{ type: "text" as const, text: `(mail intelligence ${method}: ${why})` }], isError: true };
    }
    throw e;
  }
}
