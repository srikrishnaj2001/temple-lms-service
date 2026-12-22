'use strict';

const axios = require('axios');
const { gumletUrl, selectAudioStream } = require('../utils/gumlet-assets');
const { download, parsePlaylist } = require('../utils/gumlet-transcript');
const summaryService = require('./summaryService');

/**
 * Backup transcripts: when Gumlet made no subtitles for a video or audio
 * lesson, Gemini writes the transcript from the asset's audio track.
 *
 * The audio is streamed from Gumlet to Gemini's Files API (which takes up to
 * 2 GB), so a long recording is never held in memory, and is deleted from
 * Gemini as soon as the transcript is back.
 */

const BASE_URL = 'https://generativelanguage.googleapis.com';
const NO_SPEECH = 'NO_SPEECH';
const MAX_REMEMBERED = 50;
// Songs are left out: a transcript of kirtan lyrics would turn into an
// invented "lesson" once it is summarised or quizzed on.
const PROMPT = `Transcribe everything people say in this recording, in order.
- Write each language in its own usual script; write English speech in English letters.
- Keep Sanskrit and temple terms in their usual English spelling when they are spoken inside English.
- Leave out songs, kirtan, hymns and other singing, even when you know the words.
- Do not summarise, translate, or add headings, speaker names, time marks or descriptions of sounds.
- Split the text into short paragraphs.
- If nobody talks in the recording, and there is only music or singing, reply with exactly ${NO_SPEECH}.`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const headers = () => ({ 'x-goog-api-key': process.env.GEMINI_API_KEY });

/** The single file that holds an asset's audio track. */
async function audioFileUrl(asset) {
  const playbackUrl = gumletUrl(asset.output.playback_url);
  const master = await download(playbackUrl);
  // An audio-only asset may play directly, without a list of renditions.
  const direct = parsePlaylist(master).segments?.length > 0;
  const trackUrl = direct ? playbackUrl : selectAudioStream(master, playbackUrl);
  const { segments } = parsePlaylist(direct ? master : await download(trackUrl));
  const files = [...new Set((segments || []).map(segment => gumletUrl(segment.uri, trackUrl)))];
  if (files.length !== 1) throw new Error('This media does not have a single audio file to transcribe.');
  return files[0];
}

async function uploadToGemini(url) {
  const source = await axios.get(url, { responseType: 'stream', timeout: 30000, maxRedirects: 0 });
  const size = Number(source.headers['content-length']);
  if (!size) { source.data.destroy(); throw new Error('Gumlet did not send the size of the audio.'); }
  try {
    const started = await axios.post(`${BASE_URL}/upload/v1beta/files`, { file: { display_name: 'lesson-audio' } }, {
      headers: { ...headers(), 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': size, 'X-Goog-Upload-Header-Content-Type': 'audio/m4a' },
      timeout: 30000,
    });
    const { data } = await axios.post(started.headers['x-goog-upload-url'], source.data, {
      headers: { 'Content-Length': size, 'Content-Type': 'application/octet-stream', 'X-Goog-Upload-Offset': 0, 'X-Goog-Upload-Command': 'upload, finalize' },
      timeout: 10 * 60000, maxBodyLength: Infinity, maxRedirects: 0,
    });
    return data.file;
  } catch (error) {
    source.data.destroy();
    throw error;
  }
}

async function waitUntilReady(file) {
  let current = file;
  for (let waited = 0; current.state === 'PROCESSING' && waited < 120; waited++) {
    await sleep(1000);
    current = (await axios.get(`${BASE_URL}/v1beta/${file.name}`, { headers: headers(), timeout: 30000 })).data;
  }
  if (current.state !== 'ACTIVE') throw new Error('Gemini could not read the audio.');
}

async function askGemini(file) {
  const body = {
    contents: [{ parts: [{ file_data: { mime_type: file.mimeType, file_uri: file.uri } }, { text: PROMPT }] }],
    generationConfig: { temperature: 0 },
  };
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await axios.post(`${BASE_URL}/v1beta/models/${summaryService.model}:generateContent`, body, { headers: headers(), timeout: 10 * 60000 });
      const answer = data.candidates?.[0];
      // Anything but STOP is a cut-off or refused answer; never save part of a lesson.
      if (answer?.finishReason !== 'STOP') throw new Error(`Gemini stopped before the end (${answer?.finishReason || data.promptFeedback?.blockReason || 'no answer'}).`);
      return (answer.content?.parts || []).filter(part => !part.thought).map(part => part.text || '').join('').trim();
    } catch (error) {
      if (attempt >= 3 || ![429, 500, 502, 503].includes(error.response?.status)) throw error;
      await sleep(3000 * 2 ** attempt);
    }
  }
}

async function transcribe(asset) {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set on the server.');
  let file;
  try {
    file = await uploadToGemini(await audioFileUrl(asset));
    await waitUntilReady(file);
    const text = await askGemini(file);
    return text === NO_SPEECH ? '' : text;
  } catch (error) {
    // Axios errors carry the API key in their headers; pass on only a message.
    const fromGumlet = error.isAxiosError && !error.config?.url?.startsWith(BASE_URL);
    throw new Error(fromGumlet
      ? `the audio could not be downloaded from Gumlet (${error.response?.status || 'network error'}).`
      : summaryService.describeError(error).message);
  } finally {
    // Gemini deletes uploads after 48 hours anyway, so a failure here is harmless.
    if (file?.name) await axios.delete(`${BASE_URL}/v1beta/${file.name}`, { headers: headers(), timeout: 15000 }).catch(() => {});
  }
}

// Work in progress and recent results, so a second click, or the background
// sweep, joins or reuses a transcription instead of paying for another one.
// processed_at changes when a video is replaced or reprocessed in Gumlet.
const remembered = new Map();

/**
 * Transcript of a ready Gumlet asset, written by Gemini. '' when nobody
 * speaks in it. Throws an Error with a readable message on failure.
 */
function transcribeAsset(asset) {
  const key = `${asset.asset_id}:${asset.processed_at || ''}`;
  if (!remembered.has(key)) {
    const work = transcribe(asset);
    remembered.set(key, work);
    work.catch(() => remembered.delete(key));
    if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
  }
  return remembered.get(key);
}

module.exports = { transcribeAsset };
