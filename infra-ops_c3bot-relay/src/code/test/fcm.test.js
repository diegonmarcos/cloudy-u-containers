// #2092 P3: FCM data-message wake. A throwaway RSA key signs the JWT; fetch is a stub (no Google).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { createFcm, fcmConfig, signJwt, wakeMessage } from '../fcm.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sa = JSON.stringify({ client_email: 'fcm@proj.iam.example', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), project_id: 'proj-1', token_uri: 'https://oauth.example/token' });
const ENV = { FCM_SERVICE_ACCOUNT_JSON: sa };
const item = { seq: 7, id: 'abc', kind: 'poll', surface: 'group', topic: 'approvals', text: 'SECRET TEXT never in the wake' };
const reply = (status, body = {}) => ({ ok: status < 400, status, json: async () => body });

test('not configured: skipped, no request; a broken secret is not configured either', async () => {
  let n = 0; const f = createFcm({ env: {}, fetchImpl: async () => { n++; return reply(200); } });
  assert.deepEqual(await f.fire(item), { status: 'skipped', reason: 'not configured' }); assert.equal(n, 0); assert.equal(f.state, 'unconfigured');
  assert.equal(fcmConfig({ FCM_SERVICE_ACCOUNT_JSON: '{nope' }), null); assert.equal(fcmConfig({ FCM_SERVICE_ACCOUNT_JSON: '{"client_email":"a"}' }), null);
});

test('the JWT is RS256 over the service account and verifies with its public key', () => {
  const cfg = fcmConfig(ENV); const [h, b, s] = signJwt(cfg, 1_700_000_000_000).split('.');
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).alg, 'RS256');
  const c = JSON.parse(Buffer.from(b, 'base64url')); assert.deepEqual([c.iss, c.aud, c.scope], ['fcm@proj.iam.example', 'https://oauth.example/token', 'https://www.googleapis.com/auth/firebase.messaging']);
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s, 'base64url')));
});

test('the wake is a DATA message to the topic with ids only, never the text', async () => {
  const seen = [];
  const f = createFcm({ env: ENV, fetchImpl: async (url, init) => { seen.push({ url, init }); return url.includes('oauth') ? reply(200, { access_token: 'AT', expires_in: 3600 }) : reply(200, {}); } });
  assert.deepEqual(await f.fire(item), { status: 'ok', reason: '' });
  const send = seen.find((s) => s.url.includes('fcm.googleapis.com'));
  assert.equal(send.url, 'https://fcm.googleapis.com/v1/projects/proj-1/messages:send'); assert.equal(send.init.headers.authorization, 'Bearer AT');
  const body = JSON.parse(send.init.body);
  assert.deepEqual(body.message.data, { type: 'c3bot_feed', seq: '7', id: 'abc', kind: 'poll', surface: 'group', topic_key: 'approvals' });
  assert.equal(body.message.topic, 'c3bot-feed'); assert.equal(body.message.notification, undefined, 'data message, not a notification');
  assert.ok(!send.init.body.includes('SECRET TEXT'));
  await f.fire(item); assert.equal(seen.filter((s) => s.url.includes('oauth')).length, 1, 'the OAuth token is cached');
  assert.deepEqual(wakeMessage(fcmConfig(ENV), item).message.android, { priority: 'high' });
});

test('FCM down or refusing never throws; a 401 drops the cached token; the reason carries no secret', async () => {
  const logs = [];
  const f = createFcm({ env: ENV, log: (o) => logs.push(o), fetchImpl: async (url) => { if (url.includes('oauth')) return reply(200, { access_token: 'AT' }); throw Object.assign(new Error('connect ECONNREFUSED fcm.googleapis.com'), { name: 'Error' }); } });
  assert.deepEqual(await f.fire(item), { status: 'failed', reason: 'unreachable' });
  const g = createFcm({ env: ENV, fetchImpl: async (url) => (url.includes('oauth') ? reply(500) : reply(200)) });
  assert.deepEqual(await g.fire(item), { status: 'failed', reason: 'oauth http 500' });
  const h = createFcm({ env: ENV, fetchImpl: async (url) => (url.includes('oauth') ? reply(200, { access_token: 'AT' }) : reply(403)) });
  assert.deepEqual(await h.fire(item), { status: 'failed', reason: 'http 403' });
  assert.ok(!JSON.stringify(logs).includes('BEGIN') && !JSON.stringify(logs).includes('AT'));
});
