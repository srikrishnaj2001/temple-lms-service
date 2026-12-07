'use strict';

/**
 * Learner account deletion (Google Play and App Store require it in the app,
 * and Play also needs a web route: the website's profile page uses this too).
 *
 * What happens, in one database transaction:
 *   - removed: the learner's name, email, phone, certificate name and photo;
 *     their AI Guru conversations and messages; the question and note they
 *     typed in any "Report answer"; their seva roles and announcement reads.
 *   - kept, anonymously: course enrollments, lesson progress and quiz
 *     attempts, attached to a user row that no longer identifies anyone
 *     ("Deleted learner", an address at the reserved .invalid domain). This
 *     keeps course statistics accurate without identifying the person.
 * Then their Clerk account is deleted, so the same sign-in no longer works on
 * the website or the app. Signing up again later starts a new, empty account.
 *
 * Safe to retry: if the Clerk step fails after the data is gone, calling
 * again finds no learner row and only retries the Clerk deletion.
 */

const crypto = require('node:crypto');
const { QueryTypes } = require('sequelize');

const DELETED_NAME = 'Deleted learner';
const REMOVED_TEXT = '[removed: account deleted]';

class ClerkDeletionError extends Error {}
/** Deletion can't run at all (e.g. no CLERK_SECRET_KEY); nothing was changed. */
class DeletionUnavailableError extends Error {}

/** True when a table exists (optional features add some of them). */
async function tableExists(sequelize, table, transaction) {
  const [row] = await sequelize.query('SELECT to_regclass(:name) AS oid', {
    replacements: { name: `public.${table}` },
    type: QueryTypes.SELECT,
    transaction,
  });
  return !!row?.oid;
}

/**
 * Removes or anonymises everything that identifies the learner with this
 * email. Returns the anonymised user's id, or null when there was no learner.
 */
async function eraseLearnerData({ sequelize, User }, email) {
  return sequelize.transaction(async (transaction) => {
    const user = await User.findOne({ where: { email: User.normalizeEmail(email) }, transaction });
    if (!user) return null;
    const userId = user.id;
    const run = (sql) => sequelize.query(sql, { replacements: { userId, removed: REMOVED_TEXT }, transaction });

    if (await tableExists(sequelize, 'rag_conversations', transaction)) {
      // rag_messages go with their conversation (ON DELETE CASCADE).
      await run('DELETE FROM rag_conversations WHERE "userId" = :userId');
    }
    if (await tableExists(sequelize, 'ai_answer_reports', transaction)) {
      // Moderators keep the reported answer and reason; the learner's own words go.
      await run('UPDATE ai_answer_reports SET question = :removed, note = NULL WHERE user_id = :userId');
    }
    await run('DELETE FROM "announcementReads" WHERE "userId" = :userId');
    await run('DELETE FROM "userRoles" WHERE "userId" = :userId');

    // A random part keeps the reserved address unguessable and unique.
    const suffix = crypto.randomBytes(6).toString('hex');
    await user.update(
      {
        name: DELETED_NAME,
        email: `deleted-${userId}-${suffix}@deleted.invalid`,
        phone: null,
        displayName: null,
        imageUrl: null,
      },
      { transaction },
    );
    return userId;
  });
}

let clerk;
function defaultClerkClient() {
  if (!clerk) {
    const secretKey = process.env.CLERK_SECRET_KEY;
    if (!secretKey) throw new ClerkDeletionError('CLERK_SECRET_KEY is not set, so the sign-in cannot be deleted.');
    const { createClerkClient } = require('@clerk/backend');
    clerk = createClerkClient({ secretKey });
  }
  return clerk;
}

/** Deletes the Clerk user. An already-deleted user counts as done. */
async function deleteClerkUser(clerkUserId, client = defaultClerkClient()) {
  try {
    await client.users.deleteUser(clerkUserId);
  } catch (error) {
    if (error?.status === 404) return;
    throw new ClerkDeletionError(error?.message || 'Clerk did not delete the user.');
  }
}

/**
 * Deletes a learner's account: their data first, then their Clerk sign-in.
 * @param {{ email: string|null, clerkUserId: string }} who - from a verified Clerk session
 * @param {{ sequelize, User, clerkClient? }} deps
 * @returns {Promise<{ anonymisedUserId: number|null }>}
 */
async function deleteLearnerAccount({ email, clerkUserId }, deps) {
  // Make sure the Clerk step can run before touching any data.
  let client;
  try {
    client = deps.clerkClient ?? defaultClerkClient();
  } catch (error) {
    throw new DeletionUnavailableError(error.message);
  }
  const anonymisedUserId = email ? await eraseLearnerData(deps, email) : null;
  await deleteClerkUser(clerkUserId, client);
  return { anonymisedUserId };
}

module.exports = {
  deleteLearnerAccount,
  eraseLearnerData,
  deleteClerkUser,
  ClerkDeletionError,
  DeletionUnavailableError,
  DELETED_NAME,
  REMOVED_TEXT,
};
