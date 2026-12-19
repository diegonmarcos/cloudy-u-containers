// #2201 contract tests of the three Cloud C3 Stores read routes of git-proxy-api: commits to a declared depth, releases with every
// asset, GET /git/ci/queues. The real index.mjs is started against a stub GitHub + stub Dagu; no network.
//  Q  collectQueues (pure): lanes, github vs self-hosted attribution, waits, dagu, partial failures reported in read_error
//  C  commits depth paging and its bounds
//  R  releases: every page, every asset (an asset list that fills its embedded page is paged), declared repos only
//  S  stale-while-revalidate: after the TTL the cached copy is returned at once and ONE background refresh replaces it
//  L  live shape of /git/ci/queues, the 45 s cache, the mesh gate (a relayed request is refused), no credential in any answer
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectQueues, laneOf, unix } from './code/ci-queues.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD = join(HERE, '..', 'build.json');
const RT = JSON.parse(readFileSync(BUILD, 'utf8')).runtime;
const TOKEN = 'ghp_FAKE_queue_token_0123456789abcdef';
let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok   ' + name); };

// ── Q: pure ──
const NOW = Date.parse('2026-12-19T10:00:00Z');
const iso = (s) => new Date(NOW - s * 1000).toISOString();
const runsOf = {
  queued: [{ id: 3, run_number: 30, name: 'ship', display_title: 'ship it', created_at: iso(300), html_url: 'u3', path: '.github/workflows/ship.yml', head_branch: 'main', event: 'push' },
           { id: 2, run_number: 29, name: 'ci', display_title: 'ci', created_at: iso(100), html_url: 'u2', path: '.github/workflows/ci.yml', head_branch: 'main' }],
  in_progress: [{ id: 1, run_number: 28, name: 'ship', display_title: 'running', created_at: iso(900), run_started_at: iso(850), html_url: 'u1', path: '.github/workflows/ship.yml', head_branch: 'main' }],
};
const jobsOf = {
  3: [{ name: 'deploy', status: 'queued', runner_name: '', labels: ['self-hosted', 'oci-apps-ship'] }],
  2: [{ name: 'lint', status: 'queued', runner_name: '', labels: ['ubuntu-latest'] }],
  1: [{ name: 'deploy', status: 'in_progress', runner_name: 'oci-apps-ship-1', labels: ['self-hosted', 'oci-apps-ship'] }],
};
const wf = (txt) => ({ encoding: 'base64', content: Buffer.from(txt).toString('base64') });
function fakeGh(over = {}) {
  return async (url) => {
    if (over.fail && over.fail(url)) { const e = new Error('GitHub returned 403 for x'); e.upstreamStatus = 403; throw e; }
    let m;
    if ((m = /actions\/runs\?status=(\w+)&per_page=100&page=(\d+)/.exec(url))) return { workflow_runs: m[2] === '1' ? (runsOf[m[1]] ?? []) : [] };
    if ((m = /actions\/runs\/(\d+)\/jobs/.exec(url))) return { jobs: jobsOf[m[1]] ?? [] };
    if (/actions\/runners/.test(url)) return { runners: [{ name: 'oci-apps-ship-1', status: 'online', busy: true, labels: [{ name: 'self-hosted' }, { name: 'oci-apps-ship' }] }, { name: 'oci-apps-old', status: 'offline', busy: false, labels: [{ name: 'self-hosted' }, { name: 'oci-apps' }] }] };
    if (/contents\/\.github\/workflows\/ship\.yml/.test(url)) return wf('name: ship\nconcurrency:\n  group: ship-${{ github.ref_name }}\n  cancel-in-progress: false\n');
    if (/contents\/\.github\/workflows\/ci\.yml/.test(url)) return wf('name: ci\nconcurrency: ci-lane\n');
    return {};
  };
}
const CFG = { repos: ['o/r'], runs_pages_max: 3, max_runs_with_jobs: 40, dagu: { base: 'http://dagu', api_path: '/api/v1', public_url: 'https://wf.example', timeout_ms: 1000 } };
const dagu = async (u) => (u.endsWith('status=1') ? { dagRuns: [{ dagRunId: 'd1', name: 'health_mesh', scheduleTime: iso(120), startedAt: iso(110), tags: ['health'] }] }
  : { dagRuns: [{ dagRunId: 'd2', name: 'sync_secrets', scheduleTime: iso(30) }] });

await t('Q1 lane = the workflow file\'s concurrency group (block form, inline form, expressions resolved)', () => {
  assert.equal(laneOf('on: push\nconcurrency:\n  group: a-${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true\n', { name: 'W', head_branch: 'main' }), 'a-W-refs/heads/main');
  assert.equal(laneOf('concurrency: lane-x\n', {}), 'lane-x');
  assert.equal(laneOf('concurrency: { group: g1, cancel-in-progress: true }\n', {}), 'g1');
  assert.equal(laneOf('on: push\n', {}), null);
  assert.equal(laneOf('concurrency:\n  group: ${{ matrix.vm }}\n', {}), '${{ matrix.vm }}', 'an expression the API cannot resolve stays literal');
});
await t('Q2 github queue: queued + in_progress runs of the repo with jobs, waits, lanes, counts', async () => {
  const r = await collectQueues({ apiBase: 'https://x', now: NOW, gh: fakeGh(), dagu }, CFG);
  assert.equal(r.generated_at, Math.floor(NOW / 1000)); assert.equal(r.read_error, null);
  const g = r.queues.find((q) => q.id === 'github:o/r');
  assert.equal(g.kind, 'github'); assert.equal(g.runner, null); assert.equal(g.repo, 'o/r');
  assert.deepEqual(g.runs.map((x) => x.id), [2], 'only the run with a hosted job is in the github queue');
  assert.equal(g.queued, 1); assert.equal(g.running, 0); assert.equal(g.oldest_wait_s, 100);
  assert.deepEqual(g.lanes, [{ group: 'ci-lane', running: 0, queued: 1 }]);
  assert.deepEqual(g.runs[0].jobs, [{ name: 'lint', status: 'queued', runner_name: '', labels: ['ubuntu-latest'] }]);
});
await t('Q3 self-hosted queue per runner: running run by runner_name, queued run by labels; offline runner empty', async () => {
  const r = await collectQueues({ apiBase: 'https://x', now: NOW, gh: fakeGh(), dagu }, CFG);
  const s = r.queues.find((q) => q.id === 'runner:o/r:oci-apps-ship-1');
  assert.equal(s.kind, 'self-hosted'); assert.deepEqual(s.runner, { name: 'oci-apps-ship-1', status: 'online', busy: true, labels: ['self-hosted', 'oci-apps-ship'] });
  assert.deepEqual(s.runs.map((x) => [x.id, x.status]), [[3, 'queued'], [1, 'in_progress']]);
  assert.equal(s.running, 1); assert.equal(s.queued, 1); assert.equal(s.oldest_wait_s, 300);
  assert.equal(s.runs.find((x) => x.id === 1).wait_s, 50, 'in_progress wait = started - created');
  assert.deepEqual(s.lanes.map((l) => l.group).sort(), ['ship-main']);
  const off = r.queues.find((q) => q.id === 'runner:o/r:oci-apps-old');
  assert.equal(off.runner.status, 'offline'); assert.equal(off.runs.length, 0);
});
await t('Q4 dagu queue: running + queued DAG runs, unix times, no credential', async () => {
  const r = await collectQueues({ apiBase: 'https://x', now: NOW, gh: fakeGh(), dagu }, CFG);
  const d = r.queues.find((q) => q.kind === 'dagu');
  assert.deepEqual([d.running, d.queued, d.oldest_wait_s], [1, 1, 30]);
  assert.equal(d.runs.find((x) => x.id === 'd1').started_at, unix(iso(110)));
  assert.equal(d.runs.find((x) => x.id === 'd1').url, 'https://wf.example/dag-runs/health_mesh/d1');
});
await t('Q5 a failing read is reported in read_error and never hides the rest', async () => {
  const r = await collectQueues({ apiBase: 'https://x', now: NOW, gh: fakeGh({ fail: (u) => /actions\/runners/.test(u) }), dagu: async () => { throw new Error('boom'); } }, CFG);
  assert.match(r.read_error, /o\/r runners: GitHub returned 403/); assert.match(r.read_error, /dagu queued: boom/);
  assert.ok(r.queues.find((q) => q.id === 'github:o/r').runs.length === 1 && !r.queues.some((q) => q.kind === 'self-hosted'));
});
await t('Q6 the answer has exactly the documented keys', async () => {
  const r = await collectQueues({ apiBase: 'https://x', now: NOW, gh: fakeGh(), dagu }, CFG);
  assert.deepEqual(Object.keys(r), ['generated_at', 'read_error', 'queues']);
  const q = r.queues[0];
  assert.deepEqual(Object.keys(q), ['id', 'kind', 'label', 'repo', 'runner', 'running', 'queued', 'oldest_wait_s', 'lanes', 'runs']);
  assert.deepEqual(Object.keys(q.runs[0]), ['id', 'number', 'name', 'title', 'status', 'created_at', 'started_at', 'wait_s', 'lane', 'labels', 'jobs', 'url']);
});

// ── live: the real server against stubs ──
const hits = [];
let delayMs = 0;
const longList = (k, id) => Array.from({ length: k }, (_, i) => ({ id: id * 1000 + i, name: `a${i}.apk`, size: i, content_type: 'application/vnd.android.package-archive', state: 'uploaded', download_count: 0, created_at: 'c', updated_at: 'u', browser_download_url: `https://dl/${id}/a${i}.apk`, digest: `sha256:${id}-${i}` }));
const stub = createServer(async (req, res) => {
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const [path, qs = ''] = req.url.split('?');
  hits.push(req.url);
  const q = new URLSearchParams(qs);
  const js = (o, st = 200) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (path === '/repos/o/r/commits') {
    const page = Number(q.get('page') || 1);
    const total = 230;
    const from = (page - 1) * 100;
    return js(Array.from({ length: Math.max(0, Math.min(100, total - from)) }, (_, i) => ({ sha: `s${from + i}`, html_url: 'h', commit: { message: `m${from + i}`, author: { name: 'd', date: 'x' } }, author: i % 2 ? { login: 'dl' + i } : null, smuggled: TOKEN })));
  }
  if (path === '/repos/o/r/releases') {
    const page = Number(q.get('page') || 1);
    if (page === 1) return js([{ id: 1, tag_name: 'latest', name: 'latest', body: '## notes', assets: longList(100, 1) }, ...Array.from({ length: 99 }, (_, i) => ({ id: 10 + i, tag_name: `t${i}`, assets: longList(2, 10 + i) }))]);
    if (page === 2) return js([{ id: 500, tag_name: 'old', assets: [] }]);
    return js([]);
  }
  if (path === '/repos/o/r/releases/1/assets') return js(q.get('page') === '1' ? longList(100, 1) : q.get('page') === '2' ? longList(37, 2).map((a, i) => ({ ...a, id: 99000 + i, name: `b${i}.wasm` })) : []);
  if (path === '/repos/o/r/actions/runs') return js({ workflow_runs: (runsOf[q.get('status')] ?? []).map((r) => ({ ...r, smuggled: TOKEN })) });
  let m;
  if ((m = /^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/.exec(path))) return js({ jobs: jobsOf[m[1]] ?? [] });
  if (path === '/repos/o/r/actions/runners') return js({ runners: [{ name: 'oci-apps-ship-1', status: 'online', busy: true, labels: [{ name: 'self-hosted' }, { name: 'oci-apps-ship' }] }] });
  if (path.startsWith('/repos/o/r/contents/')) return js(wf('concurrency: lane-live\n'));
  if (path === '/api/v1/dag-runs') return js(q.get('status') === '1' ? { dagRuns: [{ dagRunId: 'd1', name: 'health_mesh', scheduleTime: iso(60), startedAt: iso(55) }] } : { dagRuns: [] });
  js({}, 404);
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${stub.address().port}`;
// the live server reads the real build.json; a temp copy declares the stub repo "o/r" and a short list of bounds
const tmp = JSON.parse(readFileSync(BUILD, 'utf8'));
tmp.runtime.feeds.repos = ['o/r'];
tmp.runtime.feeds.release_pages_max = 2;
tmp.runtime.feeds.commit_depth_max = 250;
tmp.runtime.ci_queues.dagu.base = base;
tmp.runtime.feeds.cache_ttl_s = 2;
const { writeFileSync, mkdtempSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const dir = mkdtempSync(join(tmpdir(), 'gpq-'));
writeFileSync(join(dir, 'build.json'), JSON.stringify(tmp));
const port = 19000 + Math.floor(Math.random() * 900);
let log = '';
const child = spawn(process.execPath, [join(HERE, 'code', 'index.mjs')], {
  env: { ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', GITHUB_TOKEN: TOKEN, GITHUB_API_BASE: base, GITHUB_GIT_BASE: base, MESH_CIDRS: '127.0.0.0/8',
         AUTHELIA_VERIFY_URL: `${base}/verify`, JWKS_URL: `${base}/jwks.json`, ISSUER: 'https://auth.diegonmarcos.com', UPSTREAM_TIMEOUT_MS: '5000', BUILD_JSON_PATH: join(dir, 'build.json'), CI_QUEUES_TTL_MS: '2000' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
const url = `http://127.0.0.1:${port}`;
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${url}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
const seen = [];
const get = async (p, headers = {}) => { const r = await fetch(url + p, { headers }); const text = await r.text(); seen.push(text); return { status: r.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() }; };
try {
  await t('C1 commits depth pages 100 per upstream call up to the declared depth and says when it was cut', async () => {
    const r = await get('/repos/o/r/commits?depth=230');
    assert.equal(r.status, 200); assert.equal(r.json.count, 230); assert.equal(r.json.depth, 230); assert.equal(r.json.truncated, false);
    assert.equal(r.json.commits[229].sha, 's229'); assert.equal(r.json.commits[1].author_login, 'dl1'); assert.equal('author_login' in r.json.commits[0], false, 'an unlinked author has no login key');
    const c = await get('/repos/o/r/commits?depth=150');
    assert.equal(c.json.count, 150); assert.equal(c.json.truncated, true, 'GitHub has more than depth');
    assert.ok(hits.filter((h) => h.startsWith('/repos/o/r/commits?per_page=100&page=')).length >= 3);
  });
  await t('C2 depth beyond commit_depth_max or malformed is refused before anything is dialled', async () => {
    const before = hits.length;
    for (const d of ['251', '0', 'x', '-1', '1e3']) assert.equal((await get(`/repos/o/r/commits?depth=${d}`)).json.code, 'bad_depth', d);
    assert.equal(hits.length, before);
  });
  await t('C3 without depth the old shared feed answer is unchanged (per_page slice, no depth key)', async () => {
    const r = await get('/repos/o/r/commits?per_page=3');
    assert.equal(r.json.commits.length, 3); assert.equal('depth' in r.json, false);
  });
  await t('R1 releases: every page and EVERY asset (100-asset list paged through the assets endpoint)', async () => {
    const r = await get('/repos/o/r/releases');
    assert.equal(r.status, 200); assert.equal(r.json.count, 101);
    const latest = r.json.releases.find((x) => x.tag_name === 'latest');
    assert.equal(latest.assets.length, 137, '100 + 37 from the second assets page');
    assert.ok(latest.assets.some((a) => a.name.endsWith('.wasm')), 'non-apk assets are listed too');
    assert.deepEqual(Object.keys(latest.assets[0]), ['id', 'name', 'size', 'content_type', 'state', 'download_count', 'created_at', 'updated_at', 'browser_download_url', 'digest']);
    assert.equal(latest.body, '## notes', 'the release notes are kept'); assert.ok(latest.assets.every((a) => /^sha256:/.test(a.digest)), 'every asset carries its digest');
    assert.equal(latest.assets[0].digest, 'sha256:1-0');
    assert.equal(r.json.assets_count, 137 + 99 * 2); assert.equal(r.json.truncated, false);
  });
  await t('R2 an undeclared repo is refused (403) and costs no upstream call', async () => {
    const before = hits.length;
    const r = await get('/repos/o/other/releases');
    assert.equal(r.status, 403); assert.equal(r.json.code, 'repo_not_declared'); assert.equal(hits.length, before);
  });
  await t('L1 /ci/queues has the documented shape over the stub, and the lane comes from the workflow file', async () => {
    const r = await get('/ci/queues');
    assert.equal(r.status, 200); assert.equal(r.json.read_error, null);
    assert.deepEqual(r.json.queues.map((q) => q.kind), ['github', 'self-hosted', 'dagu']);
    const s = r.json.queues[1];
    assert.equal(s.runner.name, 'oci-apps-ship-1'); assert.equal(s.runs[0].lane, 'lane-live');
    assert.equal(r.json.queues[2].running, 1);
  });
  await t('L2 a second call inside the cache window makes no new upstream call (one answer for the fleet)', async () => {
    const before = hits.length;
    for (let i = 0; i < 5; i++) assert.equal((await get('/ci/queues')).status, 200);
    assert.equal(hits.length, before);
  });
  await t('S1 releases: past the TTL the cached copy is returned at once and exactly ONE background refresh follows', async () => {
    const first = await get('/repos/o/r/releases');
    await new Promise((r) => setTimeout(r, 2300));
    delayMs = 700; const before = hits.filter((h) => h.startsWith('/repos/o/r/releases?')).length;
    const t0 = Date.now();
    const rs = await Promise.all([get('/repos/o/r/releases'), get('/repos/o/r/releases'), get('/repos/o/r/releases')]);
    const took = Date.now() - t0;
    assert.ok(took < 500, `served from the stale copy at once (${took} ms), not after the 700 ms upstream`);
    for (const r of rs) assert.equal(r.json.count, first.json.count);
    await new Promise((r) => setTimeout(r, 4500)); delayMs = 0;
    const after = hits.filter((h) => h.startsWith('/repos/o/r/releases?')).length;
    assert.ok(after > before && after - before <= 3, `one refresh (pages 1-3), saw ${after - before} release page calls`);
    const again = await get('/repos/o/r/releases');
    assert.notEqual(again.json.cached_at, first.json.cached_at, 'the refresh replaced the entry');
  });
  await t('S2 /ci/queues: past the TTL the cached answer is returned at once and one refresh replaces it', async () => {
    await get('/ci/queues'); await new Promise((r) => setTimeout(r, 2300));
    await get('/ci/queues'); await new Promise((r) => setTimeout(r, 300));      // this one refreshed the stale entry; the next is the fresh copy
    const first = await get('/ci/queues'); await new Promise((r) => setTimeout(r, 2300));
    delayMs = 700; const before = hits.length; const t0 = Date.now();
    const rs = await Promise.all([get('/ci/queues'), get('/ci/queues'), get('/ci/queues')]);
    assert.ok(Date.now() - t0 < 500, 'stale answer served at once');
    for (const r of rs) assert.equal(r.json.generated_at, first.json.generated_at, 'the stale copy');
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(hits.length > before, 'a background refresh ran');
    let after = first;
    for (let i = 0; i < 40 && after.json.generated_at === first.json.generated_at; i++) { await new Promise((r) => setTimeout(r, 500)); after = await get('/ci/queues'); }   // the slowed refresh finishes, then replaces the entry
    delayMs = 0;
    assert.ok(after.json.generated_at > first.json.generated_at, 'the refreshed answer replaced the stale one');
  });
  await t('L3 a request relayed by the public edge is not served on the mesh exemption (401 without a bearer)', async () => {
    const r = await get('/ci/queues', { 'x-forwarded-for': '203.0.113.9' });
    assert.ok(r.status === 401 || r.status === 403, `status ${r.status}`);
    assert.equal((await get('/repos/o/r/releases', { 'x-forwarded-for': '203.0.113.9' })).status, 401);
  });
  await t('L4 the GitHub credential appears in no answer, and the contract lists the three routes as mesh GETs', async () => {
    assert.ok(!seen.join('').includes(TOKEN));
    const e = await get('/endpoints');
    for (const p of ['/git/repos/:owner/:repo/releases', '/git/ci/queues']) assert.equal(e.json.endpoints.find((x) => x.path === p)?.auth, 'mesh', p);
  });
} finally { child.kill('SIGTERM'); stub.close(); }
console.log(`PASS ${n} checks`);
