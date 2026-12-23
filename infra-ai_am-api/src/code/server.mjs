// server.mjs: entry point of am-api (#2098). Configuration comes from build.json `runtime` (copied into the image
// beside this file by the image-wrapper generator) and the environment the compose file sets; secrets
// (GH_TOKEN for the push, AM_PROPOSE_TOKEN, AM_LIFECYCLE_TOKEN) come from the container's own sops material.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, findRepo, writeIndexes } from './am.mjs';
import { createApp } from './app.mjs';
import { makeVerifier } from './jwt.mjs';
import { makeSemantic } from './semantic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const bj = [process.env.BUILD_JSON_PATH, path.join(HERE, 'build.json'), path.join(HERE, '..', '..', 'build.json')].filter(Boolean).find((p) => fs.existsSync(p));
const RT = bj ? (JSON.parse(fs.readFileSync(bj, 'utf8')).runtime || {}) : {};
const schema = loadSchema(path.join(HERE, 'memory.schema.json'));
const repo = findRepo(schema, process.env.AM_REPO);
if (!repo) { console.error(`[am-api] memory repo not found (AM_REPO=${process.env.AM_REPO || ''}, AGENT_GIT_TREE=${process.env.AGENT_GIT_TREE || ''}); serving 503 on /health`); }
const auth = RT.authelia || {};
const verify = makeVerifier({ jwksUrl: process.env.JWKS_URL || auth.jwks_url, issuer: process.env.ISSUER || auth.issuer, cacheTtlS: auth.jwks_cache_ttl_s || 300 });
const semantic = repo && process.env.AM_SEMANTIC !== '0' ? makeSemantic({
  schema, repo, url: process.env.AM_EMBED_URL || schema.semantic.url, model: schema.semantic.model,
  cacheFile: path.join(process.env.AM_DATA || '/data', 'vectors.json'),
  // #2133 the embeddings service is on demand: a request that finds it stopped is held while it loads the models (wake_timeout_s 420 in
  // its build.json), so this budget is longer than that, never the 20 s default that a cold start would always miss.
  timeoutMs: Number(process.env.AM_EMBED_TIMEOUT_MS) || 480000,
  batch: RT.semantic?.batch, pauseRatio: RT.semantic?.pause_ratio,
}) : null;
const app = createApp({
  schema, repo: repo || '/nonexistent', verify, semantic,
  proposeToken: process.env.AM_PROPOSE_TOKEN || '', lifecycleToken: process.env.AM_LIFECYCLE_TOKEN || '',
  readOnlyClients: schema.api.read_only_clients, noRemote: process.env.AM_NO_REMOTE === '1',
});
if (!process.env.AM_PROPOSE_TOKEN) console.warn('[am-api] WARNING: AM_PROPOSE_TOKEN unset: container agents cannot propose memories');
if (!process.env.GH_TOKEN && !process.env.GH_FLEET_TOKEN) console.warn('[am-api] WARNING: no GH_TOKEN: writes commit locally but cannot push');
if (repo) { try { writeIndexes(schema, repo, { check: true }); } catch (e) { console.warn('[am-api] index check failed: ' + e.message); } }
const port = Number(process.env.PORT || schema.api.port);
const host = process.env.BIND_HOST || '127.0.0.1';
app.listen(port, host, () => console.log(`[am-api] listening on ${host}:${port}, store ${repo || 'MISSING'}`));
if (semantic) semantic.refresh().then((s) => console.log(`[am-api] semantic index: ${s.total} vectors`)).catch((e) => console.warn('[am-api] semantic refresh failed: ' + e.message));
