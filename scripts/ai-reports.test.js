'use strict';
// POST /v1/ai-reports and the admin list/review routes ("Report this answer").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Load the router with the models replaced, so no database is needed.
const db = { users: [], reports: [], recentCount: 0 };
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = {
  id: modelsPath, filename: modelsPath, loaded: true,
  exports: {
    User: {
      normalizeEmail: (email) => email.trim().toLowerCase(),
      findOne: async ({ where }) => db.users.find((u) => u.email === where.email) || null,
      findAll: async ({ where }) => db.users.filter((u) => where.id.includes(u.id)),
    },
    AiAnswerReport: {
      count: async () => db.recentCount,
      create: async (values) => {
        const row = { id: db.reports.length + 1, status: 'open', ...values };
        db.reports.push(row);
        return row;
      },
      findAll: async ({ where }) => db.reports
        .filter((r) => !where.status || r.status === where.status)
        .map((r) => ({ ...r, toJSON: () => ({ ...r }) })),
      findByPk: async (id) => {
        const row = db.reports.find((r) => r.id === id);
        return row ? Object.assign(row, { save: async () => {}, toJSON: () => ({ ...row }) }) : null;
      },
    },
  },
};
const authPath = require.resolve('../src/middlewares/authMiddleware');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { checkUserEmail: (req, res, next) => next() } };

const { learnerAiReportsRouter, adminAiReportsRouter, validateReport } = require('../src/routers/aiReports');

function handler(router, method, routePath) {
  return router.stack.find((layer) => layer.route?.path === routePath && layer.route.methods[method]).route.stack.at(-1).handle;
}

async function call(fn, req) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.data = data; return this; },
  };
  await fn({ query: {}, params: {}, ...req }, res);
  return res;
}

const valid = { reason: 'incorrect', question: 'How do I greet visitors?', answer: 'Say hello.' };

test('validation accepts a minimal report and cleans the text', () => {
  const { value, error } = validateReport({ ...valid, question: '  How?\u0000 ', note: ' wrong steps ' });
  assert.equal(error, undefined);
  assert.equal(value.question, 'How?');
  assert.equal(value.note, 'wrong steps');
  assert.equal(value.source, 'chat');
  assert.equal(value.conversationId, null);
});

test('validation rejects bad reasons, sources, empty or oversized text and odd ids', () => {
  const bad = [
    null,
    { ...valid, reason: 'spam' },
    { ...valid, source: 'email' },
    { ...valid, question: '   ' },
    { ...valid, answer: 42 },
    { ...valid, answer: 'x'.repeat(20001) },
    { ...valid, note: 'x'.repeat(1001) },
    { ...valid, conversationId: "1'; drop table users;--" },
    { ...valid, conversationId: 'x'.repeat(65) },
  ];
  for (const body of bad) assert.ok(validateReport(body).error, JSON.stringify(body)?.slice(0, 60));
  assert.equal(validateReport({ ...valid, conversationId: '2c6b785b-5bbe-45b6-bd7f-873d997a99fa', source: 'voice' }).error, undefined);
});

test('a learner can report an answer; unknown learners and floods are refused', async () => {
  const post = handler(learnerAiReportsRouter, 'post', '/ai-reports');
  db.users = [{ id: 7, email: 'learner@example.test', name: 'Learner' }];
  db.reports = [];
  db.recentCount = 0;

  const ok = await call(post, { body: valid, userEmail: ' Learner@Example.test ' });
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.data.data.id, 1);
  assert.equal(db.reports[0].userId, 7);
  assert.equal(db.reports[0].reason, 'incorrect');

  assert.equal((await call(post, { body: { ...valid, reason: 'nope' }, userEmail: 'learner@example.test' })).statusCode, 400);
  assert.equal((await call(post, { body: valid, userEmail: 'someone@else.test' })).statusCode, 404);
  db.recentCount = 20;
  assert.equal((await call(post, { body: valid, userEmail: 'learner@example.test' })).statusCode, 429);
  assert.equal(db.reports.length, 1);
});

test('admins list reports with the learner and mark them reviewed', async () => {
  const list = handler(adminAiReportsRouter, 'get', '/ai-reports');
  const patch = handler(adminAiReportsRouter, 'patch', '/ai-reports/:id');

  const all = await call(list, {});
  assert.equal(all.statusCode, 200);
  assert.equal(all.data.data[0].user.email, 'learner@example.test');
  assert.equal((await call(list, { query: { status: 'bogus' } })).statusCode, 400);

  assert.equal((await call(patch, { params: { id: '1' }, body: { status: 'done' } })).statusCode, 400);
  assert.equal((await call(patch, { params: { id: 'x' }, body: { status: 'reviewed' } })).statusCode, 400);
  assert.equal((await call(patch, { params: { id: '99' }, body: { status: 'reviewed' } })).statusCode, 404);
  const done = await call(patch, { params: { id: '1' }, body: { status: 'reviewed' } });
  assert.equal(done.statusCode, 200);
  assert.equal((await call(list, { query: { status: 'open' } })).data.data.length, 0);
});

test('the admin routes are mounted behind requireAdmin', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
  assert.ok(app.indexOf("app.use('/api', adminAuth.requireAdmin)") < app.indexOf("app.use('/api', adminAiReportsRouter)"));
});
