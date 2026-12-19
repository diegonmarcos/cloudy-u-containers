// contract.mjs — reads the ONE endpoint declaration out of build.json.
//
// build.json is COPYed to /app/build.json by the image-wrapper generator
// (cloud-ship-container-step-build-docker.sh), so the block the service serves
// at GET /git/endpoints is byte-for-byte the block declared in build.json's
// `runtime`. There is deliberately no second copy of the route list anywhere in
// this tree — a drifting duplicate is how a client ends up dialling something
// the service never deployed (#371).
//
// Pure apart from the one file read, and the path is injectable so the tester
// can load the repo's build.json without being in the container.

import { readFileSync } from 'node:fs';

export function loadRuntime(buildJsonPath) {
  const raw = JSON.parse(readFileSync(buildJsonPath, 'utf8'));
  const rt = raw.runtime;
  if (!rt || !Array.isArray(rt.endpoints) || rt.endpoints.length === 0) {
    // Fail loudly at startup. A service that served an empty contract would be
    // indistinguishable from one with no routes, and the client would read the
    // empty list as "nothing available" rather than "this is broken".
    throw new Error('build.json runtime.endpoints is missing or empty');
  }
  if (typeof rt.base_path !== 'string' || !rt.base_path.startsWith('/')) {
    throw new Error('build.json runtime.base_path must be an absolute path');
  }
  for (const e of rt.endpoints) {
    if (!e.method || !e.path || !e.auth) {
      throw new Error(`build.json runtime.endpoints entry missing method/path/auth: ${JSON.stringify(e)}`);
    }
    if (!e.path.startsWith(rt.base_path)) {
      throw new Error(`endpoint ${e.path} does not sit under base_path ${rt.base_path}`);
    }
  }
  // The commits/runs allow-list. Checked here so a malformed block refuses to
  // start instead of 500ing the first feed request.
  const f = rt.feeds;
  if (!f || !Array.isArray(f.repos) || f.repos.length === 0
      || !f.repos.every((r) => typeof r === 'string' && /^[^/]+\/[^/]+$/.test(r))) {
    throw new Error('build.json runtime.feeds.repos must be a non-empty list of "owner/repo"');
  }
  if (!(f.cache_ttl_s > 0) || !Number.isInteger(f.max_per_page) || f.max_per_page < 1 || f.max_per_page > 100) {
    throw new Error('build.json runtime.feeds needs cache_ttl_s > 0 and max_per_page in 1..100');
  }
  // #2201: the paging bounds of the commits depth and the releases route.
  if (!Number.isInteger(f.commit_depth_max) || f.commit_depth_max < 1 || f.commit_depth_max > 5000
      || !Number.isInteger(f.release_pages_max) || f.release_pages_max < 1 || f.release_pages_max > 50) {
    throw new Error('build.json runtime.feeds needs commit_depth_max in 1..5000 and release_pages_max in 1..50');
  }
  const q = rt.ci_queues;
  if (!q || !(q.cache_ttl_s >= 30 && q.cache_ttl_s <= 60) || !Number.isInteger(q.runs_pages_max) || q.runs_pages_max < 1 || q.runs_pages_max > 20
      || !Number.isInteger(q.max_runs_with_jobs) || q.max_runs_with_jobs < 0 || q.max_runs_with_jobs > 200
      || !/^http:\/\/[^/]+$/.test(q.dagu?.base || '') || !/^\/api\/v[0-9]+$/.test(q.dagu?.api_path || '')
      || !/^https:\/\/[^/]+$/.test(q.dagu?.public_url || '') || !(q.dagu?.timeout_ms > 0)) {
    throw new Error('build.json runtime.ci_queues needs cache_ttl_s 30..60, runs_pages_max, max_runs_with_jobs and dagu {base, api_path, public_url, timeout_ms}');
  }
  // P6 (#2140): the job-log tail bound. Required, so a block without it refuses to start.
  if (!Number.isInteger(f.max_log_bytes) || f.max_log_bytes < 1024 || f.max_log_bytes > 16 * 1024 * 1024) {
    throw new Error('build.json runtime.feeds.max_log_bytes must be an integer in 1024..16777216');
  }
  // The session path admits exactly the declared users; an empty or missing
  // list must stop the service, not quietly admit nobody (or everybody).
  const s = rt.authelia?.session;
  if (!s || !/^https:\/\//.test(s.verify_url || '') || !/^https:\/\/[^/]+$/.test(s.public_url || '')
      || !Array.isArray(s.users) || s.users.length === 0 || !(s.timeout_ms > 0)) {
    throw new Error('build.json runtime.authelia.session needs verify_url, public_url (origin), users[] and timeout_ms');
  }
  if (!/^https:\/\/[^/]+$/.test(rt.upstream?.git_base || '')) {
    throw new Error('build.json runtime.upstream.git_base must be an https origin');
  }
  return rt;
}

/**
 * Turn a declared path into the local path the server matches on.
 *
 * Caddy's `handle_path /git/*` strips the prefix before proxying, so the
 * container sees `/repos`, not `/git/repos`. The declared contract stays in the
 * caller's terms (what the phone dials) and this is the single place the two
 * spellings are reconciled.
 */
export function localPath(declaredPath, basePath) {
  const stripped = declaredPath.slice(basePath.length);
  return stripped === '' ? '/' : stripped;
}

/** Declared routes as `METHOD local/path`, the shape index.mjs registers. */
export function localRoutes(runtime) {
  return runtime.endpoints.map((e) => `${e.method} ${localPath(e.path, runtime.base_path)}`);
}
