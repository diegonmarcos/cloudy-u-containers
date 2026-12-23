// semantic.mjs: optional semantic recall (#2098 P7) over the fleet's OWN embeddings service
// (cloudy-ai-embeddings-api, BAAI/bge-m3, mesh-only; owner decision Q5: no third-party egress). Vectors are cached
// on the service's data volume keyed by entry id and a hash of the embedded text, so only changed entries are
// re-embedded. Sealed entries are never embedded (am.semanticText returns null for them).
// The embeddings service is on demand and slow on CPU (a batch takes minutes), so every finished batch is saved at
// once: a restart resumes where it stopped, and an unchanged corpus makes no embedding call at all.
// A batch must answer within fetch's own 300 s header timeout, whatever timeoutMs says; 16 long entries did not on
// CPU ("fetch failed"), and the pass then stopped at the same batch on every start. Hence small batches.
// The embeddings service takes two cores while it works and shares the host: one batch is in flight at a time, and a
// backfill then rests pauseRatio times as long as that batch took (build.json runtime.semantic).
import fs from 'node:fs';
import path from 'node:path';
import { sha256, semanticText, semanticRank, scan, buildLookup } from './am.mjs';

export function makeSemantic({ schema, repo, url, model, cacheFile, timeoutMs = 20000, batch = 4, retryMs = 600000, retries = 6, pauseRatio = 0 }) {
  let vec = {};
  try { vec = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { vec = {}; }
  let last = { at: null, embedded: 0, total: 0, error: null };
  let stalls = 0; // failed passes in a row that saved nothing
  async function embed(texts) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: texts }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`embeddings http ${r.status}`);
    const b = await r.json();
    return (b.data || []).map((d) => d.embedding);
  }
  function save() {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(`${cacheFile}.tmp`, JSON.stringify(vec));
    fs.renameSync(`${cacheFile}.tmp`, cacheFile);
  }
  async function once() {
    const entries = scan(schema, repo).filter((e) => schema.semantic.statuses.includes(e.status) && !schema.semantic.exclude_sensitivity.includes(e.sensitivity));
    const want = new Map();
    for (const e of entries) { const t = semanticText(schema, e); if (t) want.set(e.id, { t, sha: sha256(t) }); }
    const todo = [...want.entries()].filter(([id, w]) => !vec[id] || vec[id].sha !== w.sha);
    let n = 0;
    try {
      for (let i = 0; i < todo.length; i += batch) {
        const part = todo.slice(i, i + batch);
        const t0 = Date.now();
        const vs = await embed(part.map(([, w]) => w.t));
        part.forEach(([id, w], k) => { if (vs[k]) { vec[id] = { sha: w.sha, v: vs[k] }; n++; } });
        save();
        stalls = 0;
        if (pauseRatio > 0 && i + batch < todo.length) await new Promise((ok) => setTimeout(ok, pauseRatio * (Date.now() - t0)));
      }
      // vectors of entries that left the index go; a scan that found nothing (tree not there) never empties it
      const gone = want.size ? Object.keys(vec).filter((id) => !want.has(id)) : [];
      for (const id of gone) delete vec[id];
      if (gone.length) save();
      last = { at: new Date().toISOString(), embedded: n, total: Object.keys(vec).length, error: null };
    } catch (e) {
      last = { ...last, at: new Date().toISOString(), error: String(e.message || e) };
      // the service may still be loading its models: finish the index later instead of at the next deploy
      if (stalls++ < retries) setTimeout(() => refresh().catch(() => {}), retryMs).unref();
      throw e;
    }
    return last;
  }
  // One pass at a time (startup, a write and a first query may all ask at once); a call during a pass runs one more.
  let running = null, again = false;
  function refresh() {
    if (running) { again = true; return running; }
    running = (async () => {
      try { do { again = false; await once(); } while (again); return last; }
      finally { running = null; }
    })();
    return running;
  }
  async function query(q, limit = 10) {
    if (!Object.keys(vec).length) await refresh();
    const [qv] = await embed([q]);
    const lookup = buildLookup(schema, scan(schema, repo)).filter((e) => schema.semantic.statuses.includes(e.status));
    return semanticRank(lookup, vec, qv, limit);
  }
  return { refresh, query, status: () => ({ ...last, cached: Object.keys(vec).length }) };
}
