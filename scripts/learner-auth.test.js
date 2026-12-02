'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCheckUserEmail, verifyClerkToken } = require('../src/middlewares/authMiddleware');
const { createRagGuard, createRagLimiter } = require('../src/middlewares/ragAuth');

const tokens = { good: 'learner@example.test', other: 'other@example.test' };
const verify = async (token) => {
  if (token === 'outage') throw new Error('Clerk unreachable');
  return tokens[token] || null;
};

function call(middleware, { headers = {}, admin, path = '/x', method = 'GET' } = {}) {
  const req = { headers: { ...headers }, admin, path, method };
  const res = {
    code: 200,
    body: undefined,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextCalled = false;
  return Promise.resolve(middleware(req, res, () => { nextCalled = true; }))
    .then(() => ({ req, res, nextCalled }));
}

const learnerAuth = (mode) => createCheckUserEmail({ mode: () => mode, verify });

test('header mode behaves exactly as before', async () => {
  const ok = await call(learnerAuth('header'), { headers: { 'user-email': 'Learner@Example.test', authorization: 'Bearer junk' } });
  assert.equal(ok.nextCalled, true);
  assert.equal(ok.req.userEmail, 'Learner@Example.test');

  const missing = await call(learnerAuth('header'), { headers: { authorization: 'Bearer good' } });
  assert.equal(missing.nextCalled, false);
  assert.equal(missing.res.code, 401);
  assert.deepEqual(missing.res.body, { success: false, message: 'Authentication failed. User email is required in headers.' });
});

test('both mode prefers a verified token and otherwise falls back to the header', async () => {
  const viaToken = await call(learnerAuth('both'), { headers: { 'user-email': tokens.other, authorization: 'Bearer good' } });
  assert.equal(viaToken.req.userEmail, tokens.good);
  assert.equal(viaToken.req.authVia, 'token');

  const badToken = await call(learnerAuth('both'), { headers: { 'user-email': tokens.other, authorization: 'Bearer forged' } });
  assert.equal(badToken.req.userEmail, tokens.other);
  assert.equal(badToken.req.authVia, 'header');

  const outage = await call(learnerAuth('both'), { headers: { 'user-email': tokens.other, authorization: 'Bearer outage' } });
  assert.equal(outage.req.userEmail, tokens.other);

  const nothing = await call(learnerAuth('both'), { headers: { authorization: 'Bearer forged' } });
  assert.equal(nothing.res.code, 401);
});

test('token mode ignores the header and needs a verified token', async () => {
  const headerOnly = await call(learnerAuth('token'), { headers: { 'user-email': tokens.good } });
  assert.equal(headerOnly.nextCalled, false);
  assert.equal(headerOnly.res.code, 401);

  const forged = await call(learnerAuth('token'), { headers: { 'user-email': tokens.good, authorization: 'Bearer forged' } });
  assert.equal(forged.res.code, 401);

  const outage = await call(learnerAuth('token'), { headers: { authorization: 'Bearer outage' } });
  assert.equal(outage.res.code, 503);

  const ok = await call(learnerAuth('token'), { headers: { 'user-email': tokens.other, authorization: 'bearer good' } });
  assert.equal(ok.nextCalled, true);
  assert.equal(ok.req.userEmail, tokens.good);
});

test('admin sessions keep working in every mode', async () => {
  for (const mode of ['header', 'both', 'token']) {
    const result = await call(learnerAuth(mode), { admin: { email: 'admin@example.test' }, headers: { authorization: 'Bearer admin-session' } });
    assert.equal(result.nextCalled, true, mode);
    assert.equal(result.req.userEmail, 'admin@example.test', mode);
  }
});

const ragGuard = (mode, secret) => createRagGuard({ mode: () => mode, verify, voiceSecret: () => secret });

test('AI Guru guard leaves requests untouched in header mode', async () => {
  const result = await call(ragGuard('header'), { path: '/conversations', headers: { 'user-email': tokens.other } });
  assert.equal(result.nextCalled, true);
  assert.equal(result.req.headers['user-email'], tokens.other);
});

test('AI Guru guard sets the verified email and drops unverified ones in token mode', async () => {
  const verified = await call(ragGuard('token'), { path: '/conversations', headers: { 'user-email': tokens.other, authorization: 'Bearer good' } });
  assert.equal(verified.nextCalled, true);
  assert.equal(verified.req.headers['user-email'], tokens.good);

  const anonymous = await call(ragGuard('token'), { path: '/ask', method: 'POST', headers: { 'user-email': tokens.other } });
  assert.equal(anonymous.nextCalled, true);
  assert.equal(anonymous.req.headers['user-email'], undefined);

  const forged = await call(ragGuard('token'), { path: '/conversations', headers: { authorization: 'Bearer forged' } });
  assert.equal(forged.nextCalled, false);
  assert.equal(forged.res.code, 401);

  const bothMode = await call(ragGuard('both'), { path: '/conversations', headers: { 'user-email': tokens.other } });
  assert.equal(bothMode.req.headers['user-email'], tokens.other);

  const admin = await call(ragGuard('token'), { path: '/admin/reindex', headers: { authorization: 'Bearer rag-admin-token' } });
  assert.equal(admin.nextCalled, true);
});

test('voice tool secret is enforced only when configured', async () => {
  const open = await call(ragGuard('header'), { path: '/ask/sync', method: 'POST' });
  assert.equal(open.nextCalled, true);

  const wrong = await call(ragGuard('header', 's3cret'), { path: '/ask/sync', method: 'POST', headers: { 'x-voice-tool-secret': 'nope' } });
  assert.equal(wrong.nextCalled, false);
  assert.equal(wrong.res.code, 401);

  const right = await call(ragGuard('token', 's3cret'), { path: '/ask/sync', method: 'POST', headers: { 'x-voice-tool-secret': 's3cret', 'user-email': tokens.good } });
  assert.equal(right.nextCalled, true);
  assert.equal(right.req.voiceTool, true);
  assert.equal(right.req.headers['user-email'], tokens.good);
});

test('Clerk verification treats a malformed token as invalid, not as an outage', async () => {
  const saved = process.env.CLERK_SECRET_KEY;
  process.env.CLERK_SECRET_KEY = 'sk_test_not_a_real_key';
  try {
    assert.equal(await verifyClerkToken('not-a-jwt'), null);
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    assert.equal(await verifyClerkToken(`${part({ alg: 'RS256', typ: 'JWT' })}.${part({ sub: 'user_x' })}.c2ln`), null);
  } finally {
    if (saved === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = saved;
  }
});

test('AI Guru rate limit is off unless a positive limit is set', () => {
  assert.equal(createRagLimiter(NaN), null);
  assert.equal(createRagLimiter(0), null);
  assert.equal(typeof createRagLimiter(60), 'function');
});
