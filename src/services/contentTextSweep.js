'use strict';

/**
 * Content-text sweep: keeps lesson text complete so AI Guru (chat, voice and
 * search) can answer from every lesson, not just its title.
 *
 * Lesson text arrives from outside services, usually some time after the
 * admin saves the lesson:
 *   - video and audio transcripts come from Gumlet once it has transcribed
 *     the upload, often minutes later;
 *   - PDF text is extracted from the uploaded file.
 * The admin routes try once, straight after the save. This sweep catches
 * everything that try missed (Gumlet still processing, a network blip, a
 * restart mid-fetch, or lessons created before this existed).
 *
 * Every SWEEP_SCHEDULE tick (10 minutes by default) it looks for lessons that
 * are placed in a live module and still have no text:
 *   - videos with a Gumlet asset id and no transcript
 *   - audios with a Gumlet asset id and no transcript
 *   - PDF resources with an http(s) url and no extracted text
 * and fetches a few of each. What it saves is indexed by the lms-rag ingest
 * cron within a minute.
 *
 * Items that keep coming back empty (a video with no speech, a scanned PDF)
 * back off: 10 min, 20, 40 … up to a day, so they cost almost nothing.
 * Backoff is in memory and resets on restart, which is fine: a restart is
 * rare and only buys each item one extra attempt.
 *
 * Runs only in the primary process (see server.js). Disable with
 * CONTENT_TEXT_SWEEP_DISABLED=1.
 */

const cron = require('node-cron');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../models');
const gumletTranscripts = require('./gumletTranscriptService');
const pdfExtract = require('./pdfExtractService');

const SWEEP_SCHEDULE = process.env.CONTENT_TEXT_SWEEP_SCHEDULE || '*/10 * * * *';
const BATCH_PER_KIND = Number(process.env.CONTENT_TEXT_SWEEP_BATCH || 10);
const BASE_BACKOFF_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 24 * 60 * 60_000;
const MIN_TEXT_CHARS = 100;

/** key `${kind}:${id}` → { attempts, nextAt } */
const backoff = new Map();
let running = false;

function due(key, now) {
  const entry = backoff.get(key);
  return !entry || entry.nextAt <= now;
}

function recordMiss(key, now) {
  const attempts = (backoff.get(key)?.attempts || 0) + 1;
  backoff.set(key, { attempts, nextAt: now + Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempts - 1)) });
}

/** Lessons placed in a live module that still have no text. */
async function findMissing() {
  const live = `EXISTS (
    SELECT 1 FROM contents ct JOIN modules m ON m.id = ct."moduleId" AND m."deletedAt" IS NULL
    WHERE ct."deletedAt" IS NULL AND ct."contentType" = :type AND ct."contentId" = x.id)`;
  const query = (sql, type) => sequelize.query(sql.replace('%LIVE%', live), { type: QueryTypes.SELECT, replacements: { type, min: MIN_TEXT_CHARS } });
  const [videos, audios, pdfs] = await Promise.all([
    query(`SELECT x.id FROM videos x
           WHERE x."externalVideoId" IS NOT NULL AND x."externalVideoId" <> ''
             AND COALESCE(length(x.transcript), 0) < :min AND %LIVE% ORDER BY x.id DESC`, 'VIDEO'),
    query(`SELECT x.id FROM audios x
           WHERE x.external_audio_id IS NOT NULL AND x.external_audio_id <> ''
             AND COALESCE(length(x.transcript), 0) < :min AND %LIVE% ORDER BY x.id DESC`, 'AUDIO'),
    query(`SELECT x.id, x.url FROM resources x
           WHERE x.type = 'PDF' AND x.url ~* '^https?://'
             AND COALESCE(length(x.extracted_text), 0) <= :min AND %LIVE% ORDER BY x.id DESC`, 'RESOURCE'),
  ]);
  return { videos, audios, pdfs };
}

/**
 * One sweep. Exported for tests and for a manual run.
 * @returns {Promise<{checked: number, saved: number, missing: number, errors: number}>}
 */
async function runContentTextSweep() {
  if (running) return { checked: 0, saved: 0, missing: 0, errors: 0, skipped: true };
  running = true;
  const stats = { checked: 0, saved: 0, missing: 0, errors: 0 };
  try {
    const now = Date.now();
    const missing = await findMissing();
    const jobs = [
      ...missing.videos.map(r => ({ key: `video:${r.id}`, run: () => gumletTranscripts.fetchAndSave('video', r.id) })),
      ...missing.audios.map(r => ({ key: `audio:${r.id}`, run: () => gumletTranscripts.fetchAndSave('audio', r.id) })),
      ...missing.pdfs.map(r => ({ key: `pdf:${r.id}`, run: () => pdfExtract.extractAndSave(r.id, r.url) })),
    ];
    stats.missing = jobs.length;
    // A few of each kind per tick, oldest-first among those due.
    const perKind = new Map();
    for (const job of jobs) {
      if (!due(job.key, now)) continue;
      const kind = job.key.split(':')[0];
      if ((perKind.get(kind) || 0) >= BATCH_PER_KIND) continue;
      perKind.set(kind, (perKind.get(kind) || 0) + 1);
      stats.checked++;
      try {
        const result = await job.run();
        if (result === 'saved') {
          stats.saved++;
          backoff.delete(job.key);
        } else {
          recordMiss(job.key, now);
        }
      } catch (err) {
        stats.errors++;
        recordMiss(job.key, now);
        console.warn(`[ContentTextSweep] ${job.key} failed: ${err.message}`);
      }
    }
    if (stats.checked > 0) {
      console.log(`[ContentTextSweep] checked=${stats.checked} saved=${stats.saved} stillMissing=${stats.missing - stats.saved} errors=${stats.errors}`);
    }
    return stats;
  } finally {
    running = false;
  }
}

function startContentTextSweep() {
  if (process.env.CONTENT_TEXT_SWEEP_DISABLED === '1' || process.env.NODE_ENV === 'test') return;
  const tick = () => runContentTextSweep().catch(err => console.warn(`[ContentTextSweep] sweep failed: ${err.message}`));
  cron.schedule(SWEEP_SCHEDULE, tick);
  // First pass shortly after boot, so a deploy doesn't wait a full interval.
  setTimeout(tick, 60_000).unref();
  console.log(`[ContentTextSweep] scheduled ${SWEEP_SCHEDULE}`);
}

/** Exported for tests. */
function resetContentTextSweep() {
  backoff.clear();
  running = false;
}

module.exports = { startContentTextSweep, runContentTextSweep, resetContentTextSweep };
