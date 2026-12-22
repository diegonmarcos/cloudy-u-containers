// #1978 where the published report BODIES are read from: git-proxy-api over the mesh first (the mesh is the gate and the proxy holds the
// read credential, so this service needs no GITHUB_TOKEN for the private cloud-data repo, like /ship/progress #2137), GitHub with the
// token only as the fallback when the proxy fails or cannot hand out the file. Pure: both transports are injected.
export interface Transport { (path: string): Promise<Response> }

export type BodyResult =
  | { ok: true; text: string; via: "proxy" | "github" }
  | { ok: false; status: number; error: string };

/** git-proxy-api answer of GET /repos/:o/:r/contents?path= for a file: base64 content (GitHub's contents API; empty above 1 MB). */
function decode(body: any): string | null {
  if (!body || body.type !== "file" || typeof body.content !== "string" || body.content === "") return null;
  if (body.encoding !== "base64") return null;
  return Buffer.from(body.content, "base64").toString("utf8");
}

export async function readReportBody(
  repo: string,
  path: string,
  proxy: Transport,
  direct: Transport | null,
): Promise<BodyResult> {
  let proxyStatus = 0;
  try {
    const r = await proxy(`/repos/${repo}/contents?path=${encodeURIComponent(path)}&ref=main`);
    proxyStatus = r.status;
    if (r.ok) {
      const text = decode(await r.json());
      if (text !== null) return { ok: true, text, via: "proxy" };
    } else if (r.status === 404) {
      return { ok: false, status: 404, error: "NOT_FOUND" };
    }
  } catch { /* the proxy is unreachable: GitHub below, if a token is configured */ }
  if (!direct) {
    return { ok: false, status: proxyStatus === 403 ? 501 : 502, error: proxyStatus === 403
      ? "git-proxy-api does not serve this repository (runtime.feeds.repos) and no GITHUB_TOKEN is configured"
      : `git-proxy-api could not read it (status ${proxyStatus || "unreachable"}) and no GITHUB_TOKEN is configured` };
  }
  const g = await direct(`/repos/${repo}/contents/${path}?ref=main`);
  if (g.status === 404) return { ok: false, status: 404, error: "NOT_FOUND" };
  if (!g.ok) return { ok: false, status: 502, error: `github: ${g.status}` };
  return { ok: true, text: await g.text(), via: "github" };
}
