'use strict';
// Lesson quizzes: the AI drafts 2, 3, 4, 5 or 10 questions, and a lesson quiz
// is saved only with at least 2 questions (AI or "Create Manually").
const test = require('node:test');
const assert = require('node:assert/strict');

// Load the router with the models and the AI service replaced, so no database
// or API key is needed.
const saved = { quizzes: [], questions: [], options: [], drafts: [] };
const modelsPath = require.resolve('../models');
require.cache[modelsPath] = {
  id: modelsPath, filename: modelsPath, loaded: true,
  exports: {
    User: {},
    QuizAttempt: {},
    Quiz: {
      destroy: async () => 0,
      create: async (values) => {
        const row = { id: saved.quizzes.length + 1, ...values };
        saved.quizzes.push(row);
        return row;
      },
      findByPk: async (id) => saved.quizzes.find((quiz) => quiz.id === id) || null,
    },
    QuizQuestion: {
      create: async (values) => {
        const row = { id: saved.questions.length + 1, ...values };
        saved.questions.push(row);
        return row;
      },
    },
    QuizOption: { create: async (values) => saved.options.push(values) },
    sequelize: { transaction: async () => ({ commit: async () => {}, rollback: async () => {} }) },
  },
};
const servicePath = require.resolve('../src/services/quizService');
require.cache[servicePath] = {
  id: servicePath, filename: servicePath, loaded: true,
  exports: {
    generateDraft: async ({ questionCount }) => {
      saved.drafts.push(questionCount);
      return { questionCount, questions: [] };
    },
  },
};
const authPath = require.resolve('../src/middlewares/authMiddleware');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { checkUserEmail: (req, res, next) => next() } };

const { adminQuizRouter, LESSON_QUIZ_QUESTION_COUNTS } = require('../src/routers/quizRoutes');

function handler(router, method, routePath) {
  return router.stack.find((layer) => layer.route?.path === routePath && layer.route.methods[method]).route.stack.at(-1).handle;
}

async function call(fn, req) {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.data = data; return this; },
  };
  await fn({ query: {}, params: {}, body: {}, ...req }, res);
  return res;
}

const question = (n) => ({
  prompt: `Question ${n}?`,
  options: [{ text: 'Yes', isCorrect: true }, { text: 'No', isCorrect: false }],
});

test('the AI drafts a lesson quiz of 2, 3, 4, 5 or 10 questions, and nothing else', async () => {
  const generate = handler(adminQuizRouter, 'post', '/content/:contentId/quiz/generate');
  assert.deepEqual(LESSON_QUIZ_QUESTION_COUNTS, [2, 3, 4, 5, 10]);

  for (const questionCount of [2, 3, 4, 5, 10]) {
    const res = await call(generate, { params: { contentId: '9' }, body: { questionCount } });
    assert.equal(res.statusCode, 200, `count ${questionCount}`);
  }
  assert.deepEqual(saved.drafts, [2, 3, 4, 5, 10]);

  for (const questionCount of [1, 6, 15, 20, '5']) {
    const res = await call(generate, { params: { contentId: '9' }, body: { questionCount } });
    assert.equal(res.statusCode, 400, `count ${questionCount}`);
    assert.match(res.data.error, /2, 3, 4, 5, 10/);
  }
  assert.equal(saved.drafts.length, 5);
});

test('a lesson quiz needs at least 2 questions to be saved', async () => {
  const save = handler(adminQuizRouter, 'post', '/content/:contentId/quiz');

  const one = await call(save, { params: { contentId: '9' }, body: { questions: [question(1)] } });
  assert.equal(one.statusCode, 400);
  assert.match(one.data.error, /at least 2 questions/);
  assert.equal(saved.quizzes.length, 0);

  assert.equal((await call(save, { params: { contentId: '9' }, body: { questions: [] } })).statusCode, 400);

  const two = await call(save, { params: { contentId: '9' }, body: { questions: [question(1), question(2)] } });
  assert.equal(two.statusCode, 201);
  assert.equal(saved.quizzes[0].questionCount, 2);
  assert.equal(saved.questions.length, 2);
});
