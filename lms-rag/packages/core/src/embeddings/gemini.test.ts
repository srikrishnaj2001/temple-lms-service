import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planBatches } from './gemini.js'

const items = (sizes: number[]) => sizes.map((tokens, i) => ({ i, tokens }))

test('batches respect both the item cap and the token budget', () => {
  // 90 chunks of ~420 tokens = 37,800 tokens: one request used to exceed the free 30k/min cap
  const batches = planBatches(items(Array(90).fill(420)), 100, 24000)
  assert.equal(batches.length, 2)
  for (const b of batches) assert.ok(b.reduce((s, x) => s + x.tokens, 0) <= 24000)
  assert.deepEqual(batches.flat().map((x) => x.i), items(Array(90).fill(420)).map((x) => x.i))
})

test('no token budget keeps the old 100-item batches', () => {
  const batches = planBatches(items(Array(250).fill(500)), 100, 0)
  assert.deepEqual(batches.map((b) => b.length), [100, 100, 50])
})
