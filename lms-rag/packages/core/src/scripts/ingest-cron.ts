/**
 * Auto-ingest cron entry point (CLI).
 *
 * A thin wrapper around `runIngest` from ingest-lms-content that adds:
 *   - A transaction-scoped Postgres advisory lock (plus an in-process flag)
 *     so overlapping runs cannot corrupt each other. If the lock is held,
 *     exit 0 (benign skip) — cron platforms treat non-zero as an incident,
 *     we don't want to page.
 *   - Single-line JSON summary at the end so Render / Railway log
 *     filters can chart "new courses per hour" easily.
 *
 * The in-process node-cron scheduler (apps/api/src/ingest-cron.ts) uses
 * `runIngestWithLock` from this file so both entry points share the
 * lock + summary logic.
 *
 * CLI usage (rarely needed — the in-process scheduler runs it every 60s):
 *   pnpm --filter @ai-guru/core exec tsx src/scripts/ingest-cron.ts
 */
import { rawSql } from '../db/client.js'
import { runIngest, type IngestSummary } from './ingest-lms-content.js'

/**
 * Arbitrary constant lock key. Postgres advisory locks are namespaced by
 * a signed 32-bit int per session — this one is dedicated to "the lms
 * content ingest cron." Any other job needing its own lock should pick
 * a different value.
 */
export const INGEST_CRON_LOCK_KEY = 728461073

export interface IngestCronResult {
  status: 'ok' | 'skipped' | 'error'
  durationMs: number
  /** why a run was skipped: this process is already running one, or another
   *  process holds the advisory lock */
  reason?: 'in-progress' | 'lock-held'
  summary?: IngestSummary
  error?: string
}

/** True while this process is running an ingest. */
let running = false

/**
 * Run the ingest once, guarded so overlapping calls (cron misfires, slow
 * runs, a CLI run alongside the server) can't step on each other.
 *
 * The lock is transaction-scoped (pg_try_advisory_xact_lock), like the
 * reading-library cron. The old session lock was taken on one pooled
 * connection and released on whichever connection the pool handed out next,
 * so the unlock could miss and leave the lock held by an idle connection —
 * every later tick then skipped silently and new courses were never indexed.
 * A transaction lock is tied to the transaction and always released with it.
 *
 * Does NOT close the DB connection — long-lived callers (the in-process
 * scheduler) want the connection pool kept warm across ticks.
 */
export async function runIngestWithLock(): Promise<IngestCronResult> {
  const startedAt = Date.now()
  if (running) return { status: 'skipped', reason: 'in-progress', durationMs: 0 }
  running = true
  const sql = rawSql()
  try {
    return await sql.begin(async (tx) => {
      const rows = (await tx`
        SELECT pg_try_advisory_xact_lock(${INGEST_CRON_LOCK_KEY}) AS acquired
      `) as unknown as Array<{ acquired: boolean }>
      if (!rows[0]?.acquired) {
        return { status: 'skipped' as const, reason: 'lock-held' as const, durationMs: Date.now() - startedAt }
      }
      const summary = await runIngest({
        skipVideos: false,
        skipModules: false,
        skipCourses: false,
        skipLessons: false,
        courseFilter: null,
        dryRun: false,
      })
      return { status: 'ok' as const, durationMs: Date.now() - startedAt, summary }
    })
  } catch (err) {
    return {
      status: 'error',
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    }
  } finally {
    running = false
  }
}

/** True when a run changed what AI Guru can find (new, edited or removed content). */
export function ingestChangedIndex(summary: IngestSummary | undefined): boolean {
  if (!summary) return false
  return (
    summary.courses.ingested + summary.modules.ingested + summary.videos.ingested + summary.lessons.ingested > 0 ||
    summary.removed > 0
  )
}

async function main(): Promise<void> {
  const result = await runIngestWithLock()

  if (result.status === 'skipped') {
    console.log(
      JSON.stringify({
        event: 'ingest-cron.skipped',
        reason: result.reason,
        note: 'another ingest run is still in flight',
      }),
    )
    await rawSql().end()
    return
  }

  if (result.status === 'error') {
    console.error(
      JSON.stringify({
        event: 'ingest-cron.error',
        durationMs: result.durationMs,
        error: result.error,
      }),
    )
    await rawSql().end()
    process.exit(1)
  }

  console.log(
    JSON.stringify({
      event: 'ingest-cron.ok',
      durationMs: result.durationMs,
      summary: result.summary,
    }),
  )
  await rawSql().end()
}

// CLI entry — only runs when invoked directly, not when imported.
const isDirectRun =
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('ingest-cron.ts') ||
  process.argv[1]?.endsWith('ingest-cron.js')

if (isDirectRun) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        event: 'ingest-cron.fatal',
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      }),
    )
    process.exit(1)
  })
}
