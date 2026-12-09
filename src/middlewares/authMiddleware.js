'use strict';

/**
 * Learner authentication for the /v1 routes, also used to pass a verified
 * identity on to AI Guru under /rag (see ragAuth.js).
 *
 * AUTH_MODE decides how a learner is identified:
 *   header (default) - trust the `user-email` header, exactly as before.
 *                      Nothing is verified.
 *   both             - when a Clerk session token is sent as
 *                      `Authorization: Bearer <token>` and verifies, its email
 *                      is used; otherwise fall back to the `user-email` header.
 *                      Use this while the website and app move to tokens.
 *   token            - a verified Clerk session token is required and the
 *                      `user-email` header is ignored.
 *
 * Admin requests are authenticated earlier by requireAdmin
 * (routers/adminAuth.js), which sets req.admin; they work in every mode.
 *
 * Verifying tokens needs CLERK_SECRET_KEY, or CLERK_JWT_KEY (the PEM public
 * key) to verify without calling Clerk. The learner's email comes from an
 * `email` claim when Clerk's session token is customised to include one;
 * otherwise it is looked up from Clerk with CLERK_SECRET_KEY and cached.
 */

const MODES = ['header', 'both', 'token'];
const EMAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const EMAIL_CACHE_MAX = 5000;

// Token errors that mean Clerk could not be reached or is misconfigured,
// rather than that the learner's token is bad.
const OUTAGE_REASONS = new Set([
  'secret-key-invalid',
  'jwk-local-missing',
  'jwk-remote-failed-to-load',
  'jwk-failed-to-resolve',
]);

const MISSING_EMAIL = 'Authentication failed. User email is required in headers.';
const MISSING_TOKEN = 'Authentication failed. Please sign in.';
const BAD_TOKEN = 'Your session has expired. Please sign in again.';
const CHECK_UNAVAILABLE = 'Sign-in could not be checked right now. Please try again.';

class AuthUnavailableError extends Error {}

let warnedAboutMode = false;

function authMode() {
  const raw = (process.env.AUTH_MODE || 'header').trim().toLowerCase();
  if (MODES.includes(raw)) return raw;
  if (!warnedAboutMode) {
    warnedAboutMode = true;
    console.error(`AUTH_MODE "${process.env.AUTH_MODE}" is not one of ${MODES.join(', ')}; using "header".`);
  }
  return 'header';
}

function bearerToken(req) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  return match ? match[1] : null;
}

function authorizedParties() {
  const parties = (process.env.CLERK_AUTHORIZED_PARTIES || '')
    .split(',')
    .map((party) => party.trim())
    .filter(Boolean);
  return parties.length ? parties : undefined;
}

function primaryEmail(user) {
  const addresses = user?.emailAddresses || [];
  return (
    user?.primaryEmailAddress?.emailAddress ||
    addresses.find((address) => address.id === user?.primaryEmailAddressId)?.emailAddress ||
    addresses[0]?.emailAddress ||
    null
  );
}

const emailCache = new Map();
let clerkClient;

async function lookupEmail(userId) {
  const cached = emailCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.email;

  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) {
    throw new AuthUnavailableError('Add an email claim to the Clerk session token or set CLERK_SECRET_KEY');
  }
  if (!clerkClient) {
    const { createClerkClient } = require('@clerk/backend');
    clerkClient = createClerkClient({ secretKey });
  }

  let user;
  try {
    user = await clerkClient.users.getUser(userId);
  } catch (error) {
    if (error?.status === 404) return null;
    throw new AuthUnavailableError(`Clerk user lookup failed: ${error.message}`);
  }

  const email = primaryEmail(user);
  if (email) {
    if (emailCache.size >= EMAIL_CACHE_MAX) emailCache.delete(emailCache.keys().next().value);
    emailCache.set(userId, { email, expiresAt: Date.now() + EMAIL_CACHE_TTL_MS });
  }
  return email;
}

/**
 * Verifies a Clerk session token. Returns the learner's email, or null when
 * the token is not valid. Throws AuthUnavailableError when Clerk is not
 * configured or cannot be reached.
 */
async function verifyClerkToken(token) {
  const session = await verifyClerkSession(token);
  return session ? session.email : null;
}

/**
 * Like verifyClerkToken, but also returns the Clerk user id, for actions that
 * act on the Clerk account itself (account deletion). Returns
 * { userId, email } or null; the email can be null if Clerk has none.
 */
async function verifyClerkSession(token) {
  const secretKey = process.env.CLERK_SECRET_KEY;
  const jwtKey = process.env.CLERK_JWT_KEY;
  if (!secretKey && !jwtKey) {
    throw new AuthUnavailableError('Set CLERK_SECRET_KEY or CLERK_JWT_KEY to verify sign-in tokens');
  }

  const { verifyToken } = require('@clerk/backend');
  let payload;
  try {
    // Returns the token's claims, or throws a TokenVerificationError.
    payload = await verifyToken(token, { secretKey, jwtKey, authorizedParties: authorizedParties() });
  } catch (error) {
    if (OUTAGE_REASONS.has(error?.reason)) throw new AuthUnavailableError(error.message);
    return null;
  }

  if (!payload?.sub) return null;
  const email =
    typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : await lookupEmail(payload.sub);
  return { userId: payload.sub, email };
}

/** Drops a Clerk user's cached email, e.g. after their account is deleted. */
function forgetClerkUser(userId) {
  emailCache.delete(userId);
}

/**
 * Works out who is calling. Returns { email, via } for a known learner,
 * { status, message } when the request must be refused, or null when no
 * learner identity was supplied.
 */
async function identifyLearner(req, { mode = authMode(), verify = verifyClerkToken } = {}) {
  if (req.admin?.email) return { email: req.admin.email, via: 'admin' };

  const headerEmail = req.headers['user-email'];
  if (mode === 'header') return headerEmail ? { email: headerEmail, via: 'header' } : null;

  const token = bearerToken(req);
  if (token) {
    try {
      const email = await verify(token);
      if (email) return { email, via: 'token' };
      if (mode === 'token') return { status: 401, message: BAD_TOKEN };
    } catch (error) {
      console.error('Learner sign-in check failed:', error.message);
      if (mode === 'token') return { status: 503, message: CHECK_UNAVAILABLE };
    }
  }

  if (mode === 'both' && headerEmail) return { email: headerEmail, via: 'header' };
  return null;
}

function createCheckUserEmail({ mode = authMode, verify = verifyClerkToken } = {}) {
  return async function checkUserEmail(req, res, next) {
    const currentMode = mode();
    const result = await identifyLearner(req, { mode: currentMode, verify });

    if (!result?.email) {
      return res.status(result?.status || 401).json({
        success: false,
        message: result?.message || (currentMode === 'token' ? MISSING_TOKEN : MISSING_EMAIL),
      });
    }

    // Attach the email for the routes and services that follow.
    req.userEmail = result.email;
    req.authVia = result.via;
    next();
  };
}

const checkUserEmail = createCheckUserEmail();

module.exports = {
  checkUserEmail,
  createCheckUserEmail,
  identifyLearner,
  verifyClerkToken,
  verifyClerkSession,
  forgetClerkUser,
  AuthUnavailableError,
  authMode,
  bearerToken,
};
