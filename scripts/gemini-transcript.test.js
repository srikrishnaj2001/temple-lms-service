'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const axios = require('axios');
const { Video, Audio, sequelize } = require('../models');
const gemini = require('../src/services/geminiTranscriptService');
const { fetchAndSave, transcriptForAdmin } = require('../src/services/gumletTranscriptService');
const { gumletGaveUp } = require('../src/utils/gumlet-transcript');

const KEY = 'secret-gemini-key';
const base = 'https://video.gumlet.io/workspace/asset/';
const PLAYLISTS = {
  [`${base}main.m3u8`]: '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=9,AUDIO="a"\nv.m3u8\n',
  [`${base}a.m3u8`]: '#EXTM3U\n#EXT-X-MAP:URI="a.mp4",BYTERANGE="9@0"\n#EXTINF:4,\n#EXT-X-BYTERANGE:5@9\na.mp4\n#EXTINF:4,\n#EXT-X-BYTERANGE:5@14\na.mp4\n#EXT-X-ENDLIST\n',
};
let next = 0;
const ready = extra => ({ asset_id: `asset${++next}`, status: 'ready', output: { playback_url: `${base}main.m3u8` }, ...extra });

/** Stand in for Gumlet and Gemini; returns the calls that were made. */
function serve(t, { answer = { finishReason: 'STOP', content: { parts: [{ text: 'Hare Krishna. '.repeat(20) }] } }, fail } = {}) {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = KEY;
  t.after(() => { if (previous === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous; });
  const calls = [];
  const stop = (url, status) => { throw Object.assign(new Error(`failed with ${KEY}`), { isAxiosError: true, config: { url }, response: { status, data: { error: { message: 'Quota reached' } } } }); };
  t.mock.method(axios, 'get', async (url, config) => {
    calls.push(`GET ${url}`);
    if (url.startsWith(base)) assert.equal(config.headers, undefined, 'the Gemini key must not go to Gumlet');
    if (fail?.test(url)) stop(url, 403);
    if (config.responseType === 'stream') return { headers: { 'content-length': '19' }, data: Readable.from(['x']) };
    return PLAYLISTS[url] ? { data: PLAYLISTS[url] } : { data: { name: 'files/1', state: 'ACTIVE' } };
  });
  t.mock.method(axios, 'post', async (url, body, config) => {
    calls.push(`POST ${url}`);
    if (fail?.test(url)) stop(url, 400);
    if (url.endsWith('/files')) return { headers: { 'x-goog-upload-url': 'https://upload.example/1' } };
    if (url === 'https://upload.example/1') { assert.equal(config.headers['Content-Length'], 19); return { data: { file: { name: 'files/1', uri: 'u', mimeType: 'audio/m4a', state: 'PROCESSING' } } }; }
    return { data: { candidates: [answer] } };
  });
  t.mock.method(axios, 'delete', async url => { calls.push(`DELETE ${url}`); });
  return calls;
}

test('sends the audio track to Gemini once and deletes it afterwards', async t => {
  const calls = serve(t);
  const asset = ready();
  const [first, second] = await Promise.all([gemini.transcribeAsset(asset), gemini.transcribeAsset(asset)]);
  assert.match(first, /^Hare Krishna\./);
  assert.equal(second, first);
  assert.equal(calls.filter(call => call.includes(':generateContent')).length, 1);
  assert.equal(calls.filter(call => call === `GET ${base}a.mp4`).length, 1);
  assert.match(calls.at(-1), /^DELETE .*files\/1$/);
});

test('no talking gives an empty transcript; a cut-off answer is an error', async t => {
  serve(t, { answer: { finishReason: 'STOP', content: { parts: [{ text: 'NO_SPEECH\n' }] } } });
  assert.equal(await gemini.transcribeAsset(ready()), '');
  t.mock.restoreAll();
  const calls = serve(t, { answer: { finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'Half a less' }] } } });
  const asset = ready();
  await assert.rejects(gemini.transcribeAsset(asset), /stopped before the end/);
  assert.match(calls.at(-1), /^DELETE/);
  await assert.rejects(gemini.transcribeAsset(asset), /stopped before the end/);
  assert.equal(calls.filter(call => call.includes(':generateContent')).length, 2, 'a failure must not be remembered');
});

test('errors name the service that failed and never contain the key', async t => {
  serve(t, { fail: /generateContent/ });
  await assert.rejects(gemini.transcribeAsset(ready()), error => /Quota reached/.test(error.message) && !error.message.includes(KEY) && !error.config);
  t.mock.restoreAll();
  serve(t, { fail: /a\.mp4/ });
  await assert.rejects(gemini.transcribeAsset(ready()), error => /downloaded from Gumlet \(403\)/.test(error.message) && !error.message.includes(KEY));
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(gemini.transcribeAsset(ready()), /GEMINI_API_KEY is not set/);
});

test('waits for Gumlet only while its subtitles can still come', () => {
  const asked = { input: { transformations: { generate_subtitles: { audio_language: 'en' } } } };
  const now = Date.now();
  assert.equal(gumletGaveUp({ status: 'processing' }), false);
  assert.equal(gumletGaveUp({ status: 'ready', ...asked, processed_at: now - 60000 }, now), false);
  assert.equal(gumletGaveUp({ status: 'ready', ...asked, processed_at: String(now - 20 * 60000) }, now), true);
  assert.equal(gumletGaveUp({ status: 'ready', ...asked, processed_at: now, warning: [{ code: 'WRN_ASSET_SUBTITLE_GENERATION' }] }, now), true);
  assert.equal(gumletGaveUp({ status: 'ready', processed_at: now }, now), true);
});

test('Get transcript: Gemini only after Gumlet, with a message for each outcome', async t => {
  serve(t);
  const asked = t.mock.method(gemini, 'transcribeAsset', async () => 'from Gemini');
  const words = { ...ready(), output: { transcription_word_level_timestamps: `${base}w.json` } };
  PLAYLISTS[`${base}w.json`] = { segments: [{ start: 0, text: 'from Gumlet' }] };
  assert.deepEqual([(await transcriptForAdmin(words)).source, asked.mock.callCount()], ['gumlet', 0]);
  assert.match((await transcriptForAdmin({ status: 'processing' })).message, /still processing/);
  assert.equal(asked.mock.callCount(), 0);
  const written = await transcriptForAdmin(ready());
  assert.deepEqual([written.transcript, written.source], ['from Gemini', 'gemini']);
  asked.mock.mockImplementation(async () => '');
  assert.match((await transcriptForAdmin(ready())).message, /only music or singing/);
  asked.mock.mockImplementation(async () => { throw new Error('Quota reached'); });
  assert.match((await transcriptForAdmin(ready())).message, /not asked.*Gemini could not write it either: Quota reached/);
  asked.mock.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 200, 'late')));
  const slow = await transcriptForAdmin(ready(), 20);
  assert.equal(slow.transcript, null);
  assert.match(slow.message, /Click Get transcript again/);
});

test('saving a video or audio lesson uses the backup, and keeps a typed transcript', async t => {
  serve(t);
  const id = '6b27d06f693355879e92acc0';
  const get = axios.get;
  const old = process.env.GUMLET_API_KEY;
  process.env.GUMLET_API_KEY = 'gumlet';
  t.after(() => { if (old === undefined) delete process.env.GUMLET_API_KEY; else process.env.GUMLET_API_KEY = old; });
  let asset = ready();
  t.mock.method(axios, 'get', async (url, config) => (url.includes('api.gumlet.com') ? { data: asset } : get(url, config)));
  const text = 'Written by Gemini. '.repeat(10);
  const asked = t.mock.method(gemini, 'transcribeAsset', async () => text);
  for (const [kind, Model, field] of [['video', Video, 'externalVideoId'], ['audio', Audio, 'externalAudioId']]) {
    // Stand in for the database only, so the model's own rules still run.
    const saved = [];
    t.mock.method(sequelize.getQueryInterface(), 'bulkUpdate', async (table, values) => { saved.push(values.transcript); return 1; });
    const find = t.mock.method(Model, 'findByPk', async () => ({ id: 1, [field]: id, transcript: null }));
    assert.equal(await fetchAndSave(kind, 1), 'saved');
    assert.deepEqual(saved, [text]);
    find.mock.mockImplementation(async () => ({ id: 1, [field]: id, transcript: 'Typed by hand. '.repeat(10) }));
    assert.equal(await fetchAndSave(kind, 1), 'skipped');
    assert.equal(saved.length, 1);
    find.mock.mockImplementation(async () => ({ id: 1, [field]: id, transcript: null }));
  }
  const before = asked.mock.callCount();
  asset = ready({ processed_at: Date.now(), input: { transformations: { generate_subtitles: { audio_language: 'en' } } } });
  assert.equal(await fetchAndSave('video', 1), 'unavailable', 'a fresh upload waits for Gumlet first');
  assert.equal(asked.mock.callCount(), before);
});
