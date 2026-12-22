'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { fetchAssetTranscript, missingTranscriptReason, parseVtt, joinSentences } = require('../src/utils/gumlet-transcript');
const quizService = require('../src/services/quizService');
const gumletTranscripts = require('../src/services/gumletTranscriptService');

const base = 'https://video.gumlet.io/workspace/asset/';
const wordFile = `${base}words.json?token=t`;
const MASTER = '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="hi.m3u8",GROUP-ID="subs",LANGUAGE="hi",NAME="Hindi",DEFAULT=NO\n'
  + '#EXT-X-MEDIA:TYPE=SUBTITLES,URI="en.m3u8",GROUP-ID="subs",LANGUAGE="en",NAME="English",DEFAULT=YES\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=900000,SUBTITLES="subs"\nvideo.m3u8\n';
const TRACK = '#EXTM3U\n#EXT-X-TARGETDURATION:9\n#EXTINF:9,\nen-1.vtt?token=a\n#EXTINF:9,\nen-2.vtt?token=b\n#EXT-X-ENDLIST\n';
const asset = output => ({ asset_id: 'x', status: 'ready', output: { playback_url: `${base}main.m3u8`, ...output } });

/** Answer Gumlet downloads from a map; anything else is a 403, as Gumlet does. */
function serve(t, files) {
  const asked = [];
  t.mock.method(axios, 'get', async url => {
    asked.push(url);
    if (files[url] instanceof Error) throw files[url];
    if (files[url] === undefined) throw Object.assign(new Error('Request failed with status code 403'), { isAxiosError: true, response: { status: 403 } });
    return { data: files[url] };
  });
  return asked;
}

test('uses the word-level transcript file when Gumlet wrote one', async t => {
  const asked = serve(t, { [wordFile]: { segments: [{ start: 65, text: ' Hare Krishna. ' }] } });
  assert.equal(await fetchAssetTranscript(asset({ transcription_word_level_timestamps: wordFile })), '[1:05] Hare Krishna.');
  assert.deepEqual(asked, [wordFile]);
});

test('builds the transcript from the default subtitle track when the file answers 403', async t => {
  serve(t, {
    [`${base}main.m3u8`]: MASTER,
    [`${base}en.m3u8`]: TRACK,
    [`${base}en-1.vtt?token=a`]: 'WEBVTT\r\n\r\n00:00:02.250 --> 00:00:03.969 align:center\r\nWelcome to the\r\n\r\n00:00:03.969 --> 00:00:05.780\r\n<c>Festivals &amp; Events</c> course.\r\n\r\n00:00:08.000 --> 00:00:10.000\r\nFamilies gather\r\n',
    [`${base}en-2.vtt?token=b`]: 'WEBVTT\n\n00:00:08.000 --> 00:00:10.000\nFamilies gather\n\n00:00:10.000 --> 00:00:11.000\nfor darshan.\n',
  });
  assert.equal(await fetchAssetTranscript(asset({ transcription_word_level_timestamps: wordFile })),
    '[0:02] Welcome to the Festivals & Events course.\n[0:08] Families gather for darshan.');
});

test('returns nothing when the asset has no subtitles, and reports other failures', async t => {
  serve(t, { [`${base}main.m3u8`]: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nvideo.m3u8\n' });
  assert.equal(await fetchAssetTranscript(asset({ transcription_word_level_timestamps: wordFile })), '');
  assert.equal(await fetchAssetTranscript({ status: 'processing' }), '');
  t.mock.restoreAll();
  serve(t, { [wordFile]: Object.assign(new Error('timeout'), { isAxiosError: true }) });
  await assert.rejects(fetchAssetTranscript(asset({ transcription_word_level_timestamps: wordFile })), /timeout/);
});

test('never follows a subtitle link that leaves Gumlet', async t => {
  serve(t, { [`${base}main.m3u8`]: MASTER.replace('en.m3u8', 'https://evil.example/en.m3u8') });
  await assert.rejects(fetchAssetTranscript(asset()), /Invalid Gumlet media URL/);
});

test('reads hour-long timings and splits very long speech without punctuation', () => {
  assert.deepEqual(parseVtt('WEBVTT\n\nNOTE made by Gumlet\n\n7\n01:02:03.500 --> 01:02:05.000\nHari bol\n\n02:03.500 --> 02:05.000\nshort form'),
    [{ start: 3723, text: 'Hari bol' }, { start: 123, text: 'short form' }]);
  const cues = Array.from({ length: 100 }, (_, i) => ({ start: i, text: 'word word' }));
  const sentences = joinSentences(cues);
  assert.ok(sentences.length > 1 && sentences.every(s => s.text.length < 320));
  assert.equal(sentences.map(s => s.text).join(' '), cues.map(c => c.text).join(' '));
});

test('says why there is no transcript', () => {
  const settings = generate_subtitles => ({ input: { transformations: { generate_subtitles } } });
  assert.match(missingTranscriptReason({ status: 'processing' }), /still processing/);
  assert.match(missingTranscriptReason({ status: 'ready', ...settings({ transcribe: true }), warning: [{ code: 'WRN_ASSET_SUBTITLE_GENERATION', message: 'Low quality audio.' }] }), /"Low quality audio\."/);
  assert.match(missingTranscriptReason({ status: 'ready', ...settings({ audio_language: 'en' }) }), /has not made subtitles/);
  assert.match(missingTranscriptReason({ status: 'ready' }), /was not asked/);
});

test('quizzes use a saved transcript before Gumlet subtitles', async t => {
  const fetched = t.mock.method(gumletTranscripts, 'fetchTranscriptText', async () => 'from Gumlet');
  const typed = 'Typed by an admin. '.repeat(10);
  assert.equal(await quizService.lessonTranscript(typed, 'id'), typed);
  assert.equal(fetched.mock.callCount(), 0);
  assert.equal(await quizService.lessonTranscript('short', 'id'), 'from Gumlet');
  fetched.mock.mockImplementation(async () => null);
  assert.equal(await quizService.lessonTranscript('short', 'id'), 'short');
  assert.equal(await quizService.lessonTranscript(null, 'id'), null);
});
