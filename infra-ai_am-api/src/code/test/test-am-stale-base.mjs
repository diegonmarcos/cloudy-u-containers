// #2134: am-api is the single writer of the memory repo, which it reads from a Gitea pull-mirror (stale by up to the
// mirror interval) and pushes to GitHub. A push rejected because the mirror lags must re-base on the push url and land.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const CODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const am = await import(pathToFileURL(path.join(CODE, 'am.mjs')).href);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? pass++ : (fail++, console.error(`FAIL ${n}${d ? ' - ' + d : ''}`)));
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'am-stale-'));
try {
  const gh = path.join(T, 'github.git'), mirror = path.join(T, 'mirror.git'), me = path.join(T, 'me'), other = path.join(T, 'other');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', gh]);
  git(T, 'clone', '-q', gh, other); fs.writeFileSync(path.join(other, 'a.md'), 'a\n'); git(other, 'add', '-A'); git(other, 'commit', '-qm', 'seed'); git(other, 'branch', '-M', 'main'); git(other, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', '--bare', gh, mirror]);                       // the mirror, at the seed
  git(T, 'clone', '-q', mirror, me); git(me, 'config', 'remote.origin.pushurl', gh);  // fetch from the mirror, push to GitHub
  fs.writeFileSync(path.join(other, 'b.md'), 'b\n'); git(other, 'add', '-A'); git(other, 'commit', '-qm', 'newer on github'); git(other, 'push', '-q', 'origin', 'main'); // mirror now stale
  fs.writeFileSync(path.join(me, 'c.md'), 'c\n');
  const r = am.commitPush(me, ['c.md'], 'memory: stale-base write', { name: 'am-api' });
  check('SB1 the write is pushed although the mirror is behind', r.pushed === true, JSON.stringify(r));
  const log = git(gh, 'log', '--format=%s', 'main');
  check('SB2 GitHub holds both the newer commit and the write (no force, no loss)', log.includes('newer on github') && log.includes('stale-base write'), log + ' | diag: ' + (() => { try { return JSON.stringify({ git: git(T, '--version').trim(), node: process.version, gh_all: git(gh, 'log', '--all', '--format=%h %s %D').trim(), me_log: git(me, 'log', '--all', '--format=%h %s %D').trim(), me_cfg: git(me, 'config', '--local', '--list').trim(), mirror: git(mirror, 'log', '--all', '--format=%s').trim(), r: r, push_url: git(me, 'remote', 'get-url', '--push', 'origin').trim(), manual_push: (() => { try { return git(me, 'push', 'origin', 'HEAD:main').trim() || 'ok'; } catch (e) { return String(e.stderr || e.message).trim(); } })(), gh_after: git(gh, 'log', '--all', '--format=%h %s').trim(), head: (() => { try { return git(me, 'symbolic-ref', '-q', 'HEAD').trim(); } catch (e) { return 'DETACHED'; } })(), status: git(me, 'status', '-sb').trim() }); } catch (e) { return String(e); } })());
  const env = { GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*', GIT_CONFIG_KEY_1: 'url.http://m/.insteadOf', GIT_CONFIG_VALUE_1: 'https://github.com/x/', GIT_CONFIG_KEY_2: 'url.https://github.com/x/.pushInsteadOf', GIT_CONFIG_VALUE_2: 'http://m/', GIT_CONFIG_KEY_3: 'credential.x.helper', GIT_CONFIG_VALUE_3: 'h' };
  const u = am.upstreamGitEnv(env);
  check('SB3 insteadOf rules are dropped, pushInsteadOf and others kept, re-indexed',
    u.GIT_CONFIG_COUNT === '3' && u.GIT_CONFIG_KEY_0 === 'safe.directory' && u.GIT_CONFIG_KEY_1 === 'url.https://github.com/x/.pushInsteadOf' && u.GIT_CONFIG_KEY_2 === 'credential.x.helper' && u.GIT_CONFIG_VALUE_2 === 'h' && u.GIT_CONFIG_KEY_3 === undefined, JSON.stringify(u));
} catch (e) { fail++; console.error('FAIL harness: ' + (e.stack || e)); }
finally { fs.rmSync(T, { recursive: true, force: true }); }
console.log(`am-api stale-base tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
