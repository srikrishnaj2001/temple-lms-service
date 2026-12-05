import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_INPUT_TOKENS } from '../embeddings/gemini.js'
import { chunkDocument, splitAtomicBlock, splitOversized } from './chunker.js'
import { countTokens } from './tokens.js'

const maxAtomic = MAX_INPUT_TOKENS - 128

/** A transcript the way Gumlet text is stored: one line per segment, no blank lines. */
function transcript(lines: number): string {
  return Array.from(
    { length: lines },
    (_, i) => `[${Math.floor(i / 6)}:${String((i * 10) % 60).padStart(2, '0')}] Line ${i}: welcome the visitors at the gate, offer water and explain the darshan timings kindly.`,
  ).join('\n')
}

test('a long single-paragraph transcript is split instead of throwing', () => {
  const text = `Title\n\n${transcript(400)}`
  assert.ok(countTokens(text) > maxAtomic, 'fixture must exceed the embed cap')
  const chunks = chunkDocument({ id: 'video:1:content:1', title: 'Long video', text })
  assert.ok(chunks.length > 5)
  for (const c of chunks) assert.ok(c.tokens <= maxAtomic, `chunk ${c.chunkId} is ${c.tokens} tokens`)
  // nothing is lost: every transcript line appears in some chunk
  for (const n of [0, 137, 399]) assert.ok(chunks.some((c) => c.text.includes(`Line ${n}:`)), `line ${n} missing`)
  // ordinals stay contiguous and ids unique
  assert.deepEqual(chunks.map((c) => c.ordinal), chunks.map((_, i) => i))
  assert.equal(new Set(chunks.map((c) => c.chunkId)).size, chunks.length)
})

test('pieces of one split paragraph overlap a little', () => {
  const pieces = splitOversized(transcript(120), 200, 40)
  assert.ok(pieces.length > 2)
  for (let i = 1; i < pieces.length; i++) {
    const prevLast = pieces[i - 1]!.split('\n').at(-1)!
    assert.ok(pieces[i]!.startsWith(prevLast), `piece ${i} does not repeat the previous tail`)
  }
  for (const p of pieces) assert.ok(countTokens(p) <= 200 + 5)
})

test('PDF text with no line breaks splits on sentences, then words', () => {
  const sentence = 'The guest coordinator greets each visitor and explains the temple etiquette with patience. '
  const pdf = sentence.repeat(300)
  const pieces = splitOversized(pdf, 300)
  assert.ok(pieces.length > 3)
  for (const p of pieces) assert.ok(countTokens(p) <= 305)
  const noSpaces = 'x'.repeat(20000)
  for (const p of splitOversized(noSpaces, 300)) assert.ok(countTokens(p) <= maxAtomic)
})

test('an oversized table keeps its header in every piece', () => {
  const header = '| Seva | Time |\n|---|---|'
  const rows = Array.from({ length: 600 }, (_, i) => `| Seva number ${i} at the main altar | ${i % 24}:00 |`).join('\n')
  const pieces = splitAtomicBlock({ kind: 'table', text: `${header}\n${rows}` }, 400)
  assert.ok(pieces.length > 3)
  for (const p of pieces) {
    assert.ok(p.startsWith(header))
    assert.ok(countTokens(p) <= 420)
  }
  const chunks = chunkDocument({ id: 't', title: 't', text: `# Schedule\n\n${header}\n${rows}` })
  for (const c of chunks) assert.ok(c.tokens <= maxAtomic)
})

test('short documents chunk exactly as before', () => {
  const text = '# Welcome\n\nFirst paragraph.\n\nSecond paragraph.\n\n- item one\n- item two'
  const chunks = chunkDocument({ id: 'd', title: 'd', text })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]!.text, 'First paragraph.\n\nSecond paragraph.\n\n- item one\n- item two')
  assert.deepEqual(chunks[0]!.headingTrail, ['Welcome'])
})
