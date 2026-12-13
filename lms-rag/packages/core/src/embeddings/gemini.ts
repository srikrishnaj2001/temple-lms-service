import { GoogleGenAI } from '@google/genai'
import { withRetry } from '../llm/client.js'
import { MODELS } from '../llm/models.js'
import { config } from '../config.js'
import { countTokens } from '../chunking/tokens.js'
import { contentHash, getCached, putCached } from './cache.js'

/**
 * Google GenAI client — used only for embeddings. Chat completions are
 * routed through OpenRouter (see llm/openrouter.ts).
 *
 * We DO NOT memoise the client. Long-running processes (cron ticks, chat
 * sessions) that reused a module-level `cachedClient` were getting stuck
 * on the SDK's HTTP/2 socket pool when a socket went dead — subsequent
 * requests would hang indefinitely waiting for a free socket. A fresh
 * client per call pays a one-time ~50ms setup cost per batch and gets a
 * clean dispatcher, which is cheap compared to the embed latency itself
 * and bulletproof against the pool stall. Isolated tests confirmed:
 * fresh client → 500ms, memoised long-lived client → sometimes infinite.
 */
function genai(): GoogleGenAI {
  return new GoogleGenAI({ apiKey: config().GEMINI_API_KEY })
}

/**
 * 1536 dims via Matryoshka truncation halves storage against the 3072 default
 * with a controlled quality trade-off. For gemini-embedding-001, truncation
 * below 3072 REQUIRES manual L2 normalisation — skip it and cosine distances
 * are quietly wrong.
 */
export const DIMS = 1536

export type TaskType = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY'

/** Gemini input cap for gemini-embedding-001. Chunks target 350-500 tokens;
 *  atomic-unit rule (never split a table) could occasionally produce oversized
 *  chunks — assert in the chunker rather than discovering it as a runtime 400. */
export const MAX_INPUT_TOKENS = 2048

export interface EmbedOptions {
  taskType: TaskType
  batchSize?: number
  /** if true, skip cache (rare — used for benchmarking) */
  noCache?: boolean
}

/**
 * Free-tier embed limit is 100 requests/minute. Batches with N items count
 * as 1 request each, but we throttle at the batch level to leave headroom
 * for concurrent ops (rewrites during eval, video correction, etc.).
 * ~1200ms between batches ≈ 50 batches/min = safely under the cap.
 * Override via GEMINI_EMBED_MIN_INTERVAL_MS in .env once billing is enabled.
 * (The free tier also caps tokens per minute; see EMBED_TPM below.)
 */
const MIN_EMBED_INTERVAL_MS = Number(process.env.GEMINI_EMBED_MIN_INTERVAL_MS ?? '1200')
let lastEmbedAt = 0
async function throttleEmbed() {
  const now = Date.now()
  const wait = lastEmbedAt + MIN_EMBED_INTERVAL_MS - now
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastEmbedAt = Date.now()
}

/**
 * Tokens-per-minute budget for document embeds. The free tier allows 30,000
 * embed tokens per minute per project, and one long PDF (or a batch of 100
 * transcript chunks) is more than that in a single request, so it was
 * refused every time and never indexed. Document batches are now capped to
 * this budget and spread over minutes when needed.
 *
 * Default: 24,000 (headroom under the free cap, since our token count is an
 * estimate) unless GEMINI_BILLING_ENABLED=true, where it is off. Set
 * GEMINI_EMBED_TPM to override (0 = no budget).
 */
const EMBED_TPM = Number(
  process.env.GEMINI_EMBED_TPM ?? (process.env.GEMINI_BILLING_ENABLED === 'true' ? '0' : '24000'),
)
const recentDocTokens: Array<{ at: number; tokens: number }> = []

async function throttleTokens(tokens: number) {
  if (EMBED_TPM <= 0) return
  for (;;) {
    const now = Date.now()
    while (recentDocTokens.length && recentDocTokens[0]!.at <= now - 60_000) recentDocTokens.shift()
    const used = recentDocTokens.reduce((sum, e) => sum + e.tokens, 0)
    if (used + tokens <= EMBED_TPM || recentDocTokens.length === 0) break
    await new Promise((r) => setTimeout(r, recentDocTokens[0]!.at + 60_000 - now + 50))
  }
  recentDocTokens.push({ at: Date.now(), tokens })
}

/** Group texts into request batches of at most `maxItems` and (when a token
 *  budget is set) at most `maxTokens` tokens. Exported for tests. */
export function planBatches<T extends { tokens: number }>(items: T[], maxItems: number, maxTokens: number): T[][] {
  const batches: T[][] = []
  let current: T[] = []
  let currentTokens = 0
  for (const item of items) {
    const overItems = current.length >= maxItems
    const overTokens = maxTokens > 0 && current.length > 0 && currentTokens + item.tokens > maxTokens
    if (overItems || overTokens) {
      batches.push(current)
      current = []
      currentTokens = 0
    }
    current.push(item)
    currentTokens += item.tokens
  }
  if (current.length) batches.push(current)
  return batches
}

export async function embed(texts: string[], opts: EmbedOptions): Promise<number[][]> {
  const results: number[][] = new Array(texts.length)
  const uncached: { index: number; text: string; hash: string }[] = []

  if (!opts.noCache) {
    await Promise.all(
      texts.map(async (text, i) => {
        const h = contentHash({ model: MODELS.embed, taskType: opts.taskType, dims: DIMS, text })
        const hit = await getCached(h)
        if (hit) {
          results[i] = hit
        } else {
          uncached.push({ index: i, text, hash: h })
        }
      }),
    )
  } else {
    texts.forEach((text, i) => {
      const h = contentHash({ model: MODELS.embed, taskType: opts.taskType, dims: DIMS, text })
      uncached.push({ index: i, text, hash: h })
    })
  }

  const batchSize = opts.batchSize ?? 100
  // Only document (ingest) embeds wait on the token budget. Query embeds are
  // a few dozen tokens and a learner is waiting on them; they fit in the
  // headroom left under the provider's cap.
  const isDocument = opts.taskType === 'RETRIEVAL_DOCUMENT'
  const sized = uncached.map((u) => ({ ...u, tokens: isDocument && EMBED_TPM > 0 ? countTokens(u.text) : 0 }))
  for (const batch of planBatches(sized, batchSize, isDocument ? EMBED_TPM : 0)) {
    if (isDocument) await throttleTokens(batch.reduce((sum, b) => sum + b.tokens, 0))
    await throttleEmbed()
    const res = await withRetry(() =>
      genai().models.embedContent({
        model: MODELS.embed,
        contents: batch.map((b) => ({ role: 'user', parts: [{ text: b.text }] })),
        config: {
          taskType: opts.taskType,
          outputDimensionality: DIMS,
        },
      }),
    )
    const embeds = res.embeddings ?? []
    if (embeds.length !== batch.length) {
      throw new Error(
        `Gemini returned ${embeds.length} embeddings for ${batch.length} inputs — refusing to silently misalign`,
      )
    }
    for (let i = 0; i < batch.length; i++) {
      const raw = embeds[i]!.values ?? []
      const v = l2normalize(raw)
      results[batch[i]!.index] = v
      if (!opts.noCache) await putCached(batch[i]!.hash, v)
    }
  }

  return results
}

export async function embedOne(text: string, taskType: TaskType): Promise<number[]> {
  const [v] = await embed([text], { taskType })
  return v!
}

export function l2normalize(v: number[]): number[] {
  let sum = 0
  for (const x of v) sum += x * x
  const n = Math.sqrt(sum)
  if (n === 0) return v.slice()
  const out = new Array<number>(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n
  return out
}
