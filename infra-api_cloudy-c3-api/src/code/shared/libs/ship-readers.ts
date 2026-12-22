// #2137 Where GET /ship/progress reads from: git-proxy-api over the mesh (the mesh is the gate, the proxy holds the GitHub key,
// this service gets none), and GitHub directly only for what the proxy does not serve (compare) or when the proxy fails.
// Pure: both transports are injected. The feed (ship-progress-feed.ts) keeps asking for GitHub paths; they are mapped here.
import type { Readers } from "./ship-progress-feed.js";

export interface Transport { (path: string): Promise<Response> }

/** GitHub REST path -> git-proxy-api path (its /git base stripped, as ship-ingest-live.ts dials it); null = not served. */
export function proxyPath(path: string): string | null {
  let m = /^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/runs\?per_page=(\d+)$/.exec(path);
  if (m) return `/repos/${m[1]}/runs?workflow=${m[2]}&per_page=${m[3]}`;
  m = /^\/repos\/([^/]+\/[^/]+)\/commits\/main$/.exec(path);
  if (m) return `/repos/${m[1]}/commits?per_page=1`;
  m = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)\/jobs\b/.exec(path);
  if (m) return `/repos/${m[1]}/runs/${m[2]}/jobs`;
  m = /^\/repos\/([^/]+\/[^/]+)\/actions\/jobs\/(\d+)\/logs$/.exec(path);
  if (m) return `/repos/${m[1]}/jobs/${m[2]}/logs`;
  return null;
}

/** The proxy's answer in GitHub's shape, so the feed reads one shape from either source. */
export function asGitHub(path: string, body: any): any {
  if (/\/commits\/main$/.test(path)) return { sha: body?.commits?.[0]?.sha ?? "" };
  if (/\/workflows\/[^/]+\/runs\?/.test(path)) return { workflow_runs: (body?.runs ?? []).map((r: any) => ({ ...r, run_started_at: r.started_at })) };
  return body;
}

export function shipReaders(proxy: Transport, direct: Transport, note: (source: "proxy" | "github") => void = () => {}): Readers {
  const read = async <T>(path: string, parse: (r: Response, viaProxy: boolean) => Promise<T>): Promise<T> => {
    const mapped = proxyPath(path);
    if (mapped !== null) {
      try {
        const r = await proxy(mapped);
        if (!r.ok) throw new Error(`git-proxy ${r.status}`);
        const out = await parse(r, true);
        note("proxy");
        return out;
      } catch { /* fall back to GitHub below; its own error is what the caller sees */ }
    }
    const r = await direct(path);
    if (!r.ok) throw new Error(`github ${r.status} ${path.split("?")[0]}`);
    note("github");
    return parse(r, false);
  };
  return {
    json: (path) => read(path, async (r, viaProxy) => (viaProxy ? asGitHub(path, await r.json()) : r.json())),
    text: (path) => read(path, (r) => r.text()),
  };
}
