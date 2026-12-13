/**
 * Ingest content from the shared lms-service Postgres into the RAG index.
 *
 * Reads (never writes) these lms-service tables:
 *   - courses    (id, title, description, tenantId)
 *   - modules    (id, title, description, courseId)
 *   - contents   (id, contentId, contentType, moduleId)
 *   - videos / audios / resources / reads  (titles, descriptions, summaries,
 *     transcripts, PDF text and reading bodies)
 *
 * Writes to rag_sources + rag_chunks via the shared ingest pipeline. Each
 * course, module and lesson becomes one RAG source. Idempotent — safe to
 * re-run. Sources whose course, module or lesson was deleted are removed.
 *
 * Chunk shape (what the LLM sees in retrieval):
 *   - Course chunk — title + description + markdown listing of its modules
 *     with their descriptions AND the lessons under each module (titles +
 *     types). Enables "which course covers X" and "what's in the <course>
 *     course" queries to hit course chunks with real content, not just a
 *     title + 1-sentence blurb. Historically these chunks were ~145 chars
 *     and outranked long transcript chunks in FTS because of term density;
 *     now they're structural summaries that compete fairly.
 *   - Module chunk — same pattern scoped to a single module, with a
 *     "Part of course: <title>" line so the chunk retains parent context.
 *   - Video chunk — title + description + "Lesson in course X → module Y"
 *     header + summary + transcript.
 *   - Lesson chunk (PDF / reading / audio) — title, kind and place in the
 *     course, description, summary, then the PDF's extracted text, the
 *     reading body or the audio transcript. The parent-context header makes course-named
 *     queries ("what does the <course> course say about …") match the
 *     right transcript chunk via keyword FTS.
 *
 * Usage:
 *   pnpm --filter @ai-guru/core exec tsx src/scripts/ingest-lms-content.ts
 *   pnpm --filter @ai-guru/core exec tsx src/scripts/ingest-lms-content.ts --skip-videos --skip-lessons
 *   pnpm --filter @ai-guru/core exec tsx src/scripts/ingest-lms-content.ts --course 1 --course 5
 */
import { rawSql } from '../db/client.js'
import { htmlToStructuredText } from '../ingest/html-text.js'
import { hashText, ingestText } from '../ingest/pipeline.js'

interface CliArgs {
  skipVideos: boolean
  skipModules: boolean
  skipCourses: boolean
  /** skip PDF / reading / audio lessons */
  skipLessons?: boolean
  courseFilter: number[] | null
  dryRun: boolean
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2)
  const out: CliArgs = {
    skipVideos: false,
    skipModules: false,
    skipCourses: false,
    courseFilter: null,
    dryRun: false,
  }
  const courses: number[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--skip-videos') out.skipVideos = true
    else if (a === '--skip-lessons') out.skipLessons = true
    else if (a === '--skip-modules') out.skipModules = true
    else if (a === '--skip-courses') out.skipCourses = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--course' && args[i + 1]) {
      const n = Number(args[i + 1])
      if (Number.isFinite(n)) courses.push(n)
      i++
    }
  }
  if (courses.length) out.courseFilter = courses
  return out
}

interface CourseRow {
  id: number
  title: string
  description: string | null
  tenantId: string
}

interface ModuleRow {
  id: number
  title: string
  description: string | null
  courseId: number
  tenantId: string
}

interface VideoRow {
  id: number
  title: string
  description: string | null
  summary: string | null
  transcript: string | null
  contentId: number
  moduleId: number
  courseId: number
  tenantId: string
  moduleTitle: string | null
  courseTitle: string | null
}

function joinBody(...parts: (string | null | undefined)[]): string {
  return parts
    .map((p) => (p ?? '').trim())
    .filter((p) => p.length > 0)
    .join('\n\n')
}

/**
 * A lesson as it sits inside a module — the data we need to compose course /
 * module summary chunks. Pulled via a single JOIN across the four polymorphic
 * content tables (videos/audios/reads/resources) since `contents.contentType`
 * is what tells us which to look at. Never ingested as its own RAG source —
 * individual videos / PDFs are already handled by their own ingest paths.
 */
interface LessonSummaryRow {
  moduleId: number
  contentId: number
  contentType: string
  title: string
  description: string | null
}

async function loadLessonsByModule(
  sql: ReturnType<typeof rawSql>,
  moduleIds: number[],
): Promise<Map<number, LessonSummaryRow[]>> {
  const by = new Map<number, LessonSummaryRow[]>()
  if (moduleIds.length === 0) return by
  const rows = (await sql<LessonSummaryRow[]>`
    SELECT
      ct."moduleId",
      ct."contentId",
      ct."contentType",
      COALESCE(v.title, a.title, r.title, rd.title) AS title,
      COALESCE(v.description, a.description, r.description, rd.description) AS description
    FROM contents ct
    LEFT JOIN videos v   ON ct."contentType" = 'VIDEO'    AND ct."contentId" = v.id
    LEFT JOIN audios a   ON ct."contentType" = 'AUDIO'    AND ct."contentId" = a.id
    LEFT JOIN resources r ON ct."contentType" = 'RESOURCE' AND ct."contentId" = r.id
    LEFT JOIN reads rd   ON ct."contentType" = 'READ'     AND ct."contentId" = rd.id
    WHERE ct."deletedAt" IS NULL AND ct."moduleId" = ANY(${moduleIds})
    ORDER BY ct."moduleId", ct."sequenceNumber" ASC NULLS LAST, ct.id
  `) as unknown as LessonSummaryRow[]
  for (const r of rows) {
    if (!by.has(r.moduleId)) by.set(r.moduleId, [])
    by.get(r.moduleId)!.push(r)
  }
  return by
}

async function loadModulesByCourse(
  sql: ReturnType<typeof rawSql>,
  courseIds: number[],
): Promise<Map<number, ModuleRow[]>> {
  const by = new Map<number, ModuleRow[]>()
  if (courseIds.length === 0) return by
  const rows = (await sql<ModuleRow[]>`
    SELECT m.id, m.title, m.description, m."courseId", c."tenantId"
    FROM modules m
    JOIN courses c ON c.id = m."courseId"
    WHERE m."deletedAt" IS NULL AND m."courseId" = ANY(${courseIds})
    ORDER BY m."courseId", m."sequenceNumber" ASC NULLS LAST, m.id
  `) as unknown as ModuleRow[]
  for (const r of rows) {
    if (!by.has(r.courseId)) by.set(r.courseId, [])
    by.get(r.courseId)!.push(r)
  }
  return by
}

function lessonTypeLabel(contentType: string): string {
  switch (contentType) {
    case 'VIDEO':    return 'video'
    case 'AUDIO':    return 'audio'
    case 'READ':     return 'reading'
    case 'RESOURCE': return 'resource'
    default:         return contentType.toLowerCase()
  }
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - 1).trimEnd() + '…'
}

/**
 * Compose the course-level RAG chunk text. Replaces the old
 * `joinBody(title, description)` which was ~145 chars of mostly-useless
 * metadata that competed with real transcript chunks in retrieval ranking.
 * The new summary surfaces module and lesson structure so queries like
 * "which course covers X" or "what's in the Visitor Reception course" can
 * actually match.
 */
function buildCourseSummary(
  course: CourseRow,
  modules: ModuleRow[],
  lessonsByModule: Map<number, LessonSummaryRow[]>,
): string {
  const parts: string[] = []
  parts.push(`# ${course.title}`)
  if (course.description && course.description.trim()) {
    parts.push(course.description.trim())
  }
  if (modules.length === 0) return parts.join('\n\n')

  const moduleLines = modules.map((m) => {
    const desc = (m.description ?? '').trim()
    return desc ? `- **${m.title}**: ${clip(desc, 200)}` : `- **${m.title}**`
  })
  parts.push(`## Modules in this course\n${moduleLines.join('\n')}`)

  const moduleBlocks: string[] = []
  for (const m of modules) {
    const lessons = lessonsByModule.get(m.id) ?? []
    if (lessons.length === 0) continue
    const items = lessons.map((l) => `  - ${l.title} (${lessonTypeLabel(l.contentType)})`).join('\n')
    moduleBlocks.push(`- ${m.title}\n${items}`)
  }
  if (moduleBlocks.length > 0) {
    parts.push(`## Lessons covered\n${moduleBlocks.join('\n')}`)
  }
  return parts.join('\n\n')
}

/**
 * Compose the module-level RAG chunk text. Same intent as
 * `buildCourseSummary` but scoped to a single module and its direct lessons.
 * Lesson descriptions are kept short to prevent the module chunk from
 * duplicating content that already lives in the individual video / PDF
 * chunks ingested by the per-type paths.
 */
function buildModuleSummary(
  mod: ModuleRow,
  lessons: LessonSummaryRow[],
  parentCourseTitle: string | null,
): string {
  const parts: string[] = []
  parts.push(`# ${mod.title}`)
  if (mod.description && mod.description.trim()) parts.push(mod.description.trim())
  if (parentCourseTitle) parts.push(`Part of course: ${parentCourseTitle}`)
  if (lessons.length === 0) return parts.join('\n\n')
  const items = lessons.map((l) => {
    const desc = (l.description ?? '').trim()
    const short = desc ? `: ${clip(desc, 150)}` : ''
    return `- **${l.title}** (${lessonTypeLabel(l.contentType)})${short}`
  })
  parts.push(`## Lessons in this module\n${items.join('\n')}`)
  return parts.join('\n\n')
}

export interface IngestCounts {
  ingested: number
  skipped: number
  /** items that threw this run; they are retried later with backoff */
  failed: number
}

export interface IngestSummary {
  courses: IngestCounts
  modules: IngestCounts
  videos: IngestCounts
  /** PDF/resource, reading and audio lessons */
  lessons: IngestCounts
  /** rag_sources rows deleted because their course, module or lesson is gone */
  removed: number
  errors: Array<{ sourceId: string; error: string }>
  /** true when the run stopped early because Gemini refused (quota / rate limit) */
  stoppedEarly?: boolean
}

// --- failure isolation --------------------------------------------------------

/**
 * Per-source retry backoff, kept in memory for the life of the process.
 * A lesson that keeps failing (bad text, embed error) is retried after 1, 2,
 * 4 … minutes, capped at an hour, instead of on every one-minute tick. Its
 * backoff resets as soon as its text changes, so an admin fix is picked up
 * on the next tick.
 */
const failures = new Map<string, { count: number; nextAt: number; textHash: string }>()
const MAX_BACKOFF_MS = 60 * 60_000

/** Exported for tests. */
export function resetIngestFailures(): void {
  failures.clear()
}

class QuotaExhausted extends Error {}

function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  const status = (err as { status?: number; code?: number })?.status ?? (err as { code?: number })?.code
  return status === 429 || /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(msg)
}

/**
 * Ingest one source without letting its failure stop the rest of the run.
 * Quota errors are the exception: every following embed would fail too, so
 * they end the run and the next tick resumes where this one stopped.
 */
async function ingestIsolated(
  sourceId: string,
  text: string,
  counts: IngestCounts,
  summary: IngestSummary,
  run: () => Promise<{ ingested: boolean; chunkCount: number }>,
): Promise<{ ingested: boolean; chunkCount: number } | null> {
  const textHash = hashText(text)
  const prior = failures.get(sourceId)
  if (prior && prior.textHash === textHash && prior.nextAt > Date.now()) {
    counts.failed++
    return null
  }
  try {
    const result = await run()
    failures.delete(sourceId)
    if (result.ingested) counts.ingested++
    else counts.skipped++
    return result
  } catch (err) {
    if (isQuotaError(err)) throw new QuotaExhausted(err instanceof Error ? err.message : String(err))
    const count = prior && prior.textHash === textHash ? prior.count + 1 : 1
    failures.set(sourceId, {
      count,
      textHash,
      nextAt: Date.now() + Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (count - 1)),
    })
    counts.failed++
    const message = err instanceof Error ? err.message : String(err)
    summary.errors.push({ sourceId, error: message })
    console.warn(`  ! ${sourceId} failed (attempt ${count}): ${message}`)
    return null
  }
}

// --- lesson content (PDF / reading / audio) -----------------------------------

interface LessonRow {
  contentType: 'RESOURCE' | 'READ' | 'AUDIO'
  lessonId: number
  title: string
  description: string | null
  summary: string | null
  /** resources.extracted_text / reads.body / audios.transcript */
  mainText: string | null
  resourceType: string | null
  contentId: number
  moduleId: number
  courseId: number
  tenantId: string
  moduleTitle: string | null
  courseTitle: string | null
}

const LESSON_PREFIX: Record<LessonRow['contentType'], string> = {
  RESOURCE: 'resource',
  READ: 'read',
  AUDIO: 'audio',
}

/** Source id for a non-video lesson; mirrors `video:<id>:content:<contentId>`. */
export function lessonSourceId(row: Pick<LessonRow, 'contentType' | 'lessonId' | 'contentId'>): string {
  return `${LESSON_PREFIX[row.contentType]}:${row.lessonId}:content:${row.contentId}`
}

/** Rich-text fields (summaries, reading bodies) are stored as HTML. */
function plain(text: string | null | undefined): string {
  const t = (text ?? '').trim()
  if (!t) return ''
  return /<\/?[a-z][\s\S]*?>/i.test(t) ? htmlToStructuredText(t).trim() : t
}

function lessonKindLabel(row: LessonRow): string {
  if (row.contentType === 'READ') return 'Reading'
  if (row.contentType === 'AUDIO') return 'Audio lesson'
  return row.resourceType === 'PDF' ? 'PDF document' : 'Resource'
}

/**
 * Text indexed for one lesson: title, what kind of lesson it is and where it
 * sits, its description and summary, then its full text (PDF text, reading
 * body or audio transcript). Returns '' when there is nothing beyond the
 * title — course and module summaries already list lesson titles.
 */
export function buildLessonText(row: LessonRow): string {
  const description = plain(row.description)
  const summary = plain(row.summary)
  const main = plain(row.mainText)
  if (!description && !summary && !main) return ''
  const where =
    row.courseTitle && row.moduleTitle
      ? `${lessonKindLabel(row)} in course "${row.courseTitle}" → module "${row.moduleTitle}"`
      : lessonKindLabel(row)
  return joinBody(
    `# ${row.title}`,
    where,
    description,
    summary ? `## Summary\n\n${summary}` : null,
    main ? `## ${row.contentType === 'AUDIO' ? 'Transcript' : 'Full text'}\n\n${main}` : null,
  )
}

async function loadLessons(sql: ReturnType<typeof rawSql>, courseFilter: number[] | null): Promise<LessonRow[]> {
  const scope = courseFilter ? sql`AND m."courseId" = ANY(${courseFilter})` : sql``
  return (await sql<LessonRow[]>`
    SELECT ct."contentType", ct."contentId" AS "lessonId",
           COALESCE(r.title, rd.title, a.title) AS title,
           COALESCE(r.description, rd.description, a.description) AS description,
           COALESCE(r.summary, rd.summary, a.summary) AS summary,
           CASE ct."contentType"
             WHEN 'RESOURCE' THEN r.extracted_text
             WHEN 'READ' THEN rd.body
             WHEN 'AUDIO' THEN a.transcript
           END AS "mainText",
           r.type::text AS "resourceType",
           ct.id AS "contentId", ct."moduleId",
           m."courseId", c."tenantId",
           m.title AS "moduleTitle", c.title AS "courseTitle"
    FROM contents ct
    JOIN modules m ON m.id = ct."moduleId" AND m."deletedAt" IS NULL
    JOIN courses c ON c.id = m."courseId"
    LEFT JOIN resources r ON ct."contentType" = 'RESOURCE' AND r.id = ct."contentId"
    LEFT JOIN reads rd    ON ct."contentType" = 'READ'     AND rd.id = ct."contentId"
    LEFT JOIN audios a    ON ct."contentType" = 'AUDIO'    AND a.id = ct."contentId"
    WHERE ct."deletedAt" IS NULL
      AND ct."contentType" IN ('RESOURCE', 'READ', 'AUDIO')
      AND COALESCE(r.id, rd.id, a.id) IS NOT NULL
      ${scope}
    ORDER BY ct.id
  `) as unknown as LessonRow[]
}

// --- removal of deleted content ------------------------------------------------

/** Source ids this ingest owns. Anything else in rag_sources (library books,
 *  admin-pushed bodies, fixture videos) is never touched by reconciliation. */
const OWNED_SOURCE = /^(course:\d+|module:\d+|(video|resource|read|audio):\d+:content:\d+)$/

/**
 * Delete index entries for courses, modules and lessons that no longer exist
 * or were soft-deleted, so AI Guru and search stop citing them. Chunks go
 * with their source (ON DELETE CASCADE). Exported for tests.
 */
export async function removeStaleSources(
  sql: ReturnType<typeof rawSql>,
  live: Set<string>,
  dryRun: boolean,
): Promise<string[]> {
  const rows = (await sql<{ id: string }[]>`
    SELECT id FROM rag_sources
    WHERE kind IS DISTINCT FROM 'library'
      AND id ~ '^(course|module|video|resource|read|audio):[0-9]'
  `) as unknown as { id: string }[]
  const stale = rows.map((r) => r.id).filter((id) => OWNED_SOURCE.test(id) && !live.has(id))
  if (stale.length === 0 || dryRun) return stale
  await sql`DELETE FROM rag_sources WHERE id = ANY(${stale})`
  return stale
}

/**
 * Run the LMS-content ingest with the given options. Exported so cron / server
 * callers can invoke it without spawning a subprocess. Does NOT close the DB
 * connection — the caller is responsible for `rawSql().end()` when appropriate
 * (a cron loop wants the pool kept warm; a one-shot CLI wants it closed).
 *
 * One lesson failing (bad text, a transient embed error) no longer stops the
 * run: it is logged, counted, and retried later with backoff while every other
 * course, module and lesson is still indexed.
 */
export async function runIngest(args: CliArgs): Promise<IngestSummary> {
  const sql = rawSql()
  const zero = (): IngestCounts => ({ ingested: 0, skipped: 0, failed: 0 })
  const summary: IngestSummary = {
    courses: zero(),
    modules: zero(),
    videos: zero(),
    lessons: zero(),
    removed: 0,
    errors: [],
  }
  /** Every source id that should exist after this run (for reconciliation). */
  const live = new Set<string>()

  try {
    // 1. Courses -------------------------------------------------------------
    if (!args.skipCourses) {
      console.log('\n=== Courses ===')
      const rows = args.courseFilter
        ? ((await sql<CourseRow[]>`SELECT id, title, description, "tenantId" FROM courses WHERE id = ANY(${args.courseFilter}) ORDER BY id`) as unknown as CourseRow[])
        : ((await sql<CourseRow[]>`SELECT id, title, description, "tenantId" FROM courses ORDER BY id`) as unknown as CourseRow[])
      console.log(`Found ${rows.length} courses.`)
      // Pre-fetch all modules + lessons once so the per-course summary composer
      // doesn't N+1 query the DB.
      const courseIds = rows.map((c) => c.id)
      const modulesByCourse = await loadModulesByCourse(sql, courseIds)
      const allModuleIds: number[] = []
      for (const mods of modulesByCourse.values()) for (const m of mods) allModuleIds.push(m.id)
      const lessonsByModule = await loadLessonsByModule(sql, allModuleIds)
      for (const c of rows) {
        const sourceId = `course:${c.id}`
        const body = buildCourseSummary(c, modulesByCourse.get(c.id) ?? [], lessonsByModule)
        if (!body || body === `# ${c.title}`) {
          summary.courses.skipped++
          continue
        }
        live.add(sourceId)
        const r = await ingestIsolated(sourceId, body, summary.courses, summary, () =>
          ingestText(
            { sourceId, courseId: c.id, title: c.title, text: body },
            { tenantId: c.tenantId, dryRun: args.dryRun },
          ),
        )
        if (r?.ingested) console.log(`  + ${sourceId} "${c.title.slice(0, 50)}" (${r.chunkCount} chunks)`)
      }
    }

    // 2. Modules -------------------------------------------------------------
    if (!args.skipModules) {
      console.log('\n=== Modules ===')
      const scope = args.courseFilter ? sql`AND m."courseId" = ANY(${args.courseFilter})` : sql``
      const rows = (await sql<ModuleRow[]>`
        SELECT m.id, m.title, m.description, m."courseId", c."tenantId"
        FROM modules m
        JOIN courses c ON c.id = m."courseId"
        WHERE m."deletedAt" IS NULL ${scope}
        ORDER BY m.id
      `) as unknown as ModuleRow[]
      console.log(`Found ${rows.length} modules.`)
      const moduleLessons = await loadLessonsByModule(sql, rows.map((m) => m.id))
      const parentCourseIds = Array.from(new Set(rows.map((m) => m.courseId)))
      const parentCourses = parentCourseIds.length
        ? ((await sql<{ id: number; title: string }[]>`
            SELECT id, title FROM courses WHERE id = ANY(${parentCourseIds})
          `) as unknown as { id: number; title: string }[])
        : []
      const courseTitleById = new Map(parentCourses.map((c) => [c.id, c.title] as const))
      for (const m of rows) {
        const sourceId = `module:${m.id}`
        const body = buildModuleSummary(m, moduleLessons.get(m.id) ?? [], courseTitleById.get(m.courseId) ?? null)
        if (!body || body === `# ${m.title}`) {
          summary.modules.skipped++
          continue
        }
        live.add(sourceId)
        await ingestIsolated(sourceId, body, summary.modules, summary, () =>
          ingestText(
            { sourceId, courseId: m.courseId, moduleId: m.id, title: m.title, text: body },
            { tenantId: m.tenantId, dryRun: args.dryRun },
          ),
        )
      }
    }

    // 3. Videos --------------------------------------------------------------
    if (!args.skipVideos) {
      console.log('\n=== Videos ===')
      const scope = args.courseFilter ? sql`AND m."courseId" = ANY(${args.courseFilter})` : sql``
      const rows = (await sql<VideoRow[]>`
        SELECT v.id, v.title, v.description, v.summary, v.transcript,
               ct.id AS "contentId", ct."moduleId",
               m."courseId", c."tenantId",
               m.title AS "moduleTitle", c.title AS "courseTitle"
        FROM videos v
        JOIN contents ct
          ON ct."contentType" = 'VIDEO' AND ct."contentId" = v.id
        JOIN modules m ON m.id = ct."moduleId" AND m."deletedAt" IS NULL
        JOIN courses c ON c.id = m."courseId"
        WHERE ct."deletedAt" IS NULL ${scope}
        ORDER BY v.id
      `) as unknown as VideoRow[]
      console.log(`Found ${rows.length} videos.`)
      for (const v of rows) {
        // Prepend a one-line parent-context header so queries that mention the
        // course or module name can hit this chunk via keyword FTS even if the
        // transcript doesn't name the course directly.
        const parentHeader =
          v.courseTitle && v.moduleTitle
            ? `Lesson in course "${v.courseTitle}" → module "${v.moduleTitle}"`
            : null
        const videoSummary = plain(v.summary)
        const body = joinBody(
          v.title,
          v.description,
          parentHeader,
          videoSummary ? `Summary: ${videoSummary}` : null,
          v.transcript,
        )
        if (!body) {
          summary.videos.skipped++
          continue
        }
        const sourceId = `video:${v.id}:content:${v.contentId}`
        live.add(sourceId)
        const r = await ingestIsolated(sourceId, body, summary.videos, summary, () =>
          ingestText(
            {
              sourceId,
              courseId: v.courseId,
              moduleId: v.moduleId,
              contentId: v.contentId,
              title: v.title,
              text: body,
            },
            { tenantId: v.tenantId, videoId: v.id, dryRun: args.dryRun },
          ),
        )
        if (r?.ingested && summary.videos.ingested % 25 === 0)
          console.log(`  ...${summary.videos.ingested} videos ingested (${r.chunkCount} chunks last)`)
      }
    }

    // 4. PDF / reading / audio lessons ---------------------------------------
    if (!args.skipLessons) {
      console.log('\n=== Lessons (PDF, reading, audio) ===')
      const rows = await loadLessons(sql, args.courseFilter)
      console.log(`Found ${rows.length} lessons.`)
      for (const l of rows) {
        const body = buildLessonText(l)
        if (!body) {
          summary.lessons.skipped++
          continue
        }
        const sourceId = lessonSourceId(l)
        live.add(sourceId)
        const r = await ingestIsolated(sourceId, body, summary.lessons, summary, () =>
          ingestText(
            {
              sourceId,
              courseId: l.courseId,
              moduleId: l.moduleId,
              contentId: l.contentId,
              title: l.title,
              text: body,
            },
            {
              tenantId: l.tenantId,
              dryRun: args.dryRun,
              metadata: { lessonType: LESSON_PREFIX[l.contentType], resourceType: l.resourceType },
            },
          ),
        )
        if (r?.ingested) console.log(`  + ${sourceId} "${l.title.slice(0, 50)}" (${r.chunkCount} chunks)`)
      }
    }

    // 5. Remove what was deleted ---------------------------------------------
    // Only on a full run: a --course or --skip-* run doesn't see everything,
    // so it can't tell "deleted" from "not looked at". An empty live set means
    // the LMS tables came back empty — far more likely a wrong database than
    // every course deleted at once — so nothing is removed then either.
    const fullRun =
      !args.courseFilter && !args.skipCourses && !args.skipModules && !args.skipVideos && !args.skipLessons
    if (fullRun && live.size > 0) {
      const stale = await removeStaleSources(sql, live, args.dryRun)
      summary.removed = args.dryRun ? 0 : stale.length
      for (const id of stale) failures.delete(id)
      if (stale.length) console.log(`\nRemoved ${stale.length} deleted source(s): ${stale.slice(0, 10).join(', ')}`)
    }
  } catch (err) {
    if (!(err instanceof QuotaExhausted)) throw err
    summary.stoppedEarly = true
    summary.errors.push({ sourceId: '*', error: `Gemini quota or rate limit: ${err.message}` })
    console.warn(`  ! Gemini refused (quota / rate limit); stopping this run, the next one resumes. ${err.message}`)
  }

  const line = (name: string, c: IngestCounts) =>
    `${name.padEnd(9)} ingested=${c.ingested} skipped=${c.skipped} failed=${c.failed}`
  console.log('\n=== Summary ===')
  console.log(line('Courses:', summary.courses))
  console.log(line('Modules:', summary.modules))
  console.log(line('Videos:', summary.videos))
  console.log(line('Lessons:', summary.lessons))
  console.log(`Removed:  ${summary.removed}`)
  return summary
}

async function main() {
  const args = parseArgs()
  try {
    await runIngest(args)
  } finally {
    await rawSql().end()
  }
}

// CLI entry — only runs when invoked directly, not when imported.
const isDirectRun =
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('ingest-lms-content.ts') ||
  process.argv[1]?.endsWith('ingest-lms-content.js')

if (isDirectRun) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
