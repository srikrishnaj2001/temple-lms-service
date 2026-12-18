'use strict';
// The certificate's award date: GET /v1/courses/:courseId/quiz-content-ids
// reports when the learner first submitted the final assessment in full.
const test = require('node:test');
const assert = require('node:assert/strict');

// Models replaced, so no database is needed.
const db = { attempts: [] };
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
    Quiz: { findAll: async () => [], findOne: async () => final },
    QuizAttempt: { findAll: async () => db.attempts },
    sequelize: { query: async () => [{ id: 1 }] }, // enrolled
  },
};
const authPath = require.resolve('../src/middlewares/authMiddleware');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { checkUserEmail: (req, res, next) => next() } };
const servicePath = require.resolve('../src/services/quizService');
require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true, exports: {} };

const { learnerQuizRouter } = require('../src/routers/quizRoutes');
const route = learnerQuizRouter.stack.find((layer) => layer.route?.path === '/courses/:courseId/quiz-content-ids').route.stack.at(-1).handle;

async function status() {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  await route({ params: { courseId: '3' }, userEmail: 'learner@example.test' }, res);
  assert.equal(res.statusCode, 200);
  return res.data.data.courseQuiz;
}

test('no attempt yet: not submitted, no award date', async () => {
  db.attempts = [];
  const quiz = await status();
  assert.equal(quiz.submitted, false);
  assert.equal(quiz.submittedAt, null);
});

test('the award date is the first full submission; retakes keep it', async () => {
  const first = new Date('2026-12-08T09:30:00Z');
  db.attempts = [
    { answers: { 1: 11 }, completedAt: new Date('2026-12-01T09:00:00Z') }, // an old, partial attempt
    { answers: { 1: 11, 2: 21 }, completedAt: first },
    { answers: { 1: 12, 2: 22 }, completedAt: new Date('2026-12-15T09:00:00Z') }, // a retake
  ];
  const quiz = await status();
  assert.equal(quiz.submitted, true);
  assert.equal(quiz.submittedAt.toISOString(), first.toISOString());
});
