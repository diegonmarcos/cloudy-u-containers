// upstream.mjs — the ONLY place the GitHub credential is allowed to appear,
// plus the redactor every outbound body is passed through.
//
// Pure: no imports, no I/O. index.mjs does the fetching; this module only
// builds URLs/headers and scrubs strings, which is what makes
// ../test-contract-and-authz.mjs able to assert the leak properties without a
// network, a token, or an npm install.

// Placeholder written into any string where a secret was found. Distinct and
// greppable so a leak that DID get redacted is still visible in a log.
export const REDACTED = '[redacted]';

/**
 * Outbound headers for api.github.com. This is the one function in the service
 * that embeds the token, and it is only ever used on a REQUEST we send.
 */
export function upstreamHeaders(token) {
  if (!token) throw new Error('upstreamHeaders: no GITHUB_TOKEN configured');
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'git-proxy-api',
  };
}

/**
 * Outbound headers for GitHub's smart-HTTP git endpoint (clone/fetch only).
 * GitHub takes a token as the Basic password there. Only the git protocol
 * headers are carried over from the caller — never its Cookie or its fleet
 * bearer, which are ours to verify and nobody's to forward.
 */
export const GIT_PASS_HEADERS = ['content-type', 'accept', 'git-protocol', 'content-encoding', 'user-agent'];
export function gitUpstreamHeaders(token, reqHeaders = {}) {
  if (!token) throw new Error('gitUpstreamHeaders: no GITHUB_TOKEN configured');
  const out = {};
  for (const h of GIT_PASS_HEADERS) if (reqHeaders[h]) out[h] = reqHeaders[h];
  out['user-agent'] ??= 'git-proxy-api';
  out['accept-encoding'] = 'identity';
  out.authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return out;
}

/** https://github.com/<owner>/<repo>.git/<suffix> — suffix is fixed by the route, never the caller. */
export function gitUrl(gitBase, owner, repo, suffix) {
  const seg = [owner, repo].map((s) => encodeURIComponent(s)).join('/');
  return `${gitBase}/${seg}.git/${suffix}`;
}

/**
 * Remove every configured secret from a string before it can reach a client.
 *
 * Applied to EVERY response body this service emits, not just the ones that
 * look risky. An upstream error message, a stack trace, a URL echoed back in a
 * 502 — any of them can carry a token, and the honest way to be sure is to
 * scrub unconditionally rather than to reason case by case about which path is
 * safe. Longest secret first so a token that contains another secret as a
 * substring cannot leave a readable tail behind.
 */
export function redactSecrets(value, secrets) {
  let out = typeof value === 'string' ? value : JSON.stringify(value);
  const list = (secrets || []).filter((s) => typeof s === 'string' && s.length >= 8);
  for (const s of [...list].sort((a, b) => b.length - a.length)) {
    out = out.split(s).join(REDACTED);
  }
  return out;
}

export function reposUrl(apiBase, page) {
  const p = Number.isInteger(page) && page > 0 ? page : 1;
  return `${apiBase}/user/repos?per_page=100&page=${p}&affiliation=owner,collaborator,organization_member`;
}

export function tarballUrl(apiBase, owner, repo, ref) {
  const seg = [owner, repo].map((s) => encodeURIComponent(s)).join('/');
  // No ref => GitHub uses the repo's default branch, which is exactly the
  // "just give me the repo" case and saves a round trip to look it up.
  return ref
    ? `${apiBase}/repos/${seg}/tarball/${encodeURIComponent(ref)}`
    : `${apiBase}/repos/${seg}/tarball`;
}

/** Project an upstream repo object down to the fields a client needs.
 *
 * A projection, not a passthrough: whatever GitHub adds to its schema later
 * cannot appear in our response, so no upstream field can become a leak. */
export function projectRepo(r) {
  return {
    full_name: r.full_name,
    owner: r.owner?.login,
    name: r.name,
    private: !!r.private,
    default_branch: r.default_branch,
    updated_at: r.updated_at,
    size_kb: r.size,
  };
}

// Owner/repo path segments, validated against GitHub's own naming rules. A
// request for `../../secrets` must be a 400 from us, never a URL we construct
// and dial.
const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

export function validName(s) {
  return typeof s === 'string' && NAME_RE.test(s) && s !== '.' && s !== '..';
}

// A git ref may contain slashes (feature/x) but never `..`, a leading dash, or
// the traversal shapes that would let a caller rewrite the upstream path.
export function validRef(s) {
  if (s === undefined || s === null || s === '') return true;
  if (typeof s !== 'string' || s.length > 255) return false;
  if (s.includes('..') || s.startsWith('-') || s.startsWith('/')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s);
}

// ── Read-only feeds: recent commits / workflow runs of a DECLARED repo ─────
// The allow-list is runtime.feeds.repos in build.json; these helpers only
// consult what they are handed.

/** GitHub names are case-insensitive, so the allow-list is too. */
export function repoDeclared(repos, owner, repo) {
  const want = `${owner}/${repo}`.toLowerCase();
  return (repos || []).some((r) => typeof r === 'string' && r.toLowerCase() === want);
}

/** `per_page` from the query, clamped to 1..max; default 5 (what the Store asks for). */
export function clampPerPage(raw, max) {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n)) return Math.min(5, max);
  return Math.min(Math.max(n, 1), max);
}

export const FEED_KINDS = {
  commits: { path: 'commits', list: (body) => body, project: projectCommit },
  runs: { path: 'actions/runs', list: (body) => body?.workflow_runs, project: projectRun },
};

export function feedUrl(apiBase, owner, repo, kind, perPage) {
  const seg = [owner, repo].map((s) => encodeURIComponent(s)).join('/');
  return `${apiBase}/repos/${seg}/${FEED_KINDS[kind].path}?per_page=${perPage}`;
}

export function projectCommit(c) {
  return {
    sha: c.sha,
    message: c.commit?.message,
    author: c.commit?.author?.name,
    author_login: c.author?.login,
    date: c.commit?.author?.date,
    html_url: c.html_url,
  };
}

export function projectRun(r) {
  return {
    name: r.name,
    display_title: r.display_title,
    status: r.status,
    conclusion: r.conclusion,
    created_at: r.created_at,
    html_url: r.html_url,
    path: r.path,
    // P6 (#2140): the fields a client needs to address and time a run.
    id: r.id,
    run_number: r.run_number,
    run_attempt: r.run_attempt,
    workflow_id: r.workflow_id,
    head_sha: r.head_sha,
    head_branch: r.head_branch,
    event: r.event,
    started_at: r.run_started_at,
    updated_at: r.updated_at,
    // GitHub carries no completed_at on a run: updated_at is the finish time once it is completed.
    completed_at: r.status === 'completed' ? r.updated_at : undefined,
  };
}

// ── Runs with filters, jobs, job logs, tree, contents (P6, #2140) ───────────
// All read-only, all behind the same feeds.repos allow-list and the same TTL
// cache. Every caller-supplied value is validated here BEFORE a URL is built, so
// none of them can rewrite the upstream path.

/** GitHub's run status / conclusion words accepted by the `status` filter. */
export const RUN_STATUSES = [
  'completed', 'action_required', 'cancelled', 'failure', 'neutral', 'skipped', 'stale', 'success',
  'timed_out', 'in_progress', 'queued', 'requested', 'waiting', 'pending',
];
export const validStatus = (s) => RUN_STATUSES.includes(s);

/** A workflow is addressed by its file name (ship.yml) or its numeric id. */
export function validWorkflow(s) {
  return typeof s === 'string' && (/^[0-9]{1,15}$/.test(s) || (validName(s) && /\.ya?ml$/.test(s)));
}

/** A run id / job id: digits only, short enough to stay an exact JS number. */
export const validNumericId = (s) => typeof s === 'string' && /^[0-9]{1,15}$/.test(s);

/** The `page` query: absent -> 1; anything but a positive integer <= 1000 is refused (null). */
export function parsePage(raw) {
  if (raw === null || raw === undefined || raw === '') return 1;
  if (!/^[0-9]{1,4}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 1000 ? n : null;
}

/** A repo-relative path: no traversal, no empty segment, no control, query or fragment characters. */
export function validPath(s) {
  if (s === undefined || s === null || s === '') return true;
  if (typeof s !== 'string' || s.length > 1024) return false;
  if (s.startsWith('/') || s.includes('\\') || /[\u0000-\u001f\u007f?#]/.test(s)) return false;
  return s.replace(/\/$/, '').split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

const encSeg = (s) => encodeURIComponent(s);
const repoSeg = (owner, repo) => [owner, repo].map(encSeg).join('/');

/** Filtered runs: the workflow filter moves to the per-workflow runs endpoint, as GitHub requires. */
export function runsFilteredUrl(apiBase, owner, repo, { workflow, branch, status, perPage, page }) {
  const base = workflow
    ? `${apiBase}/repos/${repoSeg(owner, repo)}/actions/workflows/${encSeg(workflow)}/runs`
    : `${apiBase}/repos/${repoSeg(owner, repo)}/actions/runs`;
  const q = [`per_page=${perPage}`, `page=${page}`];
  if (branch) q.push(`branch=${encSeg(branch)}`);
  if (status) q.push(`status=${encSeg(status)}`);
  return `${base}?${q.join('&')}`;
}

export function jobsUrl(apiBase, owner, repo, runId) {
  return `${apiBase}/repos/${repoSeg(owner, repo)}/actions/runs/${runId}/jobs?per_page=100`;
}

export function jobLogsUrl(apiBase, owner, repo, jobId) {
  return `${apiBase}/repos/${repoSeg(owner, repo)}/actions/jobs/${jobId}/logs`;
}

export function projectStep(s) {
  return {
    name: s.name, status: s.status, conclusion: s.conclusion, number: s.number,
    started_at: s.started_at, completed_at: s.completed_at,
  };
}

export function projectJob(j) {
  return {
    id: j.id,
    run_id: j.run_id,
    run_attempt: j.run_attempt,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    created_at: j.created_at,
    started_at: j.started_at,
    completed_at: j.completed_at,
    html_url: j.html_url,
    head_sha: j.head_sha,
    runner_name: j.runner_name,
    steps: Array.isArray(j.steps) ? j.steps.map(projectStep) : undefined,
  };
}

/** Upper bounds on the generic cache: entry count, and bytes per entry (bigger answers are served, not kept). */
export const JSON_CACHE_MAX = 64;
export const JSON_CACHE_ENTRY_MAX = 1024 * 1024;

/** The last `max` bytes of `buf`, never starting inside a UTF-8 sequence. */
export function tailBytes(buf, max) {
  if (buf.length <= max) return buf;
  let i = buf.length - max;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
  return buf.subarray(i);
}

/** redactSecrets for raw bytes: a log may not be valid UTF-8 and must not be re-encoded. */
export function redactBytes(buf, secrets) {
  const list = (secrets || []).filter((s) => typeof s === 'string' && s.length >= 8);
  let out = buf;
  for (const s of [...list].sort((a, b) => b.length - a.length)) {
    const needle = Buffer.from(s);
    const parts = [];
    let from = 0;
    for (let at = out.indexOf(needle, from); at !== -1; at = out.indexOf(needle, from)) {
      parts.push(out.subarray(from, at), Buffer.from(REDACTED));
      from = at + needle.length;
    }
    if (parts.length) { parts.push(out.subarray(from)); out = Buffer.concat(parts); }
  }
  return out;
}

export function treeUrl(apiBase, owner, repo, ref, recursive) {
  return `${apiBase}/repos/${repoSeg(owner, repo)}/git/trees/${encSeg(ref)}${recursive ? '?recursive=1' : ''}`;
}

export function projectTreeEntry(e) {
  return { path: e.path, type: e.type, mode: e.mode, sha: e.sha, size: e.size };
}

export function contentsUrl(apiBase, owner, repo, path, ref) {
  const p = (path || '').replace(/\/$/, '');
  const tail = p ? `/${p.split('/').map(encSeg).join('/')}` : '';
  return `${apiBase}/repos/${repoSeg(owner, repo)}/contents${tail}${ref ? `?ref=${encSeg(ref)}` : ''}`;
}

/** One directory entry or one file. download_url is dropped on purpose: for a private repo it carries a token. */
export function projectContent(c) {
  return {
    type: c.type, name: c.name, path: c.path, sha: c.sha, size: c.size, html_url: c.html_url,
    encoding: c.encoding, content: c.content, target: c.target, submodule_git_url: c.submodule_git_url,
  };
}

// ── Release assets (#837 mesh mirror leg for fleet APKs) ────────────────────
// The phone's Store downloads fleet APKs from github.com release assets; when
// public DNS is gone (#831) it has no leg left. This route streams the same
// asset from GitHub server-side, so the phone only needs the mesh.

/** GET /repos/:o/:r/releases/tags/:tag — the release whose assets we resolve by name. */
export function releaseByTagUrl(apiBase, owner, repo, tag) {
  const seg = [owner, repo].map((s) => encodeURIComponent(s)).join('/');
  return `${apiBase}/repos/${seg}/releases/tags/${encodeURIComponent(tag)}`;
}

/** The asset download URL (Accept: application/octet-stream -> 302 to the CDN). */
export function releaseAssetUrl(apiBase, owner, repo, id) {
  const seg = [owner, repo].map((s) => encodeURIComponent(s)).join('/');
  return `${apiBase}/repos/${seg}/releases/assets/${encodeURIComponent(String(id))}`;
}

/** A tag is one path segment here: a ref that never contains a slash. */
export function validTag(s) {
  return typeof s === 'string' && s !== '' && !s.includes('/') && validRef(s);
}

/** Only the transfer headers a resumable download needs travel back. */
export const ASSET_PASS_HEADERS = ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

/** A Range header we forward: bytes=a-b / bytes=a- / bytes=-n, single range only. */
export function validRange(h) {
  return typeof h === 'string' && /^bytes=(\d+-\d*|-\d+)$/.test(h.trim());
}

// ── Mesh-only access (#837) ──────────────────────────────────────────────────
// A route declared auth "mesh" is served WITHOUT an Authelia credential only
// when the request came straight over wg0: the source address is inside
// runtime.mesh.cidrs AND no reverse proxy touched it (Caddy always sets
// X-Forwarded-For / X-Forwarded-Host). Anything that arrived through the
// public edge is judged exactly like an `authelia` route, so off-mesh access
// is unchanged: the edge forward_auth still gates it and so do we.

function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function ipv6ToBig(ip) {
  let s = ip.toLowerCase().split('%')[0];
  if (s.includes('.')) return null; // v4-mapped handled by the caller
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array(Math.max(fill, 0)).fill('0'), ...tail];
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.reduce((acc, x) => (acc << 16n) + BigInt(parseInt(x, 16)), 0n);
}

export function inCidr(addr, cidr) {
  if (typeof addr !== 'string' || typeof cidr !== 'string') return false;
  let a = addr.trim();
  const m4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (m4) a = m4[1];
  const [net, bitsRaw] = cidr.trim().split('/');
  if (net.includes(':') !== a.includes(':')) return false;
  if (a.includes(':')) {
    const bits = Number(bitsRaw ?? 128);
    const x = ipv6ToBig(a); const n = ipv6ToBig(net);
    if (x === null || n === null || !(bits >= 0 && bits <= 128)) return false;
    const sh = BigInt(128 - bits);
    return (x >> sh) === (n >> sh);
  }
  const bits = Number(bitsRaw ?? 32);
  const x = ipv4ToInt(a); const n = ipv4ToInt(net);
  if (x === null || n === null || !(bits >= 0 && bits <= 32)) return false;
  if (bits === 0) return true;
  const mask = (~0 << (32 - bits)) >>> 0;
  return ((x & mask) >>> 0) === ((n & mask) >>> 0);
}

/** True when the request is a direct wg0 dial, never one relayed by a proxy. */
export function isDirectMesh(remoteAddr, headers, cidrs) {
  const h = headers || {};
  if (h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-real-ip'] || h.forwarded || h.via) return false;
  return (cidrs || []).some((c) => inCidr(remoteAddr, c));
}

// ── Commits to a declared depth, releases with every asset (ticket #2201: Cloud C3 Stores reads GitHub only through here) ──
/** The `depth` query of the commits route: absent -> null (the shared feed); an integer 1..max, else false. */
export function parseDepth(raw, max) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (!/^[0-9]{1,5}$/.test(raw)) return false;
  const n = Number(raw);
  return n >= 1 && n <= max ? n : false;
}

export function commitsPageUrl(apiBase, owner, repo, page) {
  return `${apiBase}/repos/${repoSeg(owner, repo)}/commits?per_page=100&page=${page}`;
}

export function releasesPageUrl(apiBase, owner, repo, page) {
  return `${apiBase}/repos/${repoSeg(owner, repo)}/releases?per_page=100&page=${page}`;
}

export function releaseAssetsPageUrl(apiBase, owner, repo, releaseId, page) {
  return `${apiBase}/repos/${repoSeg(owner, repo)}/releases/${releaseId}/assets?per_page=100&page=${page}`;
}

export function projectAsset(a) {
  return {
    id: a.id, name: a.name, size: a.size, content_type: a.content_type, state: a.state,
    download_count: a.download_count, created_at: a.created_at, updated_at: a.updated_at,
    browser_download_url: a.browser_download_url, digest: a.digest,
  };
}

export function projectRelease(r, assets) {
  return {
    id: r.id, tag_name: r.tag_name, name: r.name, draft: !!r.draft, prerelease: !!r.prerelease,
    target_commitish: r.target_commitish, created_at: r.created_at, published_at: r.published_at,
    html_url: r.html_url, body: r.body, assets: assets.map(projectAsset),
  };
}
