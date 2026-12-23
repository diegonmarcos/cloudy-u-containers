// Mutation proof for test/test-am-api.mjs (#2098): each mutant breaks one rule of am-api in a scratch copy of
// src/code; the tester must fail on every one. A mutant whose search text is missing also fails the proof.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const CODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const M = [
  ['auth.mjs', "if (eq(t, cfg.proposeToken)) return { ok: true, who: { kind: 'propose', writer: 'container' } };", "if (eq(t, cfg.proposeToken)) return { ok: true, who: { kind: 'propose', writer: 'cloud-session' } };", 'container token writes as a cloud session'],
  ['auth.mjs', "writer: ro ? 'phone' : 'cloud-session'", "writer: 'cloud-session'", 'the phone may write'],
  ['auth.mjs', "if (typeof a !== 'string' || a === '') return refuse(401", "if (typeof a !== 'string' || a === '') return { ok: true, who: { kind: 'fleet', writer: 'cloud-session' } }; if (0) return refuse(401", 'no bearer accepted'],
  ['auth.mjs', "return refuse(401, 'invalid_token', 'Bearer token failed verification');", "return { ok: true, who: { kind: 'fleet', writer: 'cloud-session' } };", 'unverified JWT accepted'],
  ['auth.mjs', "if (auth === 'write') return !w.read_only && who.writer !== 'lifecycle';", "if (auth === 'write') return true;", 'any caller writes'],
  ['auth.mjs', "if (auth === 'lifecycle') return who.writer === 'lifecycle' || (who.writer === 'cloud-session');", "if (auth === 'lifecycle') return true;", 'containers sweep'],
  ['jwt.mjs', "if (c.iss !== issuer) throw new Error('bad issuer');", '', 'issuer not checked'],
  ['jwt.mjs', "if (typeof c.exp === 'number' && c.exp <= now) throw new Error('expired');", '', 'expiry not checked'],
  ['jwt.mjs', "if (!(await crypto.subtle.verify(", "if (false && !(await crypto.subtle.verify(", 'signature not checked'],
  ['app.mjs', "w.commit = commit(w.files,", "w.commit = null; void (w.files,", 'writes are not committed or pushed'],
  ['app.mjs', "sendJson(res, 200, { ...meta, frontmatter: e.data, sealed, body: sealed ? null : e.body });", "sendJson(res, 200, { ...meta, frontmatter: e.data, sealed, body: e.body });", 'sealed bodies served'],
  ['app.mjs', "if (!schema.writers[who.writer].may_promote) return sendJson(res, 403, { error: `${who.writer} may not ${op}`", "if (false) return sendJson(res, 403, { error: `${who.writer} may not ${op}`", 'containers promote'],
  ['app.mjs', "if (!schema.semantic.opt_in[prof]) return", "if (false) return", 'semantic recall ignores opt-in'],
  ['app.mjs', "if (!schema.store.homes.includes(home)) return", "if (false) return", 'home path not validated'],
  ['app.mjs', "if (!allowed(who, ep.auth, schema)) {", "if (false) {", 'endpoint auth class ignored'],
  ['app.mjs', "x.commit = x.files.length ? commit(x.files, `memory: lifecycle sweep", "x.commit = null && commit(x.files, `memory: lifecycle sweep", 'sweep not pushed'],
  ['semantic.mjs', "const todo = [...want.entries()].filter(([id, w]) => !vec[id] || vec[id].sha !== w.sha);", "const todo = [...want.entries()];", 're-embeds unchanged entries'],
  ['semantic.mjs', "batch = 4,", "batch = 16,", 'batches too large to answer in time'],
  ['semantic.mjs', "if (pauseRatio > 0 &&", "if (false &&", 'the backfill never rests'],
  ['semantic.mjs', "if (stalls++ < retries) setTimeout", "if (false) setTimeout", 'a failed pass is never retried'],
  ['semantic.mjs', "        save();\n        stalls = 0;\n", "        stalls = 0;\n", 'finished batches not saved'],
  ['semantic.mjs', "try { vec = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { vec = {}; }", "vec = {};", 'stored vectors ignored on start'],
  ['semantic.mjs', "if (running) { again = true; return running; }", "", 'concurrent passes embed twice'],
  ['semantic.mjs', "const entries = scan(schema, repo).filter((e) => schema.semantic.statuses.includes(e.status) && !schema.semantic.exclude_sensitivity.includes(e.sensitivity));\n    const want = new Map();\n    for (const e of entries) { const t = semanticText(schema, e);", "const entries = scan(schema, repo);\n    const want = new Map();\n    for (const e of entries) { const t = e.name + e.body;", 'sealed entries embedded'],
];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-api-mut-'));
let killed = 0, survived = 0, missing = 0;
M.forEach(([file, a, b, label], i) => {
  const d = path.join(tmp, String(i)); fs.cpSync(CODE, d, { recursive: true });
  const f = path.join(d, file); const s = fs.readFileSync(f, 'utf8');
  if (!s.includes(a)) { console.log(`MISSING mutant ${i} (${label})`); missing++; return; }
  fs.writeFileSync(f, s.replace(a, b));
  const r = spawnSync(process.execPath, [path.join(d, 'test/test-am-api.mjs')], { encoding: 'utf8', timeout: 180000 });
  if (r.status === 0) { console.log(`SURVIVED mutant ${i}: ${label}`); survived++; } else killed++;
});
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`am-api mutants: ${M.length}, killed ${killed}, survived ${survived}, missing ${missing}`);
process.exit(survived || missing ? 1 : 0);
