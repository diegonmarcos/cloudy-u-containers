// app.mjs: am-api (#2098), the SINGLE WRITER of the Agents Memory store for every remote client (containers,
// cloud sessions, the lifecycle job) and its read API (the phone, cloud sessions, containers). The memory logic is
// am.mjs and the rules are memory.schema.json, both byte copies of _git-repos-master 0_claude-sot/agents-memory
// (test/test-am-api.mjs and the SoT's test-claude-sot.sh fail on drift). Writes are serialised in-process (one
// queue), each one pulls, writes the entry + ledger + regenerated index, commits only those paths and pushes main
// with rebase-retry. No deploy key and no credential in any agent shell: the push uses this container's own
// GH_TOKEN through the engine's git credential helper.
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import * as am from './am.mjs';
import { decide, allowed, refuse } from './auth.mjs';

export function createApp(cfg) {
  const schema = cfg.schema;
  const repo = cfg.repo;
  const eps = schema.api.endpoints;
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const state = { lastWrite: null, lastSweep: null, lastPull: null, writes: 0, refused: 0 };
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  const pull = () => {
    if (cfg.noRemote) return;
    const r = git('pull', '-q', '--rebase', '--autostash', 'origin', 'main');
    state.lastPull = { at: new Date().toISOString(), ok: r.status === 0 };
  };
  const commit = (files, msg) => am.commitPush(repo, files, msg + '\n\nam-api (cloudy-u-containers infra-ai_am-api, #2098)', { name: 'am-api', email: 'noreply@anthropic.com', push: !cfg.noRemote });
  const lookup = () => am.buildLookup(schema, am.scan(schema, repo));
  const sendJson = (res, status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(b); };
  const sendText = (res, status, txt) => { res.writeHead(status, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' }); res.end(txt); };
  const readBody = (req) => new Promise((ok, ko) => {
    let n = 0; const ch = [];
    req.on('data', (d) => { n += d.length; if (n > (cfg.maxBody || 256 * 1024)) { ko(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else ch.push(d); });
    req.on('end', () => { try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch { ko(Object.assign(new Error('body is not JSON'), { status: 400 })); } });
    req.on('error', ko);
  });
  const fail = (res, e) => sendJson(res, e.status && e.status < 600 ? e.status : 500, { error: String(e.message || e), code: e.code || 'error' });

  const routes = {
    'GET /health': async (q, res) => {
      let entries = null, head = null;
      try { entries = am.scan(schema, repo).length; head = git('rev-parse', '--short', 'HEAD').stdout.trim() || null; } catch { /* store unreachable */ }
      sendJson(res, entries === null ? 503 : 200, { status: entries === null ? 'store-unreachable' : 'ok', service: 'am-api', entries, head });
    },
    'GET /schema': async (q, res) => sendJson(res, 200, schema),
    'GET /index': async (q, res) => {
      const prof = q.get('profile') || 'interactive';
      const b = schema.budgets.profiles[prof];
      if (!b || !b.view) return sendJson(res, 400, { error: `no index for profile ${prof}`, code: 'bad_profile' });
      const home = q.get('home') || schema.store.homes[0];
      if (!schema.store.homes.includes(home)) return sendJson(res, 400, { error: `unknown home ${home}`, code: 'bad_home' });
      const root = am.storeRoot(schema, repo);
      const f = b.view === 'index' ? `${root}/${home}/${schema.store.index}` : `${root}/${schema.store.index_dir}/${b.view}`;
      try { sendText(res, 200, fs.readFileSync(f, 'utf8')); } catch { sendJson(res, 404, { error: 'index not generated', code: 'no_index' }); }
    },
    'GET /entries': async (q, res) => {
      let l = lookup();
      for (const k of ['status', 'scope', 'repo', 'type', 'role', 'author', 'sensitivity']) if (q.get(k)) l = l.filter((e) => String(e[k] ?? '') === q.get(k));
      sendJson(res, 200, { count: l.length, entries: l });
    },
    'GET /entry': async (q, res) => {
      const id = q.get('id') || '';
      const e = am.scan(schema, repo).find((x) => x.id === id);
      if (!e) return sendJson(res, 404, { error: `no entry ${id}`, code: 'not_found' });
      const meta = am.buildLookup(schema, [e])[0];
      const sealed = e.sensitivity === 'sealed';
      sendJson(res, 200, { ...meta, frontmatter: e.data, sealed, body: sealed ? null : e.body });
    },
    'GET /recall': async (q, res, who) => {
      const query = q.get('q') || '';
      const limit = Math.min(Number(q.get('limit')) || 10, 50);
      if (q.get('mode') === 'semantic') {
        const prof = q.get('profile') || (who.writer === 'phone' ? 'phone' : who.writer === 'container' ? 'container' : 'cloud-session');
        if (!schema.semantic.opt_in[prof]) return sendJson(res, 403, { error: `semantic recall is not opted in for ${prof}`, code: 'not_opted_in' });
        if (!cfg.semantic) return sendJson(res, 503, { error: 'semantic index not configured', code: 'no_semantic' });
        try { return sendJson(res, 200, { mode: 'semantic', results: await cfg.semantic.query(query, limit) }); }
        catch (e) { return sendJson(res, 503, { error: 'embeddings service unavailable: ' + e.message, code: 'embeddings_unavailable' }); }
      }
      sendJson(res, 200, { mode: 'lexical', results: am.recall(schema, lookup(), query, { limit, scope: q.get('scope') || undefined, repo: q.get('repo') || undefined }) });
    },
    'GET /ledger': async (q, res) => {
      let l = am.readLedger(schema, repo).reverse();
      for (const k of ['author', 'op', 'id', 'session']) if (q.get(k)) l = l.filter((x) => String(x[k] ?? '').startsWith(q.get(k)));
      sendJson(res, 200, { count: l.length, lines: l.slice(0, Math.min(Number(q.get('limit')) || 200, 5000)) });
    },
    'GET /review': async (q, res) => {
      const l = lookup().filter((e) => (schema.statuses[e.status] || {}).review_queue || e.status === 'stale');
      sendJson(res, 200, { count: l.length, entries: l });
    },
    'GET /health-report': async (q, res) => sendJson(res, 200, { ...am.health(schema, repo), service: { ...state, semantic: cfg.semantic ? cfg.semantic.status() : null } }),
    'POST /entry': async (q, res, who, body) => {
      const r = await serial(async () => {
        pull();
        const w = am.writeEntry(schema, repo, { ...body, writer: who.writer, author: body.author || `${who.kind}/${who.sub || who.writer}` });
        w.commit = commit(w.files, `memory: ${w.op} ${w.id} (${w.status}, via am-api)`);
        state.lastWrite = { at: new Date().toISOString(), id: w.id, op: w.op }; state.writes++;
        return w;
      });
      sendJson(res, r.op === 'add' ? 201 : 200, r);
    },
    'POST /promote': async (q, res, who, body) => statusOp(res, who, body, 'active', 'promote'),
    'POST /reject': async (q, res, who, body) => statusOp(res, who, body, 'rejected', 'reject'),
    'POST /supersede': async (q, res, who, body) => {
      if (!schema.writers[who.writer].may_promote) return sendJson(res, 403, { error: `${who.writer} may not supersede`, code: 'forbidden' });
      const r = await serial(async () => { pull(); const x = am.supersede(schema, repo, body.old, body.new, { author: body.author || who.writer, reason: body.reason }); x.commit = commit([...x.files, `${schema.store.root}/${body.new}.md`], `memory: supersede ${body.old} by ${body.new} (via am-api)`); return x; });
      sendJson(res, 200, r);
    },
    'POST /rollback': async (q, res, who, body) => {
      if (!schema.writers[who.writer].may_promote) return sendJson(res, 403, { error: `${who.writer} may not roll back`, code: 'forbidden' });
      const r = await serial(async () => { pull(); const x = am.rollback(schema, repo, body.id, body.rev, { author: body.author || who.writer, reason: body.reason }); x.commit = commit(x.files, `memory: rollback ${body.id} to ${body.rev} (via am-api)`); return x; });
      sendJson(res, 200, r);
    },
    'POST /sweep': async (q, res) => {
      const r = await serial(async () => {
        pull();
        const x = am.sweep(schema, repo, { write: true });
        x.commit = x.files.length ? commit(x.files, `memory: lifecycle sweep (${x.applied} changes, via am-api)`) : null;
        state.lastSweep = { at: new Date().toISOString(), applied: x.applied, duplicates: x.duplicates.length };
        return x;
      });
      if (cfg.semantic) cfg.semantic.refresh().catch(() => {});
      sendJson(res, 200, r);
    },
  };

  async function statusOp(res, who, body, to, op) {
    if (!schema.writers[who.writer].may_promote) return sendJson(res, 403, { error: `${who.writer} may not ${op}`, code: 'forbidden' });
    const r = await serial(async () => { pull(); const x = am.setStatus(schema, repo, body.id, to, { from: ['proposed', 'disputed'], reason: body.reason, author: body.author || who.writer, op }); x.commit = commit(x.files, `memory: ${op} ${body.id} (via am-api)`); return x; });
    sendJson(res, 200, r);
  }

  return http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const key = `${req.method} ${u.pathname.replace(/\/+$/, '') || '/'}`;
    const ep = eps.find((e) => `${e.method} ${e.path}` === key);
    const h = routes[key];
    if (!ep || !h) return sendJson(res, 404, { error: `no route ${key}`, code: 'not_found' });
    try {
      let who = null;
      if (ep.auth !== 'none') {
        const d = await decide(req.headers, cfg, cfg.verify);
        if (!d.ok) { state.refused++; return sendJson(res, d.status, d.body); }
        who = d.who;
        if (!allowed(who, ep.auth, schema)) { state.refused++; return sendJson(res, 403, refuse(403, 'forbidden', `${who.writer} may not call ${key}`).body); }
      }
      const body = req.method === 'POST' ? await readBody(req) : null;
      await h(u.searchParams, res, who, body);
    } catch (e) { fail(res, e); }
  });
}
