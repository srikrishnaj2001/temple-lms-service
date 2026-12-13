'use strict';

/**
 * Reports on AI Guru answers.
 *
 *   POST  /v1/ai-reports          learner flags an answer (mobile app; Google
 *                                 Play's AI-generated content policy)
 *   GET   /api/ai-reports         admins list reports (newest first)
 *   PATCH /api/ai-reports/:id     admins mark a report reviewed / open
 *
 * The admin routes are mounted behind adminAuth.requireAdmin in app.js.
 */

const express = require('express');
const { Op } = require('sequelize');
const { AiAnswerReport, User } = require('../../models');
const { checkUserEmail } = require('../middlewares/authMiddleware');

const REASONS = ['offensive', 'incorrect', 'unsafe', 'other'];
const SOURCES = ['chat', 'voice', 'search'];
const STATUSES = ['open', 'reviewed'];
const LIMITS = { question: 4000, answer: 20000, note: 1000 };
const MAX_REPORTS_PER_HOUR = 20;

function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\u0000/g, '').trim();
  if (!text || text.length > max) return null;
  return text;
}

/** Returns { value } or { error } for a learner's report body. */
function validateReport(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (!REASONS.includes(input.reason)) {
    return { error: `reason must be one of: ${REASONS.join(', ')}` };
  }
  const source = input.source === undefined ? 'chat' : input.source;
  if (!SOURCES.includes(source)) {
    return { error: `source must be one of: ${SOURCES.join(', ')}` };
  }
  const question = cleanText(input.question, LIMITS.question);
  if (!question) return { error: `question is required (up to ${LIMITS.question} characters)` };
  const answer = cleanText(input.answer, LIMITS.answer);
  if (!answer) return { error: `answer is required (up to ${LIMITS.answer} characters)` };

  let note = null;
  if (input.note !== undefined && input.note !== null && input.note !== '') {
    note = cleanText(input.note, LIMITS.note);
    if (!note) return { error: `note must be text of up to ${LIMITS.note} characters` };
  }

  let conversationId = null;
  if (input.conversationId !== undefined && input.conversationId !== null && input.conversationId !== '') {
    if (typeof input.conversationId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(input.conversationId)) {
      return { error: 'conversationId is not valid' };
    }
    conversationId = input.conversationId;
  }

  return { value: { reason: input.reason, source, question, answer, note, conversationId } };
}

const learnerAiReportsRouter = express.Router();

learnerAiReportsRouter.post('/ai-reports', checkUserEmail, async (req, res) => {
  const { value, error } = validateReport(req.body);
  if (error) return res.status(400).json({ success: false, error });

  try {
    const user = await User.findOne({ where: { email: User.normalizeEmail(req.userEmail) } });
    if (!user) return res.status(404).json({ success: false, error: 'Learner account not found' });

    const recent = await AiAnswerReport.count({
      where: { userId: user.id, createdAt: { [Op.gte]: new Date(Date.now() - 60 * 60 * 1000) } },
    });
    if (recent >= MAX_REPORTS_PER_HOUR) {
      return res.status(429).json({ success: false, error: 'Too many reports. Please try again later.' });
    }

    const report = await AiAnswerReport.create({ ...value, userId: user.id });
    return res.status(201).json({ success: true, data: { id: report.id } });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Unable to save your report. Please try again.' });
  }
});

const adminAiReportsRouter = express.Router();

adminAiReportsRouter.get('/ai-reports', async (req, res) => {
  const status = req.query.status;
  if (status !== undefined && !STATUSES.includes(status)) {
    return res.status(400).json({ success: false, error: `status must be one of: ${STATUSES.join(', ')}` });
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  try {
    const reports = await AiAnswerReport.findAll({
      where: status ? { status } : {},
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit,
    });
    const userIds = [...new Set(reports.map((r) => r.userId))];
    const users = userIds.length
      ? await User.findAll({ where: { id: userIds }, attributes: ['id', 'email', 'name'] })
      : [];
    const byId = new Map(users.map((u) => [u.id, { id: u.id, email: u.email, name: u.name }]));
    return res.json({
      success: true,
      data: reports.map((r) => ({ ...r.toJSON(), user: byId.get(r.userId) || null })),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

adminAiReportsRouter.patch('/ai-reports/:id', async (req, res) => {
  const id = Number(req.params.id);
  const status = req.body && req.body.status;
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, error: 'Invalid report id' });
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ success: false, error: `status must be one of: ${STATUSES.join(', ')}` });
  }
  try {
    const report = await AiAnswerReport.findByPk(id);
    if (!report) return res.status(404).json({ success: false, error: 'Report not found' });
    report.status = status;
    await report.save();
    return res.json({ success: true, data: report.toJSON() });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = { learnerAiReportsRouter, adminAiReportsRouter, validateReport };
