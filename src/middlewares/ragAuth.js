'use strict';

const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const { identifyLearner, authMode, verifyClerkToken } = require('./authMiddleware');

const digest = (value) => crypto.createHash('sha256').update(String(value || '')).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

/**
 * Runs in front of the /rag proxy to AI Guru (lms-rag), which uses the
 * `user-email` header to save and list a learner's chat history.
 *
 * - /health and /admin/* pass straight through; lms-rag checks its own
 *   ADMIN_TOKEN for admin routes.
 * - POST /ask/sync is the ElevenLabs voice tool, called from ElevenLabs'
 *   servers. When VOICE_TOOL_SECRET is set, the call must carry the same
 *   value in an `x-voice-tool-secret` header.
 * - Everything else follows AUTH_MODE (see authMiddleware.js):
 *     header - nothing changes.
 *     both   - a verified Clerk token sets `user-email`; without one, the
 *              header is passed on as before.
 *     token  - a verified Clerk token sets `user-email`; an unverified
 *              header is removed, so only the owner can read a chat
 *              history. Asking without saved history still works.
 */
function createRagGuard({ mode = authMode, verify = verifyClerkToken, voiceSecret = () => process.env.VOICE_TOOL_SECRET } = {}) {
  return async function ragGuard(req, res, next) {
    const path = req.path;
    if (path === '/health' || path.startsWith('/admin')) return next();

    if (req.method === 'POST' && path === '/ask/sync') {
      const secret = voiceSecret();
      if (secret) {
        if (!sameSecret(req.headers['x-voice-tool-secret'], secret)) {
          return res.status(401).json({ error: 'Voice tool secret is missing or wrong.' });
        }
        req.voiceTool = true;
        return next();
      }
    }

    const currentMode = mode();
    if (currentMode === 'header') return next();

    const result = await identifyLearner(req, { mode: currentMode, verify });
    if (result?.email) {
      req.headers['user-email'] = result.email;
      return next();
    }
    if (result?.status) return res.status(result.status).json({ error: result.message });

    if (currentMode === 'token') delete req.headers['user-email'];
    next();
  };
}

/**
 * Optional per-learner limit on AI Guru questions and searches (POST
 * requests). Off unless RAG_RATE_LIMIT_PER_MIN is a positive number.
 * Verified voice-tool calls are not counted.
 */
function createRagLimiter(perMinute = Number(process.env.RAG_RATE_LIMIT_PER_MIN)) {
  if (!Number.isFinite(perMinute) || perMinute <= 0) return null;
  return rateLimit({
    windowMs: 60 * 1000,
    limit: perMinute,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => req.method !== 'POST' || req.path.startsWith('/admin') || req.voiceTool === true,
    keyGenerator: (req) => req.headers['user-email'] || ipKeyGenerator(req.ip),
    message: { error: 'Too many AI Guru requests. Please wait a minute and try again.' },
  });
}

module.exports = { createRagGuard, createRagLimiter };
