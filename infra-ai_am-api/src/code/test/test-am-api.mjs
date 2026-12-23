// Tester of am-api (#2098): the real app on a random port over a throwaway memory repo with a bare origin, a stub
// Authelia JWKS (a fresh RSA key, tokens signed here) and a stub embeddings service. Asserts the write rules of
// memory.schema.json end to end: containers only propose, the phone never writes, the lifecycle token only sweeps,
// every write is committed and pushed with a ledger line and a regenerated index, sealed entries never leave as
// plaintext, semantic recall is opt-in and returns pointers. AM_APP overrides the app under test (mutants.mjs).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODE = path.join(HERE, '..');
const { createApp } = await import(pathToFileURL(process.env.AM_APP || path.join(CODE, 'app.mjs')).href);
const am = await import(pathToFileURL(path.join(CODE, 'am.mjs')).href);
const { makeVerifier } = await import(pathToFileURL(path.join(CODE, 'jwt.mjs')).href);
const { makeSemantic } = await import(pathToFileURL(path.join(CODE, 'semantic.mjs')).href);
const schema = am.loadSchema(path.join(CODE, 'memory.schema.json'));

let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? pass++ : (fail++, console.error(`FAIL ${n}${d ? ' — ' + d : ''}`)));
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'am-api-'));
const sh = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const servers = [];
try {
  // ── fixture store + bare origin ──
  const origin = path.join(T, 'origin.git'); execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const R = path.join(T, 'cloud-me-pvt-my-ai'); const M = path.join(R, schema.store.root);
  fs.mkdirSync(path.join(M, 'home-diego/memory'), { recursive: true }); fs.mkdirSync(path.join(M, 'home-diego/memory-entries'));
  fs.mkdirSync(path.join(M, 'cloud-x/_repo'), { recursive: true }); fs.mkdirSync(path.join(R, '4___ASSETS___/4.2.Config'), { recursive: true });
  fs.symlinkSync('../../cloud-x', path.join(M, 'home-diego/memory-entries/cloud-x'));
  fs.writeFileSync(path.join(M, 'cloud-x/_repo/reference_svc-port.md'), '---\nname: svc port\ndescription: the svc container listens on port 3000 behind caddy\ntype: reference\n---\n\nPort 3000.\n');
  fs.writeFileSync(path.join(M, 'cloud-x/_repo/feedback_no-local-builds.md'), '---\nname: no local builds\ndescription: builds run in CI only, never on the laptop\ntype: feedback\n---\n\nCI only.\n');
  fs.writeFileSync(path.join(R, schema.store.layout), JSON.stringify({ memory: { homes: ['home-diego'], files: [], repos: { 'cloud-x': ['_repo'] }, framework_dirs: ['_index', '_ledger'] } }, null, 2) + '\n');
  am.migrate(schema, R, {}); am.writeIndexes(schema, R, {});
  sh(R, 'init', '-q', '-b', 'main'); sh(R, 'add', '-A'); sh(R, 'commit', '-qm', 'seed'); sh(R, 'remote', 'add', 'origin', origin); sh(R, 'push', '-q', 'origin', 'main'); sh(R, 'branch', '-q', '-u', 'origin/main');
  const sealedSeed = am.writeEntry(schema, R, { scope: 'S0', type: 'user', slug: 'sealed-fact', description: 'a sealed profile fact', body: '-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n', sensitivity: 'sealed', owner_confirmed: true, author: 'test' });
  am.commitPush(R, sealedSeed.files, 'sealed seed', {});

  // ── stub JWKS + tokens ──
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const listen = (h) => new Promise((ok) => { const s = http.createServer(h).listen(0, '127.0.0.1', () => { servers.push(s); ok(s.address().port); }); });
  const jwksPort = await listen((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ keys: [jwk] })); });
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims, key = privateKey) => { const h = b64u({ alg: 'RS256', kid: 'k1', typ: 'JWT' }), p = b64u(claims); return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`; };
  const ISS = 'https://auth.test';
  const now = Math.floor(Date.now() / 1000);
  const fleet = sign({ iss: ISS, sub: 'owner-session', exp: now + 600, scp: ['authelia.bearer.authz'] });
  const expired = sign({ iss: ISS, sub: 'x', exp: now - 10 });
  const forged = sign({ iss: ISS, sub: 'x', exp: now + 600 }, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);
  const wrongIss = sign({ iss: 'https://evil', sub: 'x', exp: now + 600 });

  // ── stub embeddings: bag-of-words hashed into 64 dims ──
  const vecOf = (t) => { const v = new Array(64).fill(0); for (const w of String(t).toLowerCase().split(/\W+/).filter(Boolean)) v[crypto.createHash('md5').update(w).digest()[0] % 64] += 1; return v; };
  let embedCalls = 0, embedInputs = 0, failAt = 0, widest = 0, slowMs = 0; const at = [];
  const embPort = await listen((q, r) => { let s = ''; q.on('data', (d) => (s += d)).on('end', () => { embedCalls++; const b = JSON.parse(s); if (embedCalls === failAt) { r.writeHead(500); r.end('{}'); return; } embedInputs += b.input.length; widest = Math.max(widest, b.input.length); at.push([Date.now()]); const k = at.length - 1; setTimeout(() => { at[k].push(Date.now()); r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ data: b.input.map((t, i) => ({ index: i, embedding: vecOf(t) })) })); }, slowMs); }); });

  const PROPOSE = 'propose-' + crypto.randomBytes(16).toString('hex'), LIFE = 'life-' + crypto.randomBytes(16).toString('hex');
  const semantic = makeSemantic({ schema, repo: R, url: `http://127.0.0.1:${embPort}/embeddings`, model: 'm', cacheFile: path.join(T, 'data/vectors.json') });
  const app = createApp({ schema, repo: R, verify: makeVerifier({ jwksUrl: `http://127.0.0.1:${jwksPort}/jwks.json`, issuer: ISS }), semantic, proposeToken: PROPOSE, lifecycleToken: LIFE, readOnlyClients: schema.api.read_only_clients });
  const port = await new Promise((ok) => app.listen(0, '127.0.0.1', () => ok(app.address().port))); servers.push(app);
  const call = async (method, p, { tok, body, client } = {}) => {
    const h = { 'content-type': 'application/json' }; if (tok) h.authorization = `Bearer ${tok}`; if (client) h['x-am-client'] = client;
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* text */ }
    return { s: r.status, j, t };
  };
  const originLog = () => execFileSync('git', ['--git-dir', origin, 'log', '--format=%s', 'main'], { encoding: 'utf8' });
  const originShow = (p) => { try { return execFileSync('git', ['--git-dir', origin, 'show', `main:${p}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };

  // ── auth ──
  let r = await call('GET', '/health'); check('H1 /health is open and sees the store', r.s === 200 && r.j.status === 'ok' && r.j.entries === 3, JSON.stringify(r.j));
  r = await call('GET', '/index'); check('A1 no bearer -> 401', r.s === 401 && r.j.code === 'missing_authorization');
  r = await call('GET', '/index', { tok: 'not-a-token' }); check('A2 garbage bearer -> 401', r.s === 401);
  r = await call('GET', '/index', { tok: expired }); check('A3 expired JWT -> 401', r.s === 401 && r.j.code === 'invalid_token');
  r = await call('GET', '/index', { tok: forged }); check('A4 JWT signed by another key -> 401', r.s === 401);
  r = await call('GET', '/index', { tok: wrongIss }); check('A5 JWT from another issuer -> 401', r.s === 401);
  r = await call('GET', '/index', { tok: fleet }); check('A6 fleet JWT reads the index', r.s === 200 && r.t.includes('GENERATED by am index'), r.t.slice(0, 80));
  r = await call('GET', '/index', { tok: PROPOSE }); check('A7 propose token reads', r.s === 200);
  r = await call('GET', '/nope', { tok: fleet }); check('A8 unknown route -> 404', r.s === 404);
  r = await call('GET', '/index?home=../../etc', { tok: fleet }); check('A9 unknown home refused', r.s === 400);

  // ── reads ──
  r = await call('GET', '/entries?scope=S1', { tok: fleet }); check('R1 /entries lists front matter', r.s === 200 && r.j.count === 2 && !JSON.stringify(r.j).includes('Port 3000.'));
  r = await call('GET', '/entry?id=cloud-x/_repo/reference_svc-port', { tok: fleet }); check('R2 /entry returns the body', r.s === 200 && r.j.body.includes('Port 3000.'));
  r = await call('GET', '/entry?id=_owner/_repo/user_sealed-fact', { tok: fleet }); check('R3 sealed entry: metadata only, never the body', r.s === 200 && r.j.sealed === true && r.j.body === null && !r.t.includes('YWdl'));
  r = await call('GET', '/recall?q=port+caddy', { tok: fleet }); check('R4 lexical recall returns pointers', r.s === 200 && r.j.results[0]?.id === 'cloud-x/_repo/reference_svc-port' && !r.t.includes('Port 3000.'));
  r = await call('GET', '/schema', { tok: fleet }); check('R5 /schema serves the declaration', r.s === 200 && r.j.version === schema.version);

  // ── container proposals ──
  const prop = { scope: 'S1', repo: 'cloud-x', child: '_repo', type: 'project', slug: 'agent-found', description: 'an agent found that the svc restarts nightly', body: 'Seen in the logs.', author: 'hermes/agent', session: 'abcdef12', status: 'active' };
  r = await call('POST', '/entry', { tok: PROPOSE, body: prop }); check('W1 container write accepted', r.s === 201, JSON.stringify(r.j));
  check('W2 container write forced to proposed', r.j?.status === 'proposed');
  check('W3 pushed to origin', originLog().includes('memory: add cloud-x/_repo/project_agent-found (proposed, via am-api)'));
  check('W4 the pushed file is the entry', (originShow(`${schema.store.root}/cloud-x/_repo/project_agent-found.md`) || '').includes('status: proposed'));
  check('W5 the ledger line was pushed with it', (originShow(`${schema.store.root}/_ledger/${new Date().toISOString().slice(0, 7)}.jsonl`) || '').includes('"id":"cloud-x/_repo/project_agent-found"'));
  r = await call('GET', '/index', { tok: fleet }); check('W6 a proposal is not in the index', !r.t.includes('agent-found'));
  r = await call('GET', '/review', { tok: fleet }); check('W7 a proposal is in the review queue', r.j.entries.some((e) => e.id === 'cloud-x/_repo/project_agent-found'));
  r = await call('POST', '/entry', { tok: PROPOSE, body: { ...prop, scope: 'S0', type: 'feedback', slug: 'x' } }); check('W8 container may not write S0', r.s === 403);
  r = await call('POST', '/entry', { tok: PROPOSE, body: { ...prop, slug: 'leak', body: 'key AK' + 'IA' + 'ABCDEFGHIJKLMNOP' } }); check('W9 a secret is rejected (422)', r.s === 422 && /secret/.test(r.j.error));
  check('W10 the rejected secret never reached origin', !originLog().includes('project_leak'));
  r = await call('POST', '/promote', { tok: PROPOSE, body: { id: 'cloud-x/_repo/project_agent-found' } }); check('W11 a container may not promote', r.s === 403);
  r = await call('POST', '/entry', { tok: PROPOSE, body: { ...prop, slug: 'svc-port', type: 'reference', description: 'overwrite attempt' } }); check('W12 a proposal cannot overwrite an active entry', r.s === 409);

  // ── fleet (cloud session) and phone ──
  r = await call('POST', '/promote', { tok: fleet, body: { id: 'cloud-x/_repo/project_agent-found', reason: 'checked' } }); check('F1 a cloud session promotes', r.s === 200 && r.j.status === 'active');
  r = await call('GET', '/index', { tok: fleet }); check('F2 the promoted entry is in the index', r.t.includes('project_agent-found.md'));
  r = await call('POST', '/entry', { tok: fleet, body: { scope: 'S4', type: 'reference', slug: 'fleet-fact', description: 'a shared fleet fact', body: 'Shared.' } }); check('F3 a cloud session writes active', r.s === 201 && r.j.status === 'active');
  r = await call('POST', '/entry', { tok: fleet, client: 'android', body: { scope: 'S4', type: 'reference', slug: 'phone-fact', description: 'phone write', body: 'x' } }); check('F4 the phone never writes (403)', r.s === 403);
  r = await call('POST', '/promote', { tok: fleet, client: 'android', body: { id: 'x' } }); check('F5 the phone never promotes', r.s === 403);
  r = await call('GET', '/entries', { tok: fleet, client: 'android' }); check('F6 the phone reads', r.s === 200);
  r = await call('POST', '/entry', { tok: PROPOSE, body: { ...prop, slug: 'second', description: 'a second agent finding about backups' } });
  r = await call('POST', '/reject', { tok: fleet, body: { id: 'cloud-x/_repo/project_second', reason: 'not true' } }); check('F7 reject keeps the file with status rejected', r.s === 200 && fs.readFileSync(path.join(M, 'cloud-x/_repo/project_second.md'), 'utf8').includes('status: rejected'));
  r = await call('GET', '/ledger?op=reject', { tok: fleet }); check('F8 the ledger shows the rejection', r.j.lines[0]?.reason === 'not true');

  // ── lifecycle ──
  r = await call('POST', '/entry', { tok: LIFE, body: prop }); check('L1 the lifecycle token cannot write entries', r.s === 403);
  r = await call('POST', '/sweep', { tok: PROPOSE }); check('L2 a container cannot sweep', r.s === 403);
  for (const [slug, claim] of [['port-a', '3000'], ['port-b', '4000']]) await call('POST', '/entry', { tok: fleet, body: { scope: 'S1', repo: 'cloud-x', type: 'project', slug, description: `svc port claim ${claim}`, key: 'svc-port', claim, body: claim } });
  r = await call('POST', '/sweep', { tok: LIFE }); check('L3 a seeded contradiction becomes disputed', r.s === 200 && r.j.actions.filter((a) => a.to === 'disputed').length === 2, JSON.stringify(r.j?.actions));
  check('L4 the sweep is pushed', originLog().includes('memory: lifecycle sweep'));
  r = await call('GET', '/review', { tok: fleet }); check('L5 disputed entries wait in the review queue', r.j.entries.filter((e) => e.status === 'disputed').length === 2);

  // ── semantic recall (opt-in, our own embeddings) ──
  await semantic.refresh();
  r = await call('GET', '/recall?q=which+port+does+svc+listen+on&mode=semantic', { tok: fleet }); check('S1 semantic recall returns pointers', r.s === 200 && r.j.mode === 'semantic' && r.j.results.length > 0 && r.j.results.every((x) => x.pointer && !('body' in x)), r.t.slice(0, 200));
  check('S2 semantic ranks the port entry first', r.j?.results?.[0]?.id === 'cloud-x/_repo/reference_svc-port', JSON.stringify(r.j?.results?.slice(0, 2)));
  check('S3 sealed entries are never embedded', !fs.readFileSync(path.join(T, 'data/vectors.json'), 'utf8').includes('sealed-fact'));
  r = await call('GET', '/recall?q=port&mode=semantic&profile=lean', { tok: fleet }); check('S4 a profile that is not opted in is refused', r.s === 403);
  const before = embedCalls; await semantic.refresh(); check('S5 unchanged entries are not re-embedded', embedCalls === before);

  // ── a restart (every deploy) on the stored vectors ──
  const sem = (file, batch, more = {}) => makeSemantic({ retryMs: 3600000, ...more, schema, repo: R, url: `http://127.0.0.1:${embPort}/embeddings`, model: 'm', cacheFile: path.join(T, file), batch });
  const stored = fs.readFileSync(path.join(T, 'data/vectors.json'), 'utf8');
  const calls0 = embedCalls; const again = await sem('data/vectors.json').refresh();
  check('S6 a restart on an unchanged corpus makes zero embedding calls', embedCalls === calls0 && again.embedded === 0, `${embedCalls - calls0}`);
  check('S7 and keeps every vector', fs.readFileSync(path.join(T, 'data/vectors.json'), 'utf8') === stored);
  const total = again.total; const inputs0 = embedInputs;
  failAt = embedCalls + 3; let threw = false;
  try { await sem('data/resume.json', 1).refresh(); } catch { threw = true; }
  failAt = 0;
  check('S8 an interrupted pass keeps the finished batches', threw && Object.keys(JSON.parse(fs.readFileSync(path.join(T, 'data/resume.json'), 'utf8'))).length === 2);
  await sem('data/resume.json', 1).refresh();
  check('S9 and the next start embeds only the rest', embedInputs - inputs0 === total, `${embedInputs - inputs0} of ${total}`);
  const inputs1 = embedInputs; const twice = sem('data/twice.json', 1); await Promise.all([twice.refresh(), twice.refresh()]);
  check('S10 concurrent refreshes do not embed twice', embedInputs - inputs1 === total, `${embedInputs - inputs1} of ${total}`);
  for (const slug of ['wide-1', 'wide-2', 'wide-3', 'wide-4', 'wide-5']) await call('POST', '/entry', { tok: fleet, body: { scope: 'S1', repo: 'cloud-x', type: 'project', slug, description: `filler ${slug}`, body: slug } });
  widest = 0; await sem('data/wide.json').refresh();
  check('S11 a request carries at most 4 entries, so it answers inside the fetch header timeout', widest > 0 && widest <= 4, `${widest}`);

  failAt = embedCalls + 1; const late = sem('data/retry.json', 4, { retryMs: 20 }); await late.refresh().catch(() => {}); failAt = 0;
  for (let i = 0; i < 100 && late.status().error !== null; i++) await new Promise((ok) => setTimeout(ok, 20));
  check('S12 a failed pass is retried by itself and completes', late.status().error === null && late.status().cached > 4, JSON.stringify(late.status()));

  at.length = 0; slowMs = 60; await sem('data/paced.json', 4, { pauseRatio: 2 }).refresh(); slowMs = 0;
  const rests = at.slice(1).map((c, i) => c[0] - at[i][1]);
  check('S13 a paced backfill rests between batches, one request in flight', rests.length > 0 && rests.every((ms) => ms >= 110), JSON.stringify(rests));

  // ── health report ──
  r = await call('GET', '/health-report', { tok: fleet }); check('HR1 health report has caps and counts', r.s === 200 && r.j.sizes['home-diego'].cap === 6000 && r.j.counts.active >= 3 && r.j.service.writes >= 4, JSON.stringify(r.j?.service));
  check('HR2 refused calls are counted', r.j.service.refused >= 8);
} catch (e) { fail++; console.error('FAIL harness: ' + (e.stack || e)); }
finally { for (const s of servers) s.close(); fs.rmSync(T, { recursive: true, force: true }); }
console.log(`am-api tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
