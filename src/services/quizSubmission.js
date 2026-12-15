'use strict';

// A question can have one correct option, or several ("Select all that apply").
// A learner's answer is one option id, or a list of option ids for a
// several-answer question; the old single-id form keeps working for clients
// that don't know about several answers yet.

/** The ids of the question's options that the learner picked, once each, ignoring unknown ids. */
function selectedOptionIds(question, answer) {
  const valid = new Set((question?.options || []).map(option => option.id));
  const raw = Array.isArray(answer) ? answer : [answer];
  return [...new Set(raw.map(Number).filter(id => valid.has(id)))];
}

/** The ids of the question's correct options. */
function correctOptionIds(question) {
  return (question?.options || []).filter(option => option.isCorrect).map(option => option.id);
}

/** True when the question has more than one correct option. */
function hasMultipleAnswers(question) {
  return correctOptionIds(question).length > 1;
}

/** Right only when the learner picked every correct option and nothing else. */
function isAnswerCorrect(question, answer) {
  const picked = selectedOptionIds(question, answer);
  const correct = correctOptionIds(question);
  return correct.length > 0 && picked.length === correct.length && correct.every(id => picked.includes(id));
}

/** Every question has at least one of its own options picked. */
function isCompleteQuizSubmission(questions, answers) {
  return Array.isArray(questions) && questions.length > 0 &&
    answers != null && typeof answers === 'object' && !Array.isArray(answers) &&
    questions.every(q => selectedOptionIds(q, answers[q.id]).length > 0);
}

module.exports = {
  selectedOptionIds,
  correctOptionIds,
  hasMultipleAnswers,
  isAnswerCorrect,
  isCompleteQuizSubmission,
};
