// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : infra-cloud_cloudflare-worker/src/test-email-forwarder.mjs
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// Unit tests for email-forwarder.js (run: node src/test-email-forwarder.mjs, exit 0 = pass).
// Mocks global fetch; no network. Proves the leg/acceptance contract (#1811):
//   Google + Maddy + Stalwart run in parallel; accept if any lands; reject only if
//   all three fail; each failed leg retries in the background and logs its own
//   lost-leg line; live.com fallback is unchanged; each store gets exactly ONE
//   leg and maddy's is the non-mirroring maddy-direct target (no duplicate in
//   Stalwart, which used to be fed by maddy's stalwart_queue).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';

// EMAIL_FORWARDER points a mutant run at a changed copy of the worker.
const { default: worker, _retry, MAIL_TARGETS, retryLeg } =
  await import(process.env.EMAIL_FORWARDER || './email-forwarder.js');

// Virtual clock: sleeps are recorded and woken in time order, so legs that wait at the same time do not add up.
let clock = 0;
let sleeps = [];
let waiting = [];
let pump = null;
function wake() {
  pump = null;
  if (!waiting.length) return;
  waiting.sort((a, b) => a.at - b.at);
  const next = waiting.shift();
  clock = Math.max(clock, next.at);
  next.resolve();
  pump = setTimeout(wake, 10);
}
_retry.now = () => clock;
_retry.sleep = (ms) => new Promise((resolve) => {
  sleeps.push(ms);
  waiting.push({ at: clock + ms, resolve });
  pump ??= setTimeout(wake, 10);
});
_retry.random = () => 0;
// The declared store-leg schedule (#2420). Shortening it in the worker is a failure here.
const SCHEDULE_MS = [1000, 2000, 4000, 8000, 16000];
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = {
  GOOGLE_EMAIL: 'me@x.test', GOOGLE_SA_EMAIL: 'sa@x.test',
  GOOGLE_SA_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  HTTP_TO_SMTP_PROXY_API_URL: 'https://proxy.test/mail/http-to-smtp',
  C3_HEALTH_URL: 'https://health.test/', C3_BEARER_TOKEN: 't',
  HTTP_TO_SMTP_PROXY_API_KEY: 'k', BACKUP_EMAIL: 'bk@x.test',
};

// behaviour: { google: n failures before success (Infinity = never), maddy: same, stalwart: same, healthy }
function setup({ google = 0, maddy = 0, stalwart = 0, healthy = true, googleThrows = false } = {}) {
  const calls = { google: 0, maddy: 0, stalwart: 0, targets: [], other: [] };
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'a' });
    if (url.includes('gmail.googleapis.com')) {
      if (googleThrows) throw new Error('boom');
      return ++calls.google > google ? Response.json({ id: '1' }) : new Response('err', { status: 500 });
    }
    if (url === env.HTTP_TO_SMTP_PROXY_API_URL) {
      const target = (init.headers || {})['X-Mail-Target'];
      calls.targets.push(target);
      if (target === MAIL_TARGETS.maddy) {
        return ++calls.maddy > maddy ? Response.json({ status: 'delivered' }) : new Response('err', { status: 502 });
      }
      if (target === MAIL_TARGETS.stalwart) {
        return ++calls.stalwart > stalwart ? Response.json({ status: 'delivered' }) : new Response('err', { status: 503 });
      }
      calls.other.push(`bridge target=${target}`);
      return new Response('?', { status: 400 });
    }
    if (url === env.C3_HEALTH_URL) return healthy ? Response.json({ status: 'healthy' }) : new Response('x', { status: 500 });
    calls.other.push(url);
    return new Response('?', { status: 404 });
  };
  const logs = [];
  console.error = (...a) => logs.push(a.join(' '));
  console.warn = () => {}; console.log = () => {};
  return { calls, logs };
}

async function run(opts) {
  const { calls, logs } = setup(opts);
  clock = 0; sleeps = [];
  const pending = [];
  const out = { rejected: null, forwarded: false };
  const message = {
    from: 'a@s.test', to: 'me@x.test',
    headers: new Map([['Message-ID', '<id1@s.test>']]),
    raw: new Response('Subject: hi\r\n\r\nbody').body,
    setReject: (r) => { out.rejected = r; },
    forward: async () => { out.forwarded = true; },
  };
  await worker.email(message, env, { waitUntil: (p) => pending.push(p) });
  const inline = { ...calls };
  await Promise.all(pending);
  return { ...out, inline, calls, logs };
}

const tests = {
  async 'a failed store leg is retried on the declared schedule inside the 30 s waitUntil limit'() {
    const r = await run({ maddy: Infinity });
    assert.equal(r.calls.maddy, 1 + SCHEDULE_MS.length);
    assert.deepEqual(sleeps.slice(0, 4), SCHEDULE_MS.slice(0, 4));
    assert.equal(sleeps[4], 29000 - 15000 - 1000);      // the last step is shortened to fit
    assert.ok(clock < 30000, `ran to ${clock}ms`);
  },
  async 'jitter shortens each step by at most a quarter and all five retries still run'() {
    _retry.random = () => 1;
    try {
      const r = await run({ stalwart: Infinity });
      assert.deepEqual(sleeps, SCHEDULE_MS.map((ms) => ms * 0.75));
      assert.equal(r.calls.stalwart, 6);
    } finally { _retry.random = () => 0; }
  },
  async 'a gap of 20 s (an edge redeploy) loses no store copy'() {
    setup();
    clock = 0; sleeps = [];
    const up = () => clock >= 20000;
    const r = await retryLeg('x', async () => ({ ok: up(), status: up() ? 'ok' : 'HTTP 502' }),
      { scheduleMs: SCHEDULE_MS, jitter: 0.25, deadline: 29000 }, 'HTTP 502');
    assert.equal(r.ok, true);
  },
  async 'slow attempts stop at the window and the loss is still logged with its message-id'() {
    const r0 = setup({ maddy: Infinity });
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const res = await inner(url, init);
      if ((init?.headers || {})['X-Mail-Target'] === MAIL_TARGETS.maddy) clock += 10000;
      return res;
    };
    clock = 0; sleeps = [];
    const pending = [];
    await worker.email({ from: 'a@s.test', to: 'me@x.test', headers: new Map([['Message-ID', '<slow@s.test>']]),
      raw: new Response('b').body, setReject: () => {}, forward: async () => {} }, env, { waitUntil: (p) => pending.push(p) });
    const start = clock;
    await Promise.all(pending);
    assert.ok(r0.calls.maddy < 6);
    assert.ok(clock - start <= 30000 + 10000, 'no attempt is started after the window');
    assert.ok(r0.logs.some((l) => /^MESH_LEG_LOST target=maddy message_id=<slow@s.test>/.test(l)));
  },
  async 'both ok: accepted, no retries, no loss logs'() {
    const r = await run();
    assert.equal(r.rejected, null);
    assert.deepEqual([r.calls.google, r.calls.maddy, r.calls.stalwart], [1, 1, 1]);
    assert.equal(r.logs.filter((l) => /LEG_LOST/.test(l)).length, 0);
  },
  async 'legs run in parallel: both attempted inline even if one fails'() {
    const r = await run({ google: Infinity });
    assert.equal(r.inline.google, 1); assert.equal(r.inline.maddy, 1); assert.equal(r.inline.stalwart, 1);
  },
  async 'all three legs are attempted inline even if two fail'() {
    const r = await run({ google: Infinity, maddy: Infinity });
    assert.ok(r.inline.google >= 1 && r.inline.maddy >= 1 && r.inline.stalwart >= 1);
    assert.deepEqual([r.calls.google, r.calls.maddy, r.calls.stalwart], [3, 6, 1]); // google: 1 + 2 retries; a store leg: 1 + 5
    assert.equal(r.rejected, null);                 // stalwart landed -> accepted
  },
  async 'stalwart down, others ok: accepted; stalwart retried then JMAP_LEG_LOST'() {
    const r = await run({ stalwart: Infinity });
    assert.equal(r.rejected, null);
    assert.equal(r.calls.stalwart, 6);
    assert.ok(r.logs.some((l) => /^JMAP_LEG_LOST target=stalwart message_id=<id1@s.test> from=a@s.test to=me@x.test status=HTTP 503/.test(l)));
    assert.ok(!r.logs.some((l) => /MESH_LEG_LOST|GOOGLE_LEG_LOST/.test(l)));
  },
  async 'stalwart transient: recovered by background retry'() {
    const r = await run({ stalwart: 1 });
    assert.equal(r.calls.stalwart, 2);
    assert.equal(r.logs.filter((l) => /LEG_LOST/.test(l)).length, 0);
  },
  async 'google down, maddy ok: accepted; google retried then GOOGLE_LEG_LOST'() {
    const r = await run({ google: Infinity });
    assert.equal(r.rejected, null);
    assert.equal(r.calls.google, 3);               // 1 inline + 2 background
    assert.ok(r.logs.some((l) => /^GOOGLE_LEG_LOST target=google message_id=<id1@s.test>/.test(l)));
    assert.ok(!r.logs.some((l) => /MESH_LEG_LOST/.test(l)));
  },
  async 'maddy down, google ok: accepted; MESH_LEG_LOST target=maddy'() {
    const r = await run({ maddy: Infinity });
    assert.equal(r.rejected, null);
    assert.equal(r.calls.maddy, 6);
    assert.ok(r.logs.some((l) => /^MESH_LEG_LOST target=maddy message_id=<id1@s.test> from=a@s.test to=me@x.test status=HTTP 502/.test(l)));
  },
  async 'maddy transient: recovered by background retry, nothing logged lost'() {
    const r = await run({ maddy: 1 });
    assert.equal(r.rejected, null);
    assert.equal(r.calls.maddy, 2);
    assert.equal(r.logs.filter((l) => /LEG_LOST/.test(l)).length, 0);
  },
  async 'google transient: recovered by background retry'() {
    const r = await run({ google: 2 });
    assert.equal(r.calls.google, 3);
    assert.equal(r.logs.filter((l) => /LEG_LOST/.test(l)).length, 0);
  },
  async 'all three down: rejected so the sender retries'() {
    const r = await run({ google: Infinity, maddy: Infinity, stalwart: Infinity });
    assert.match(r.rejected, /all failed/);
  },
  async 'google + maddy down but stalwart ok: NOT rejected'() {
    const r = await run({ google: Infinity, maddy: Infinity });
    assert.equal(r.rejected, null);
  },
  async 'google leg throwing does not lose the maddy result'() {
    const r = await run({ googleThrows: true });
    assert.equal(r.rejected, null);
  },
  async 'unhealthy: live.com fallback still forwards'() {
    const r = await run({ healthy: false });
    assert.equal(r.forwarded, true); assert.equal(r.rejected, null);
  },
  async 'healthy: no live.com forward'() {
    assert.equal((await run()).forwarded, false);
  },
  async 'each store gets exactly one leg; maddy leg is the non-mirroring maddy-direct (no Stalwart duplicate)'() {
    const r = await run();
    assert.deepEqual(r.calls.other, []);
    assert.deepEqual([...r.calls.targets].sort(), ['maddy-direct', 'stalwart']);
    assert.equal(MAIL_TARGETS.maddy, 'maddy-direct');   // never the mirroring maddy:25 next to a stalwart leg
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); process.stdout.write(`ok:   ${name}\n`); }
  catch (e) { failed++; process.stdout.write(`FAIL: ${name}\n  ${e.message}\n`); }
}

// Mutants: each change to the worker must turn this file red.
if (!process.env.EMAIL_FORWARDER) {
  const { spawnSync } = await import('node:child_process');
  const src = readFileSync(new URL('./email-forwarder.js', import.meta.url), 'utf8');
  const mutants = {
    'retry schedule shorter than declared': ['[1000, 2000, 4000, 8000, 16000]', '[1000, 2000]'],
    'no 16 s step': ['4000, 8000, 16000]', '4000, 8000]'],
    'window shorter than the schedule needs': ['windowMs: 29000', 'windowMs: 8000'],
    'retries past the wall-time limit': ['windowMs: 29000', 'windowMs: 60000'],
    'no jitter': ['jitter: 0.25,', 'jitter: 0,'],
    'a lost leg is not logged': ["notifyLegLost('MESH_LEG_LOST'", "void ('MESH_LEG_LOST'"],
  };
  const dir = mkdtempSync(join(tmpdir(), 'fwd-mutant-'));
  let n = 0;
  for (const [name, [from, to]] of Object.entries(mutants)) {
    const file = join(dir, `m${n++}.mjs`);
    const red = src.includes(from) && (writeFileSync(file, src.replace(from, to)),
      spawnSync(process.execPath, [new URL(import.meta.url).pathname], { env: { ...process.env, EMAIL_FORWARDER: pathToFileURL(file).href } }).status !== 0);
    if (!red) failed++;
    process.stdout.write(`${red ? 'ok:  ' : 'FAIL:'} mutant '${name}' is red\n`);
  }
  rmSync(dir, { recursive: true, force: true });
}
process.stdout.write(failed ? `FAILED (${failed})\n` : 'PASS\n');
process.exit(failed ? 1 : 0);
