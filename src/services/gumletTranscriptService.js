'use strict';

const { Video, Audio } = require('../../models');
const { getGumletAsset } = require('../utils/gumlet-assets');
const summaryService = require('./summaryService');

/**
 * Gumlet transcript persistence service.
 *
 * Mirrors pdfExtractService.js — fetches a transcript from Gumlet's
 * `transcription_word_level_timestamps` output and saves the plain-text
 * form to `videos.transcript` so the RAG ingest cron can chunk + embed it.
 *
 * Why this exists: Gumlet owns the subtitle generation, but without the
 * transcript column in our own DB, the lms-rag LMS-content cron ingests
 * only `title + description` for every video — 180-char chunks with no
 * usable retrieval signal. Writing the transcript locally lets the cron
 * see real content and produce real chunks (~425 tokens each).
 *
 * Design notes:
 *   - Called in the background (setImmediate) from the video create/update
 *     routes — admin doesn't wait for Gumlet.
 *   - Idempotent — skips if transcript is already populated AND
 *     options.force is false (admin re-upload or re-save shouldn't
 *     re-fetch unnecessarily).
 *   - Fail-silent — a failed fetch leaves the column null; the scheduled
 *     content-text sweep (contentTextSweep.js) retries with backoff.
 *   - Covers audio lessons too (`audios.transcript`), same Gumlet asset API.
 *   - Reads from Gumlet directly each call rather than relying on an
 *     in-memory cache — the API is cheap and we don't want stale fetches.
 */

const MIN_USEFUL_CHARS = 100;

/**
 * Fetch a Gumlet transcription as plain text. Returns null when the asset
 * has no transcription yet (Gumlet is still processing), or the result is
 * too short to be useful. Does not throw.
 *
 * @param {string} externalAssetId - Gumlet asset id (what's stored in
 *   Video.externalVideoId / Audio.externalAudioId).
 * @returns {Promise<string|null>}
 */
async function fetchTranscriptText(externalAssetId) {
  if (!externalAssetId) return null;
  try {
    const asset = await getGumletAsset(externalAssetId);
    const url = asset?.output?.transcription_word_level_timestamps;
    if (!url) return null;
    const data = await summaryService.fetchTranscription(url);
    const text = summaryService.convertTranscriptionToText(data);
    return text && text.length >= MIN_USEFUL_CHARS ? text : null;
  } catch (err) {
    console.warn(`[GumletTranscript] fetch failed for asset ${externalAssetId}: ${err.message}`);
    return null;
  }
}

const MODELS = {
  video: { model: () => Video, assetField: 'externalVideoId' },
  audio: { model: () => Audio, assetField: 'externalAudioId' },
};

/**
 * Pull the Gumlet transcript for one video or audio lesson and save it to
 * its `transcript` column, where the AI Guru ingest picks it up.
 *
 * Returns what happened, so the background sweep can back off:
 *   'saved'       — transcript written
 *   'unavailable' — Gumlet has no transcript yet (still processing, or the
 *                   media has no speech); worth retrying later
 *   'skipped'     — nothing to do (row gone, no asset id, already has one)
 *
 * @param {'video'|'audio'} kind
 * @param {number} id - videos.id / audios.id
 * @param {object} [options]
 * @param {boolean} [options.force] - Re-fetch even if a transcript is set.
 */
async function fetchAndSave(kind, id, options = {}) {
  const { model, assetField } = MODELS[kind];
  const Model = model();
  const existing = await Model.findByPk(id, { attributes: ['id', assetField, 'transcript'] });
  if (!existing || !existing[assetField]) return 'skipped';
  if (!options.force && existing.transcript && existing.transcript.length >= MIN_USEFUL_CHARS) return 'skipped';

  const started = Date.now();
  const assetId = existing[assetField];
  const text = await fetchTranscriptText(assetId);
  if (!text) return 'unavailable';
  // Only write if the asset wasn't swapped while Gumlet was answering.
  const [updated] = await Model.update({ transcript: text }, { where: { id, [assetField]: assetId } });
  if (!updated) return 'skipped';
  console.log(`[GumletTranscript] ${kind} ${id} ✓ ${text.length} chars in ${Date.now() - started}ms`);
  return 'saved';
}

function inBackground(kind, id, options) {
  setImmediate(async () => {
    try {
      const result = await fetchAndSave(kind, id, options);
      if (result === 'unavailable') {
        // Gumlet hasn't finished transcribing yet. The content-text sweep
        // (contentTextSweep.js) retries on a schedule.
        console.log(`[GumletTranscript] ${kind} ${id} — no transcript available yet from Gumlet; will retry`);
      }
    } catch (err) {
      console.warn(`[GumletTranscript] ${kind} ${id} failed: ${err.message}`);
    }
  });
}

/**
 * Fire-and-forget: pull the Gumlet transcript for `videoId` and persist it to
 * `videos.transcript`. Does not throw. Caller returns to the admin
 * immediately; the transcript appears a few seconds later, or is picked up
 * by the scheduled sweep once Gumlet has it.
 *
 * @param {number} videoId - Local videos.id
 * @param {object} [options]
 * @param {boolean} [options.force] - Re-fetch even if transcript already set.
 */
function fetchInBackground(videoId, options = {}) {
  inBackground('video', videoId, options);
}

/** Same as fetchInBackground, for audio lessons (`audios.transcript`). */
function fetchAudioInBackground(audioId, options = {}) {
  inBackground('audio', audioId, options);
}

module.exports = {
  fetchInBackground,
  fetchAudioInBackground,
  fetchAndSave,
  fetchTranscriptText,
  MIN_USEFUL_CHARS,
};
