'use strict';
// "Select all that apply": a question can have several correct options, made
// by the AI or with "Create Manually". It counts as right only when the
// learner picks every correct option and no wrong one.
const test = require('node:test');
const assert = require('node:assert/strict');

// Models replaced, so no database is needed.
const db = { quiz: null, attempts: [], savedQuizzes: [] };
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = {
  id: modelsPath, filename: modelsPath, loaded: true,
  exports: {
    Content: {}, Course: {}, Module: {},
    User: { normalizeEmail: (email) => email.toLowerCase(), findOne: async () => ({ id: 7 }) },
    Quiz: {
      findOne: async () => db.quiz && { ...db.quiz, toJSON: () => JSON.parse(JSON.stringify(db.quiz)) },
      destroy: async () => 0,
      create: async (values) => { db.savedQuizzes.push(values); return { id: 1, ...values }; },
      findByPk: async () => ({}),
    },
    QuizQuestion: { create: async (values) => ({ id: 1, ...values }) },
    QuizOption: { create: async () => ({}) },
    QuizAttempt: { create: async (values) => { db.attempts.push(values); return { id: db.attempts.length }; } },
    sequelize: {
      transaction: async () => ({ commit: async () => {}, rollback: async () => {} }),
      query: async () => [{ id: 1 }], // enrolled
    },
  },
};
const authPath = require.resolve('../src/middlewares/authMiddleware');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { checkUserEmail: (req, res, next) => next() } };

const { isAnswerCorrect, isCompleteQuizSubmission, hasMultipleAnswers } = require('../src/services/quizSubmission');
const quizService = require('../src/services/quizService');
const { adminQuizRouter, learnerQuizRouter } = require('../src/routers/quizRoutes');

function handler(router, method, routePath) {
  return router.stack.find((layer) => layer.route?.path === routePath && layer.route.methods[method]).route.stack.at(-1).handle;
}

async function call(fn, req) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.data = data; return this; },
  };
  await fn({ query: {}, params: {}, body: {}, userEmail: 'learner@example.test', ...req }, res);
  return res;
}

// Q1: one answer (option 12). Q2: two answers (options 21 and 23).
const single = { id: 1, prompt: 'Which comes first?', explanation: 'x', options: [
  { id: 11, text: 'A', isCorrect: false }, { id: 12, text: 'B', isCorrect: true },
  { id: 13, text: 'C', isCorrect: false }, { id: 14, text: 'D', isCorrect: false }] };
const several = { id: 2, prompt: 'Which are offered?', explanation: 'y', options: [
  { id: 21, text: 'A', isCorrect: true }, { id: 22, text: 'B', isCorrect: false },
  { id: 23, text: 'C', isCorrect: true }, { id: 24, text: 'D', isCorrect: false }] };

test('a several-answer question is right only with every correct option and no wrong one', () => {
  assert.equal(hasMultipleAnswers(single), false);
  assert.equal(hasMultipleAnswers(several), true);

  assert.equal(isAnswerCorrect(several, [21, 23]), true);
  assert.equal(isAnswerCorrect(several, [23, 21, 21]), true, 'order and repeats do not matter');
  assert.equal(isAnswerCorrect(several, ['21', '23']), true, 'ids as text');
  assert.equal(isAnswerCorrect(several, [21]), false, 'only one of two');
  assert.equal(isAnswerCorrect(several, [21, 23, 22]), false, 'an extra wrong option');
  assert.equal(isAnswerCorrect(several, 21), false);
  assert.equal(isAnswerCorrect(several, []), false);

  assert.equal(isAnswerCorrect(single, 12), true, 'the old single-id answer still works');
  assert.equal(isAnswerCorrect(single, [12]), true);
  assert.equal(isAnswerCorrect(single, [12, 13]), false);
  assert.equal(isAnswerCorrect(single, 99), false, 'an option from elsewhere');
});

test('a final assessment counts as answered when every question has a pick', () => {
  assert.equal(isCompleteQuizSubmission([single, several], { 1: 12, 2: [21] }), true);
  assert.equal(isCompleteQuizSubmission([single, several], { 1: 12, 2: [] }), false);
  assert.equal(isCompleteQuizSubmission([single, several], { 1: 12 }), false);
  assert.equal(isCompleteQuizSubmission([single, several], { 1: 12, 2: [99] }), false);
});

test('learners see "Select all that apply" questions, never which options are right', async () => {
  db.quiz = { id: 5, contentId: 9, courseId: null, passingScore: 70, showExplanations: true, questions: [single, several] };
  const get = handler(learnerQuizRouter, 'get', '/content/:contentId/quiz');
  const res = await call(get, { params: { contentId: '9' } });
  assert.equal(res.statusCode, 200);
  const [q1, q2] = res.data.data.questions;
  assert.equal(q1.multipleAnswers, false);
  assert.equal(q2.multipleAnswers, true);
  assert.ok(!JSON.stringify(res.data.data.questions).includes('isCorrect'));
});

test('an attempt scores several-answer questions, and old single-id answers still work', async () => {
  db.quiz = { id: 5, contentId: 9, courseId: null, passingScore: 70, showExplanations: true, questions: [single, several] };
  const submit = handler(learnerQuizRouter, 'post', '/quizzes/:quizId/attempts');

  const right = await call(submit, { params: { quizId: '5' }, body: { answers: { 1: 12, 2: [23, 21] } } });
  assert.equal(right.statusCode, 201);
  assert.equal(right.data.data.correctCount, 2);
  assert.equal(right.data.data.scorePercent, 100);
  const q2 = right.data.data.perQuestion[1];
  assert.equal(q2.multipleAnswers, true);
  assert.deepEqual(q2.selectedOptionIds, [23, 21]);
  assert.deepEqual(q2.correctOptionIds, [21, 23]);
  assert.equal(q2.correctOptionId, 21, 'single id kept for older apps');

  const half = await call(submit, { params: { quizId: '5' }, body: { answers: { 1: 12, 2: [21] } } });
  assert.equal(half.data.data.correctCount, 1);
  assert.equal(half.data.data.scorePercent, 50);
  assert.equal(half.data.data.passed, false);
});

test('a saved question needs at least one correct option, and may have several', async () => {
  const save = handler(adminQuizRouter, 'post', '/content/:contentId/quiz');
  const options = (correct) => ['A', 'B', 'C', 'D'].map((text, i) => ({ text, isCorrect: correct.includes(i) }));

  const none = await call(save, { params: { contentId: '9' }, body: { questions: [{ prompt: 'Q?', options: options([]) }] } });
  assert.equal(none.statusCode, 400);
  assert.match(none.data.error, /at least one correct option/);

  const two = await call(save, { params: { contentId: '9' }, body: { questions: [{ prompt: 'Q?', options: options([0, 2]) }] } });
  assert.equal(two.statusCode, 201);
});

test('the AI may write questions with 1 or 2 correct options, nothing else', () => {
  const q = (correct) => ({ prompt: 'Q?', options: ['A', 'B', 'C', 'D'].map((text, i) => ({ text, isCorrect: correct.includes(i) })) });
  const parsed = quizService.parseResponse(JSON.stringify([q([1]), q([0, 3]), q([]), q([0, 1, 2]), q([0, 1, 2, 3])]), 10);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].options.filter((o) => o.isCorrect).length, 2);
  assert.match(quizService.buildPrompt('lesson text', 5, 'MIXED'), /Select all that apply/);
});

test('final assessments work the same: flagged questions, list answers, every question answered', async () => {
  db.quiz = { id: 6, contentId: null, courseId: 3, passingScore: 70, showExplanations: false, questions: [single, several] };

  const get = handler(learnerQuizRouter, 'get', '/quizzes/:quizId');
  const shown = await call(get, { params: { quizId: '6' } });
  assert.deepEqual(shown.data.data.questions.map((q) => q.multipleAnswers), [false, true]);
  assert.ok(!JSON.stringify(shown.data.data.questions).includes('isCorrect'));

  const submit = handler(learnerQuizRouter, 'post', '/quizzes/:quizId/attempts');
  const unanswered = await call(submit, { params: { quizId: '6' }, body: { answers: { 1: 12, 2: [] } } });
  assert.equal(unanswered.statusCode, 400, 'a final needs every question answered');

  const right = await call(submit, { params: { quizId: '6' }, body: { answers: { 1: 12, 2: [21, 23] } } });
  assert.equal(right.statusCode, 201);
  assert.equal(right.data.data.scorePercent, 100);

  const save = handler(adminQuizRouter, 'post', '/courses/:courseId/quiz');
  const options = (correct) => ['A', 'B', 'C', 'D'].map((text, i) => ({ text, isCorrect: correct.includes(i) }));
  assert.equal((await call(save, { params: { courseId: '3' }, body: { questions: [{ prompt: 'Q?', options: options([]) }] } })).statusCode, 400);
  assert.equal((await call(save, { params: { courseId: '3' }, body: { questions: [{ prompt: 'Q?', options: options([1, 2]) }] } })).statusCode, 201);
  assert.match(quizService.buildCoursePrompt('course text', 'Course', 10, 'MIXED'), /Select all that apply/);
});
