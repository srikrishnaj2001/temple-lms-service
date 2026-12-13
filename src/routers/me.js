const express = require('express');
const { User, sequelize } = require('../../models');
const {
  checkUserEmail,
  bearerToken,
  verifyClerkSession,
  forgetClerkUser,
  AuthUnavailableError,
} = require('../middlewares/authMiddleware');
const { deleteLearnerAccount, ClerkDeletionError, DeletionUnavailableError } = require('../services/accountDeletion');

const meRouter = express.Router();

function serializeUser(user) {
  return {
    id: user.id,
    name: user.name,
    displayName: user.displayName || user.name,
    email: user.email,
    phone: user.phone,
    imageUrl: user.imageUrl,
  };
}

meRouter.get('/', checkUserEmail, async (req, res) => {
  try {
    const user = await User.findOne({ where: { email: User.normalizeEmail(req.userEmail) } });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.status(200).json(serializeUser(user));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

meRouter.patch('/', checkUserEmail, async (req, res) => {
  try {
    const user = await User.findOne({ where: { email: User.normalizeEmail(req.userEmail) } });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const { displayName } = req.body || {};
    if (typeof displayName !== 'string') {
      return res.status(400).json({ error: 'displayName must be a string' });
    }
    const trimmed = displayName.trim();
    if (!trimmed) {
      return res.status(400).json({ error: 'displayName cannot be empty' });
    }
    if (trimmed.length > 255 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
      return res.status(400).json({ error: 'Use a name of up to 255 characters without line breaks or control characters.' });
    }
    user.displayName = trimmed;
    await user.save();

    res.status(200).json(serializeUser(user));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * DELETE /v1/me — the learner deletes their own account (see
 * services/accountDeletion.js for what is removed and what is kept).
 *
 * Whatever AUTH_MODE says, this needs a verified Clerk session token: the
 * `user-email` header alone could otherwise delete anyone's account. The body
 * must be { "confirm": "DELETE" }, which the website and app ask the learner
 * to type.
 */
meRouter.delete('/', async (req, res) => {
  if (req.body?.confirm !== 'DELETE') {
    return res.status(400).json({ error: 'Type DELETE to confirm that you want to delete your account.' });
  }
  const token = bearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Please sign in again to delete your account.' });
  }

  let session;
  try {
    session = await verifyClerkSession(token);
  } catch (error) {
    const status = error instanceof AuthUnavailableError ? 503 : 500;
    console.error('Account deletion: sign-in check failed:', error.message);
    return res.status(status).json({ error: 'Your sign-in could not be checked right now. Please try again.' });
  }
  if (!session) {
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }

  try {
    const { anonymisedUserId } = await deleteLearnerAccount(
      { email: session.email, clerkUserId: session.userId },
      { sequelize, User },
    );
    forgetClerkUser(session.userId);
    console.log(`Account deleted: Clerk user ${session.userId}, learner ${anonymisedUserId ?? 'none'} anonymised`);
    res.status(200).json({ deleted: true });
  } catch (error) {
    if (error instanceof DeletionUnavailableError) {
      console.error('Account deletion is not configured:', error.message);
      return res.status(503).json({ error: 'Account deletion is not available right now. Nothing was changed. Please try again later.' });
    }
    if (error instanceof ClerkDeletionError) {
      // The data is already gone; trying again only retries the sign-in deletion.
      console.error('Account deletion: Clerk step failed:', error.message);
      return res.status(502).json({
        error: 'Your data was removed, but your sign-in could not be deleted yet. Please try again in a moment.',
      });
    }
    console.error('Account deletion failed:', error.message);
    res.status(500).json({ error: 'Your account could not be deleted. Nothing was changed. Please try again.' });
  }
});

module.exports = meRouter;
