'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const {
  eraseLearnerData,
  deleteLearnerAccount,
  deleteClerkUser,
  ClerkDeletionError,
  DeletionUnavailableError,
  DELETED_NAME,
  REMOVED_TEXT,
} = require('../src/services/accountDeletion');

/** A fake database that records the SQL it is given. */
function fakeDb({ user, tables = ['rag_conversations', 'ai_answer_reports'] }) {
  const queries = [];
  const sequelize = {
    transaction: async (work) => work({ id: 'tx' }),
    query: async (sql, options) => {
      if (sql.startsWith('SELECT to_regclass')) {
        const name = options.replacements.name.replace('public.', '');
        return [{ oid: tables.includes(name) ? 1 : null }];
      }
      queries.push({ sql, replacements: options.replacements, transaction: options.transaction });
      return [[], 0];
    },
  };
  const User = {
    normalizeEmail: (email) => email.trim().toLowerCase(),
    findOne: async ({ where }) => (user && where.email === user.email ? user : null),
  };
  return { sequelize, User, queries };
}

function fakeUser() {
  return {
    id: 42,
    email: 'learner@example.test',
    async update(values) {
      Object.assign(this, values);
      this.updated = values;
    },
  };
}

test('erasing removes what identifies the learner and keeps progress anonymously', async () => {
  const user = fakeUser();
  const db = fakeDb({ user });
  const id = await eraseLearnerData(db, ' Learner@Example.test ');
  assert.equal(id, 42);

  const sql = db.queries.map((q) => q.sql).join('\n');
  assert.match(sql, /DELETE FROM rag_conversations WHERE "userId" = :userId/);
  assert.match(sql, /UPDATE ai_answer_reports SET question = :removed, note = NULL WHERE user_id = :userId/);
  assert.match(sql, /DELETE FROM "announcementReads"/);
  assert.match(sql, /DELETE FROM "userRoles"/);
  // Learning records stay: nothing touches enrollments, progress or quiz attempts.
  assert.doesNotMatch(sql, /enrollments|enrollmentContentProgress|quiz_attempts/);
  for (const q of db.queries) {
    assert.equal(q.replacements.userId, 42);
    assert.equal(q.transaction.id, 'tx', 'every change runs in the one transaction');
  }
  assert.equal(db.queries.find((q) => q.sql.includes('ai_answer_reports')).replacements.removed, REMOVED_TEXT);

  assert.equal(user.name, DELETED_NAME);
  assert.match(user.email, /^deleted-42-[0-9a-f]{12}@deleted\.invalid$/);
  assert.equal(user.phone, null);
  assert.equal(user.displayName, null);
  assert.equal(user.imageUrl, null);
});

test('optional tables that do not exist are skipped', async () => {
  const db = fakeDb({ user: fakeUser(), tables: [] });
  await eraseLearnerData(db, 'learner@example.test');
  const sql = db.queries.map((q) => q.sql).join('\n');
  assert.doesNotMatch(sql, /rag_conversations|ai_answer_reports/);
});

test('an unknown email changes nothing', async () => {
  const db = fakeDb({ user: null });
  assert.equal(await eraseLearnerData(db, 'nobody@example.test'), null);
  assert.equal(db.queries.length, 0);
});

test('the Clerk user is deleted after the data; a missing Clerk user counts as done', async () => {
  const deleted = [];
  const clerkClient = { users: { deleteUser: async (id) => deleted.push(id) } };
  const db = fakeDb({ user: fakeUser() });
  const result = await deleteLearnerAccount({ email: 'learner@example.test', clerkUserId: 'user_1' }, { ...db, clerkClient });
  assert.deepEqual(result, { anonymisedUserId: 42 });
  assert.deepEqual(deleted, ['user_1']);

  const gone = { users: { deleteUser: async () => { throw Object.assign(new Error('not found'), { status: 404 }); } } };
  await deleteClerkUser('user_2', gone);

  const down = { users: { deleteUser: async () => { throw Object.assign(new Error('Clerk down'), { status: 500 }); } } };
  await assert.rejects(deleteClerkUser('user_3', down), ClerkDeletionError);
});

test('without CLERK_SECRET_KEY nothing is touched', async () => {
  const saved = process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_SECRET_KEY;
  try {
    const db = fakeDb({ user: fakeUser() });
    await assert.rejects(
      deleteLearnerAccount({ email: 'learner@example.test', clerkUserId: 'user_1' }, db),
      DeletionUnavailableError,
    );
    assert.equal(db.queries.length, 0);
  } finally {
    if (saved !== undefined) process.env.CLERK_SECRET_KEY = saved;
  }
});

/** Loads routers/me.js with fake models, sign-in check and deletion service. */
function loadMeRouter({ session, deletion }) {
  class AuthUnavailableError extends Error {}
  class FakeClerkDeletionError extends Error {}
  const calls = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/routers/me.js'), 'utf8'), {
    module,
    console: { log() {}, error() {} },
    require: (name) => {
      if (name === '../../models') return { User: {}, sequelize: {} };
      if (name === '../middlewares/authMiddleware') {
        return {
          checkUserEmail() {},
          bearerToken: (req) => (/^Bearer (\S+)$/.exec(req.headers.authorization || '') || [])[1] || null,
          verifyClerkSession: async (token) => {
            if (session === 'outage') throw new AuthUnavailableError('Clerk unreachable');
            return token === 'good' ? session : null;
          },
          forgetClerkUser: () => {},
          AuthUnavailableError,
        };
      }
      if (name === '../services/accountDeletion') {
        return {
          ClerkDeletionError: FakeClerkDeletionError,
          DeletionUnavailableError: class extends Error {},
          deleteLearnerAccount: async (who) => {
            calls.push(who);
            if (deletion === 'clerk-fails') throw new FakeClerkDeletionError('down');
            return { anonymisedUserId: 42 };
          },
        };
      }
      return require(name);
    },
  });
  const handler = module.exports.stack.find((layer) => layer.route?.methods.delete).route.stack.at(-1).handle;
  async function del({ body, auth }) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
    await handler({ body, headers: auth ? { authorization: `Bearer ${auth}` } : {} }, res);
    return res;
  }
  return { del, calls };
}

test('DELETE /v1/me needs the typed confirmation and a verified sign-in', async () => {
  const { del, calls } = loadMeRouter({ session: { userId: 'user_1', email: 'learner@example.test' } });
  assert.equal((await del({ body: {}, auth: 'good' })).statusCode, 400);
  assert.equal((await del({ body: { confirm: 'delete' }, auth: 'good' })).statusCode, 400);
  assert.equal((await del({ body: { confirm: 'DELETE' } })).statusCode, 401, 'no token, even if an email header were sent');
  assert.equal((await del({ body: { confirm: 'DELETE' }, auth: 'forged' })).statusCode, 401);
  assert.equal(calls.length, 0, 'nothing is deleted without a verified sign-in');

  const ok = await del({ body: { confirm: 'DELETE' }, auth: 'good' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.data.deleted, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ email: 'learner@example.test', clerkUserId: 'user_1' }]);
});

test('DELETE /v1/me reports a failed Clerk step and an unreachable sign-in check', async () => {
  const failing = loadMeRouter({ session: { userId: 'user_1', email: 'a@example.test' }, deletion: 'clerk-fails' });
  const res = await failing.del({ body: { confirm: 'DELETE' }, auth: 'good' });
  assert.equal(res.statusCode, 502);
  assert.match(res.data.error, /try again/);

  const outage = loadMeRouter({ session: 'outage' });
  const unavailable = await outage.del({ body: { confirm: 'DELETE' }, auth: 'good' });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(outage.calls.length, 0);
});
