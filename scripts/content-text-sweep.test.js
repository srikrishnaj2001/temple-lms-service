'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../models');
const transcripts = require('../src/services/gumletTranscriptService');
const pdfExtract = require('../src/services/pdfExtractService');
const { runContentTextSweep, resetContentTextSweep } = require('../src/services/contentTextSweep');

/** Stub the three "what is missing" queries and the three fetchers. */
function stub(t, missing, outcomes) {
  const calls = [];
  const originals = { query: sequelize.query, fetch: transcripts.fetchAndSave, extract: pdfExtract.extractAndSave };
  sequelize.query = async sql => (sql.includes('FROM videos') ? missing.videos : sql.includes('FROM audios') ? missing.audios : missing.pdfs);
  transcripts.fetchAndSave = async (kind, id) => { calls.push(`${kind}:${id}`); return outcome(outcomes, `${kind}:${id}`); };
  pdfExtract.extractAndSave = async id => { calls.push(`pdf:${id}`); return outcome(outcomes, `pdf:${id}`); };
  t.after(() => { sequelize.query = originals.query; transcripts.fetchAndSave = originals.fetch; pdfExtract.extractAndSave = originals.extract; resetContentTextSweep(); });
  return calls;
}
function outcome(outcomes, key) {
  const value = outcomes[key] ?? 'unavailable';
  if (value instanceof Error) throw value;
  return value;
}

test('fetches missing video, audio and PDF text and reports what it saved', async t => {
  resetContentTextSweep();
  const calls = stub(t,
    { videos: [{ id: 1 }], audios: [{ id: 2 }], pdfs: [{ id: 3, url: 'https://cdn.example/a.pdf' }] },
    { 'video:1': 'saved', 'audio:2': 'unavailable', 'pdf:3': new Error('Invalid PDF structure') });
  const stats = await runContentTextSweep();
  assert.deepEqual(calls, ['video:1', 'audio:2', 'pdf:3']);
  assert.deepEqual({ checked: stats.checked, saved: stats.saved, errors: stats.errors }, { checked: 3, saved: 1, errors: 1 });
});

test('items that came back empty back off instead of being retried every tick', async t => {
  resetContentTextSweep();
  const calls = stub(t, { videos: [{ id: 7 }], audios: [], pdfs: [] }, {});
  await runContentTextSweep();
  await runContentTextSweep();
  assert.deepEqual(calls, ['video:7'], 'second sweep should skip the item while it backs off');
});

test('checks at most a batch of each kind per tick', async t => {
  resetContentTextSweep();
  const videos = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
  const calls = stub(t, { videos, audios: [{ id: 99 }], pdfs: [] }, {});
  const stats = await runContentTextSweep();
  assert.equal(calls.filter(c => c.startsWith('video:')).length, 10);
  assert.ok(calls.includes('audio:99'), 'a long video backlog must not starve audio');
  assert.equal(stats.missing, 26);
});
