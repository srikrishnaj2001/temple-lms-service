import { config } from '../config.js'
import { MAX_INPUT_TOKENS } from '../embeddings/gemini.js'
import { countTokens } from './tokens.js'

export interface SourceDoc {
  id: string
  title: string
  /** markdown-ish text with # / ## / ### headings; tables kept as GFM */
  text: string
}

export interface Chunk {
  chunkId: string
  sourceId: string
  sourceTitle: string
  headingTrail: string[]
  text: string
  tokens: number
  ordinal: number
}

interface Block {
  kind: 'heading' | 'paragraph' | 'table' | 'list'
  level?: number
  text: string
}

/**
 * Structural chunker.
 * Headings become the boundary; paragraphs are the granularity. Target ~425
 * tokens per chunk. Tables and lists stay whole when they fit in one chunk.
 *
 * Blocks bigger than the target are split instead of failing the document:
 * video/audio transcripts and PDF text usually arrive as one huge
 * "paragraph" (single newlines, no blank lines), and one such lesson used to
 * throw and stop the whole ingest run. Oversized paragraphs are cut at line,
 * then sentence, then word boundaries, with a short overlap between pieces so
 * a sentence on a boundary keeps its context. Oversized tables repeat their
 * header row in every piece; oversized lists split between items.
 * Every chunk is still asserted below MAX_INPUT_TOKENS - 128 (margin vs the
 * 2048 hard cap) so the embed API never sees a 400.
 */
export function chunkDocument(doc: SourceDoc): Chunk[] {
  const targetTokens = config().CHUNK_TARGET_TOKENS
  const maxAtomic = MAX_INPUT_TOKENS - 128
  const blocks = parseBlocks(doc.text)

  const chunks: Chunk[] = []
  let ordinal = 0
  const headingStack: string[] = []
  let buffer: Block[] = []
  let bufferTokens = 0

  const flush = () => {
    if (buffer.length === 0) return
    const text = renderBlocks(buffer)
    const tokens = countTokens(text)
    if (tokens > maxAtomic) {
      throw new Error(
        `Chunk ${doc.id}#${ordinal} is ${tokens} tokens (max ${maxAtomic}). ` +
          `An atomic block (table/list) exceeds the embedding input cap; split the source or increase CHUNK_MAX_TOKENS.`,
      )
    }
    chunks.push({
      chunkId: `${doc.id}#${ordinal}`,
      sourceId: doc.id,
      sourceTitle: doc.title,
      headingTrail: [...headingStack],
      text,
      tokens,
      ordinal,
    })
    ordinal++
    buffer = []
    bufferTokens = 0
  }

  for (const block of blocks) {
    if (block.kind === 'heading') {
      flush()
      const level = block.level ?? 1
      headingStack.length = Math.max(0, level - 1)
      headingStack.push(block.text)
      continue
    }
    const blockTokens = countTokens(block.text)
    // Tables and lists stay whole while they fit in one embed call.
    if (block.kind === 'table' || block.kind === 'list') {
      if (blockTokens > maxAtomic) {
        flush()
        for (const piece of splitAtomicBlock(block, targetTokens)) {
          buffer.push({ kind: block.kind, text: piece })
          bufferTokens = countTokens(piece)
          flush()
        }
        continue
      }
      if (bufferTokens + blockTokens > targetTokens && buffer.length > 0) flush()
      buffer.push(block)
      bufferTokens += blockTokens
      continue
    }
    // A paragraph bigger than one chunk becomes its own run of chunks.
    if (blockTokens > targetTokens) {
      flush()
      for (const piece of splitOversized(block.text, targetTokens, overlapTokens(targetTokens))) {
        buffer.push({ kind: 'paragraph', text: piece })
        bufferTokens = countTokens(piece)
        flush()
      }
      continue
    }
    // paragraphs: split greedily on target
    if (bufferTokens + blockTokens > targetTokens && buffer.length > 0) {
      flush()
    }
    buffer.push(block)
    bufferTokens += blockTokens
  }
  flush()
  return chunks
}

// --- oversized-block splitting ---------------------------------------------

/** Tokens of trailing text repeated at the start of the next piece. */
function overlapTokens(targetTokens: number): number {
  return Math.min(64, Math.floor(targetTokens * 0.15))
}

interface Atom {
  text: string
  /** separator placed before this atom when it follows another one */
  sep: string
  tokens: number
}

/**
 * Break text into atoms no bigger than `limit` tokens: lines first, then
 * sentences, then runs of words, and as a last resort raw character slices
 * (for text with no whitespace at all).
 */
function toAtoms(text: string, limit: number, sep: string): Atom[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const tokens = countTokens(trimmed)
  if (tokens <= limit) return [{ text: trimmed, sep, tokens }]

  const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length > 1) return lines.flatMap((l, i) => toAtoms(l, limit, i === 0 ? sep : '\n'))

  const sentences = trimmed.split(/(?<=[.!?\u0964\u0965])\s+/).filter(Boolean)
  if (sentences.length > 1) return sentences.flatMap((s, i) => toAtoms(s, limit, i === 0 ? sep : ' '))

  const words = trimmed.split(/\s+/).filter(Boolean)
  if (words.length > 1) {
    const out: Atom[] = []
    let current: string[] = []
    let currentTokens = 0
    for (const w of words) {
      const wt = countTokens(` ${w}`)
      if (current.length > 0 && currentTokens + wt > limit) {
        out.push({ text: current.join(' '), sep: out.length === 0 ? sep : ' ', tokens: currentTokens })
        current = []
        currentTokens = 0
      }
      // A single "word" longer than the limit is sliced on its own.
      if (wt > limit) {
        for (const a of toAtoms(w, limit, out.length === 0 && current.length === 0 ? sep : ' ')) out.push(a)
        continue
      }
      current.push(w)
      currentTokens += wt
    }
    if (current.length > 0) out.push({ text: current.join(' '), sep: out.length === 0 ? sep : ' ', tokens: currentTokens })
    return out
  }

  // No whitespace at all: slice by characters (about 3 chars per token).
  const out: Atom[] = []
  const step = Math.max(1, limit * 3)
  for (let i = 0; i < trimmed.length; i += step) {
    const slice = trimmed.slice(i, i + step)
    out.push({ text: slice, sep: i === 0 ? sep : '', tokens: countTokens(slice) })
  }
  return out
}

/**
 * Split one oversized block of prose into pieces of at most `limit` tokens.
 * Consecutive pieces share up to `overlap` tokens of trailing atoms.
 * Exported for tests.
 */
export function splitOversized(text: string, limit: number, overlap = 0): string[] {
  const atoms = toAtoms(text, limit, '')
  const pieces: string[] = []
  let current: Atom[] = []
  let currentTokens = 0
  const render = (as: Atom[]) => as.map((a, i) => (i === 0 ? a.text : a.sep + a.text)).join('')

  for (const atom of atoms) {
    if (current.length > 0 && currentTokens + atom.tokens > limit) {
      pieces.push(render(current))
      // carry a short tail into the next piece for context
      const tail: Atom[] = []
      let tailTokens = 0
      for (let i = current.length - 1; i >= 0; i--) {
        const a = current[i]!
        if (tailTokens + a.tokens > overlap || tailTokens + a.tokens + atom.tokens > limit) break
        tail.unshift(a)
        tailTokens += a.tokens
      }
      // never carry the whole previous piece, or nothing advances
      current = tail.length < current.length ? tail : []
      currentTokens = current === tail ? tailTokens : 0
    }
    current.push(atom)
    currentTokens += atom.tokens
  }
  if (current.length > 0) pieces.push(render(current))
  return pieces.filter((p) => p.trim().length > 0)
}

/**
 * Split a table or list too big for one embed call. Tables keep their header
 * and separator rows at the top of every piece so each chunk still reads as
 * a table; lists split between items. Exported for tests.
 */
export function splitAtomicBlock(block: { kind: string; text: string }, limit: number): string[] {
  const lines = block.text.split('\n')
  const header = block.kind === 'table' ? lines.slice(0, 2) : []
  const rows = block.kind === 'table' ? lines.slice(2) : lines
  const headerText = header.join('\n')
  const headerTokens = header.length ? countTokens(headerText) : 0
  const budget = Math.max(32, limit - headerTokens)

  const pieces: string[] = []
  let current: string[] = []
  let currentTokens = 0
  const push = () => {
    if (current.length === 0) return
    pieces.push(header.length ? `${headerText}\n${current.join('\n')}` : current.join('\n'))
    current = []
    currentTokens = 0
  }
  for (const row of rows) {
    const rt = countTokens(row)
    if (rt > budget) {
      push()
      for (const p of splitOversized(row, budget)) pieces.push(header.length ? `${headerText}\n${p}` : p)
      continue
    }
    if (current.length > 0 && currentTokens + rt > budget) push()
    current.push(row)
    currentTokens += rt
  }
  push()
  return pieces
}

// --- block parser -----------------------------------------------------------

function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    // heading
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      blocks.push({ kind: 'heading', level: h[1]!.length, text: h[2]!.trim() })
      i++
      continue
    }
    // table (GFM)
    if (isTableStart(lines, i)) {
      const start = i
      while (i < lines.length && lines[i]!.trim().startsWith('|')) i++
      blocks.push({ kind: 'table', text: lines.slice(start, i).join('\n') })
      continue
    }
    // list
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const start = i
      while (i < lines.length && (/^\s*([-*+]|\d+\.)\s+/.test(lines[i]!) || /^\s+\S/.test(lines[i]!))) i++
      blocks.push({ kind: 'list', text: lines.slice(start, i).join('\n') })
      continue
    }
    // blank line = separator
    if (line.trim() === '') {
      i++
      continue
    }
    // paragraph: consume until blank / heading / table / list
    const start = i
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,6})\s+/.test(lines[i]!) &&
      !isTableStart(lines, i) &&
      !/^\s*([-*+]|\d+\.)\s+/.test(lines[i]!)
    ) {
      i++
    }
    blocks.push({ kind: 'paragraph', text: lines.slice(start, i).join('\n') })
  }
  return blocks
}

function isTableStart(lines: string[], i: number): boolean {
  const a = lines[i]?.trim() ?? ''
  const b = lines[i + 1]?.trim() ?? ''
  return a.startsWith('|') && /^\|?\s*:?-+:?/.test(b)
}

function renderBlocks(blocks: Block[]): string {
  return blocks
    .map((b) => b.text.trim())
    .filter((t) => t.length > 0)
    .join('\n\n')
}
