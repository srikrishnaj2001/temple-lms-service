'use strict';
// GET /v1/courses/:courseId/certificate — a port of the learner website's
// certificate (src/lib/certificate.mjs + app/api/certificate/[courseId]).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const fontkit = require('@pdf-lib/fontkit');
const { PDFDocument } = require('pdf-lib');

// The service with the database models replaced (no database needed). The
// stubs read from `db`, which each test sets.
const db = {};
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = {
  id: modelsPath, filename: modelsPath, loaded: true,
  exports: {
    sequelize: { query: (...args) => db.query(...args) },
    Quiz: { findOne: (...args) => db.findQuiz(...args) },
    QuizAttempt: { findOne: (...args) => db.findAttempt(...args) },
    QuizQuestion: {},
    QuizOption: {},
  },
};
const { createCertificate, fitCertificateText, CertificateTextError, checkCertificateEligibility } = require('../src/services/certificate');

test('certificate PDF preserves accented names and titles', async () => {
  const name = 'Śrī Kṛṣṇa Dāsa';
  const bytes = await createCertificate({ name, courseTitle: 'Bhagavad-gītā: Foundations', issuedAt: new Date('2026-10-10T00:00:00Z') });
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 1);
  assert.equal(pdf.getSubject(), `Awarded to ${name}`);
  assert.equal(pdf.getTitle(), 'Certificate of completion - Bhagavad-gītā: Foundations');
  assert.deepEqual(pdf.getPage(0).getSize(), { width: 842, height: 595 });
});

test('long certificate text fits inside the border without truncation', async () => {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(fs.readFileSync(path.join(__dirname, '../src/assets/fonts/NotoSans-Regular.ttf')));
  for (const value of ['A very long learner name '.repeat(10).trim(), 'W'.repeat(150)]) {
    const { lines, size } = fitCertificateText(value, font, 32, 702, 3);
    assert.ok(lines.length <= 3);
    assert.ok(size >= 14);
    assert.ok(lines.every(line => font.widthOfTextAtSize(line, size) <= 702));
    assert.equal(lines.join('').replaceAll(' ', ''), value.replaceAll(' ', ''));
  }
  assert.throws(() => fitCertificateText('Unsupported 🦢', font, 32, 702, 3), CertificateTextError);
  assert.throws(() => fitCertificateText('W'.repeat(255), font, 32, 702, 3), CertificateTextError);
});

test('eligibility needs enrollment, every lesson completed and a fully submitted final, whatever the score', async () => {
  const state = {};
  const questions = [{ id: 1, options: [{ id: 11 }, { id: 12 }] }];
  const reset = () => Object.assign(state, {
    enrollment: { id: 7, courseTitle: 'Temple Etiquette' },
    counts: { total: 3, completed: 3 },
    final: { id: 9, questions },
    attempt: { answers: { 1: 12 } }, // a wrong answer still counts as submitted
  });
  Object.assign(db, {
    query: async (sql, { replacements }) => {
      assert.equal(replacements.courseId, 104);
      if (sql.includes('FROM enrollments')) {
        assert.equal(replacements.userId, 5);
        return state.enrollment ? [state.enrollment] : [];
      }
      assert.equal(replacements.enrollmentId, 7);
      return [state.counts];
    },
    findQuiz: async ({ where }) => { assert.deepEqual(where, { courseId: 104, isPublished: true }); return state.final; },
    findAttempt: async ({ where }) => { assert.deepEqual(where, { quizId: 9, userId: 5 }); return state.attempt; },
  });
  const check = () => checkCertificateEligibility(5, 104);

  reset();
  assert.deepEqual(await check(), { ok: true, courseTitle: 'Temple Etiquette' });

  const failures = [
    [() => { state.enrollment = null; }, 404],
    [() => { state.counts = { total: 0, completed: 0 }; }, 403],
    [() => { state.counts = { total: 3, completed: 2 }; }, 403],
    [() => { state.final = null; }, 403],
    [() => { state.attempt = null; }, 403],
    [() => { state.attempt = { answers: {} }; }, 403],
    [() => { state.attempt = { answers: { 1: 99 } }; }, 403],
  ];
  for (const [change, status] of failures) {
    reset();
    change();
    const result = await check();
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
  }
});

test('the route checks eligibility on the server, uses the profile name and fails closed', async () => {
  let user = { id: 5, name: 'Google Name', displayName: 'Śrī Dāsa' };
  let eligibility = { ok: true, courseTitle: 'Temple Etiquette' };
  let eligibilityError = null;
  let createError = null;
  const created = [];
  class CertificateTextError extends Error {}
  const module = { exports: {} };
  const routerPath = path.join(__dirname, '../src/routers/courses.js');
  vm.runInNewContext(fs.readFileSync(routerPath, 'utf8'), {
    module,
    Buffer,
    require: name => name === '../services/courses' ? {}
      : name === '../services/certificate' ? {
        CertificateTextError,
        checkCertificateEligibility: async (userId, courseId) => {
          assert.equal(userId, 5);
          assert.equal(courseId, 104);
          if (eligibilityError) throw eligibilityError;
          return eligibility;
        },
        createCertificate: async (input) => {
          if (createError) throw createError;
          created.push(input);
          return new Uint8Array([37, 80, 68, 70]);
        },
      }
      : name === '../../models' ? { User: {
        normalizeEmail: email => email.trim().toLowerCase(),
        findOne: async ({ where }) => { assert.equal(where.email, 'learner@example.test'); return user; },
      } }
      : name === '../middlewares/authMiddleware' ? { checkUserEmail() {} }
      : require(name),
  });
  const handler = module.exports.stack.find(layer => layer.route?.path === '/:courseId/certificate').route.stack.at(-1).handle;
  async function get(courseId = '104') {
    const res = {
      statusCode: 200, headers: {},
      status(code) { this.statusCode = code; return this; },
      set(values) { Object.assign(this.headers, values); return this; },
      json(data) { this.data = data; return this; },
      send(body) { this.body = body; return this; },
    };
    await handler({ params: { courseId }, userEmail: ' Learner@example.test ' }, res);
    return res;
  }

  const ok = await get();
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['Content-Type'], 'application/pdf');
  assert.equal(ok.headers['Content-Disposition'], 'attachment; filename="certificate-104.pdf"');
  assert.equal(ok.headers['Cache-Control'], 'private, no-store');
  assert.ok(Buffer.isBuffer(ok.body));
  assert.deepEqual({ ...created.at(-1) }, { name: 'Śrī Dāsa', courseTitle: 'Temple Etiquette' });

  user = { id: 5, name: 'Google Name', displayName: null };
  await get();
  assert.equal(created.at(-1).name, 'Google Name');

  assert.equal((await get('1 OR 1=1')).statusCode, 400);
  assert.equal((await get('../x')).statusCode, 400);

  eligibility = { ok: false, status: 403, error: 'Course is not yet complete' };
  const locked = await get();
  assert.equal(locked.statusCode, 403);
  assert.equal(locked.data.error, 'Course is not yet complete');

  eligibility = { ok: true, courseTitle: 'Temple Etiquette' };
  eligibilityError = new Error('database down');
  assert.equal((await get()).statusCode, 503);
  eligibilityError = null;

  createError = new CertificateTextError('too long');
  const unfit = await get();
  assert.equal(unfit.statusCode, 422);
  assert.equal(unfit.data.error, 'too long');
  createError = new Error('disk');
  assert.equal((await get()).statusCode, 503);
  createError = null;

  user = null;
  assert.equal((await get()).statusCode, 404);
  assert.equal(created.length, 2);
});
