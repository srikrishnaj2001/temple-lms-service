'use strict';
// Quiz ticks: GET /v1/courses/:courseId/quiz-content-ids says, for each lesson
// quiz and the final assessment, whether this learner has tried and passed it.
const test = require('node:test');
const assert = require('node:assert/strict');

// Models replaced, so no database is needed.
const db = { lessonAttempts: [], finalAttempts: [], queries: [] };
const lessonQuizzes = [{ id: 4, contentId: 40 }, { id: 5, contentId: 50 }, { id: 6, contentId: 60 }];
const final = { id: 9, title: 'Final Assessment', passingScore: 70, questions: [
  { id: 1, options: [{ id: 11 }, { id: 12 }] },
  { id: 2, options: [{ id: 21 }, { id: 22 }] },
] };
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = {
  id: modelsPath, filename: modelsPath, loaded: true,
  exports: {
    Content: {}, Module: {}, QuizQuestion: {}, QuizOption: {},
    User: { normalizeEmail: (email) => email.toLowerCase(), findOne: async () => ({ id: 7 }) },
    Quiz: { findAll: async () => lessonQuizzes, findOne: async () => final },
    QuizAttempt: {
      findAll: async ({ where }) => {
        db.queries.push(where);
        return where.quizId === final.id ? db.finalAttempts : db.lessonAttempts;
      },
    },
    sequelize: { query: async () => [{ id: 1 }] }, // enrolled
  },
};
const authPath = require.resolve('../src/middlewares/authMiddleware');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { checkUserEmail: (req, res, next) => next() } };
const servicePath = require.resolve('../src/services/quizService');
require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true, exports: {} };

const { learnerQuizRouter } = require('../src/routers/quizRoutes');
const route = learnerQuizRouter.stack.find((layer) => layer.route?.path === '/courses/:courseId/quiz-content-ids').route.stack.at(-1).handle;

async function lookup() {
  db.queries = [];
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  await route({ params: { courseId: '3' }, userEmail: 'learner@example.test' }, res);
  assert.equal(res.statusCode, 200);
  return res.data.data;
}

test('no attempts: every quiz untried and not passed', async () => {
  db.lessonAttempts = [];
  db.finalAttempts = [];
  const data = await lookup();
  assert.deepEqual(data.contentIds, [40, 50, 60]);
  assert.deepEqual(data.quizzes, [
    { contentId: 40, quizId: 4, attempted: false, passed: false },
    { contentId: 50, quizId: 5, attempted: false, passed: false },
    { contentId: 60, quizId: 6, attempted: false, passed: false },
  ]);
  assert.equal(data.courseQuiz.passed, false);
  assert.equal(data.courseQuiz.submitted, false);
});

test('lesson quizzes: passed once counts as passed, a failed try as tried', async () => {
  db.lessonAttempts = [
    { quizId: 4, passed: false },
    { quizId: 4, passed: true }, // retook and passed
    { quizId: 5, passed: false }, // tried, not passed yet
  ];
  db.finalAttempts = [];
  const data = await lookup();
  assert.deepEqual(data.quizzes.map(({ quizId, attempted, passed }) => ({ quizId, attempted, passed })), [
    { quizId: 4, attempted: true, passed: true },
    { quizId: 5, attempted: true, passed: false },
    { quizId: 6, attempted: false, passed: false },
  ]);
  // Only this learner's attempts on this course's lesson quizzes are read.
  assert.ok(db.queries.some((where) => where.userId === 7 && Array.isArray(where.quizId) && where.quizId.join() === '4,5,6'));
});

test('final assessment: passed only by a full submission that passed', async () => {
  db.lessonAttempts = [];
  db.finalAttempts = [
    { answers: { 1: 11, 2: 21 }, completedAt: new Date('2026-12-01T10:00:00Z'), passed: false },
  ];
  let data = await lookup();
  assert.equal(data.courseQuiz.submitted, true);
  assert.equal(data.courseQuiz.passed, false);

  db.finalAttempts.push({ answers: { 1: 12, 2: 22 }, completedAt: new Date('2026-12-02T10:00:00Z'), passed: true });
  data = await lookup();
  assert.equal(data.courseQuiz.passed, true);

  // A passed attempt with an unanswered question does not count.
  db.finalAttempts = [{ answers: { 1: 12 }, completedAt: new Date('2026-12-03T10:00:00Z'), passed: true }];
  data = await lookup();
  assert.equal(data.courseQuiz.passed, false);
});
