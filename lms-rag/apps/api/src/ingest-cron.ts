import nodeCron from 'node-cron'
import type { FastifyBaseLogger } from 'fastify'
import { cron, libraryCron } from '@ai-guru/core'
import { invalidateCache } from './sse/answer-cache.js'

/**
 * In-process auto-ingest scheduler.
 *
 * Every 60 seconds, pulls fresh course/module/lesson rows (videos, PDFs,
 * readings, audio) from the lms-service tables and re-runs the RAG ingest
 * for anything new or changed, and removes what was deleted. Because ingest is content-hash idempotent, most ticks are
 * ~1-2 seconds of "nothing to do" — only ticks where an admin actually
 * created or edited content pay the Gemini embed cost.
 *
 * A Postgres advisory lock (managed inside runIngestWithLock) guarantees
 * that overlapping ticks — e.g. a slow embed run during a burst of new
 * content — cannot step on each other.
 *
 * Toggle with env INGEST_CRON_DISABLED=1 to run without auto-ingest
 * (useful for maintenance windows or when scaling to multiple replicas
 * — the cron only needs to fire from one node).
 */
export function startIngestCron(log: FastifyBaseLogger): void {
  if (process.env.INGEST_CRON_DISABLED === '1') {
    log.info({ event: 'ingest-cron.disabled' }, 'INGEST_CRON_DISABLED=1 — auto-ingest scheduler NOT started')
    return
  }

  const schedule = process.env.INGEST_CRON_SCHEDULE ?? '* * * * *' // every minute

  nodeCron.schedule(schedule, async () => {
    try {
      const result = await cron.runIngestWithLock()
      if (result.status === 'skipped') {
        // Our own long run overlapping the next tick is normal. The lock held
        // by some other process is not — if it never clears, nothing new gets
        // indexed — so that one is logged where it will be seen.
        if (result.reason === 'lock-held') {
          log.warn({ event: 'ingest-cron.skipped', reason: 'lock-held' }, 'another process holds the ingest lock, skipping tick')
        } else {
          log.debug({ event: 'ingest-cron.skipped', reason: result.reason }, 'previous ingest still running, skipping tick')
        }
        return
      }
      if (result.status === 'error') {
        log.error(
          { event: 'ingest-cron.error', durationMs: result.durationMs, err: result.error },
          'ingest tick failed',
        )
        return
      }
      // Only log ticks that actually did work — a healthy idle tick
      // shouldn't flood the log every minute.
      const s = result.summary!
      const didWork = cron.ingestChangedIndex(s)
      // Cached answers were built from the old index; drop them so new or
      // edited lessons show up in AI Guru straight away.
      if (didWork) invalidateCache()
      if (s.errors.length > 0) {
        log.warn(
          { event: 'ingest-cron.item-errors', errors: s.errors.slice(0, 10), stoppedEarly: s.stoppedEarly ?? false },
          `${s.errors.length} item(s) failed to index; they are retried with backoff`,
        )
      }
      if (didWork) {
        log.info(
          {
            event: 'ingest-cron.ok',
            durationMs: result.durationMs,
            courses: s.courses.ingested,
            modules: s.modules.ingested,
            videos: s.videos.ingested,
            lessons: s.lessons.ingested,
            removed: s.removed,
          },
          'ingested new content',
        )
      } else {
        log.debug({ event: 'ingest-cron.ok', durationMs: result.durationMs }, 'no new content')
      }
    } catch (err) {
      log.error(
        { event: 'ingest-cron.fatal', err: err instanceof Error ? err.message : String(err) },
        'unhandled error in ingest cron tick',
      )
    }
  })

  log.info({ event: 'ingest-cron.started', schedule }, 'auto-ingest scheduler running')
}

/**
 * In-process reading-library auto-ingest scheduler.
 *
 * Pulls the public catalogue from templeinfo.org (74 books) and upserts new
 * or metadata-changed books into the RAG index so AI Guru and search can
 * ground on book content.
 *
 * Every 2 minutes by default. runLibraryIngest short-circuits in two stages:
 *   1. SHA256 of the catalogue JSON matches the last-seen in-memory hash
 *      → exit after 1 HTTP call (common case, ~99% of ticks).
 *   2. Catalogue hash differs → one DB query snapshots current library
 *      metadata, then only books with a changed metadata fingerprint
 *      (title / category / author / isVisible / hasContent / description)
 *      or brand-new bookIds get their pages re-fetched + re-embedded.
 *
 * Net effect: new or edited books are searchable within ~2 min of publish,
 * at ~1 HTTP call every 2 min on the quiet path (negligible load on
 * templeinfo.org).
 *
 * Tunable via LIBRARY_INGEST_CRON_SCHEDULE. Disable with
 * LIBRARY_INGEST_CRON_DISABLED=1. Advisory-lock keyed independently from
 * the LMS content cron so a slow library tick never blocks the per-minute
 * LMS cron (and vice versa).
 */
export function startLibraryIngestCron(log: FastifyBaseLogger): void {
  if (process.env.LIBRARY_INGEST_CRON_DISABLED === '1') {
    log.info(
      { event: 'library-ingest-cron.disabled' },
      'LIBRARY_INGEST_CRON_DISABLED=1 — reading-library auto-ingest NOT started',
    )
    return
  }

  // Every 2 minutes — catches new books and metadata edits within one tick.
  // The hash + metadata-diff short-circuits make the quiet path cheap.
  const schedule = process.env.LIBRARY_INGEST_CRON_SCHEDULE ?? '*/2 * * * *'

  nodeCron.schedule(schedule, async () => {
    try {
      const result = await libraryCron.runLibraryIngestWithLock()
      if (result.status === 'skipped') {
        log.debug(
          { event: 'library-ingest-cron.skipped', reason: 'lock-held' },
          'previous library ingest still running, skipping tick',
        )
        return
      }
      if (result.status === 'error') {
        log.error(
          { event: 'library-ingest-cron.error', durationMs: result.durationMs, err: result.error },
          'library ingest tick failed',
        )
        return
      }
      const s = result.summary!
      // Only chat-log the tick when it actually did DB work. The quiet
      // path (catalogue hash unchanged OR all books metadata-identical)
      // drops to debug so the per-2-min cadence doesn't flood prod logs.
      const didWork = s.pagesIngested > 0 || s.catalogIngested > 0
      if (didWork) invalidateCache()
      if (didWork) {
        log.info(
          {
            event: 'library-ingest-cron.ok',
            durationMs: result.durationMs,
            totalBooks: s.totalBooks,
            booksProcessed: s.booksProcessed,
            booksChanged: s.booksChanged,
            booksUnchanged: s.booksUnchanged,
            catalogIngested: s.catalogIngested,
            pagesIngested: s.pagesIngested,
            chunksIngested: s.chunksIngested,
            errors: s.errors.length,
          },
          'ingested reading-library content',
        )
      } else {
        log.debug(
          {
            event: 'library-ingest-cron.ok',
            durationMs: result.durationMs,
            totalBooks: s.totalBooks,
          },
          'no library content changes',
        )
      }
    } catch (err) {
      log.error(
        { event: 'library-ingest-cron.fatal', err: err instanceof Error ? err.message : String(err) },
        'unhandled error in library ingest cron tick',
      )
    }
  })

  log.info({ event: 'library-ingest-cron.started', schedule }, 'reading-library auto-ingest scheduler running')
}
