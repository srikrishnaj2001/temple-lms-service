'use strict';

const axios = require('axios');
const { Parser } = require('m3u8-parser');
const { gumletUrl } = require('./gumlet-assets');
const summaryService = require('../services/summaryService');

/**
 * The spoken words of a Gumlet asset, as plain "[m:ss] sentence" lines.
 *
 * Gumlet offers them in two places:
 *   1. a word-level transcript file, linked from the asset;
 *   2. the subtitle track in the asset's playback playlist.
 * The link in (1) is there on every processed asset, whether or not a file
 * was written, and answers 403 when there is none. Some assets have
 * subtitles but no such file, so the subtitle track is the fallback.
 */

const MAX_SENTENCE_CHARS = 300;
const SUBTITLE_WAIT_MS = 15 * 60000;
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ', '&lrm;': '', '&rlm;': '' };

const isMissing = error => [403, 404].includes(error.response?.status);

async function download(url) {
  const { data } = await axios.get(url, { timeout: 30000, maxRedirects: 0, maxContentLength: 10 * 1024 * 1024, responseType: 'text' });
  return data;
}

function parsePlaylist(text) {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

function parseVtt(vtt) {
  const cues = [];
  for (const block of vtt.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const timing = lines.findIndex(line => line.includes('-->'));
    const time = timing >= 0 && lines[timing].match(/(?:(\d+):)?(\d{2}):(\d{2})/);
    if (!time) continue;
    const text = lines.slice(timing + 1).join(' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&(?:amp|lt|gt|nbsp|lrm|rlm);/g, entity => ENTITIES[entity])
      .replace(/\s+/g, ' ').trim();
    if (text) cues.push({ start: Number(time[1] || 0) * 3600 + Number(time[2]) * 60 + Number(time[3]), text });
  }
  return cues;
}

/** Subtitle cues are cut to fit the screen; join them back into sentences. */
function joinSentences(cues) {
  const sentences = [];
  let open = null;
  let previous = null;
  for (const cue of cues) {
    // A cue that spans two playlist segments is listed in both.
    if (previous && previous.start === cue.start && previous.text === cue.text) continue;
    previous = cue;
    if (open) open.text += ` ${cue.text}`;
    else sentences.push(open = { ...cue });
    if (/[.?!।]["'”’)]*$/.test(open.text) || open.text.length >= MAX_SENTENCE_CHARS) open = null;
  }
  return sentences;
}

async function fromTranscriptFile(asset) {
  const url = asset?.output?.transcription_word_level_timestamps;
  if (!url) return '';
  try {
    return summaryService.convertTranscriptionToText(await summaryService.fetchTranscription(url));
  } catch (error) {
    if (isMissing(error)) return '';
    throw error;
  }
}

async function fromSubtitles(asset) {
  if (!asset?.output?.playback_url) return '';
  const playbackUrl = gumletUrl(asset.output.playback_url);
  const groups = parsePlaylist(await download(playbackUrl)).mediaGroups?.SUBTITLES || {};
  const tracks = Object.values(groups).flatMap(group => Object.values(group)).filter(track => track.uri);
  // The default track is the spoken language; the others are translations.
  const track = tracks.find(item => item.default) || tracks[0];
  if (!track) return '';
  const trackUrl = gumletUrl(track.uri, playbackUrl);
  const cues = [];
  for (const segment of parsePlaylist(await download(trackUrl)).segments || []) {
    cues.push(...parseVtt(await download(gumletUrl(segment.uri, trackUrl))));
  }
  return summaryService.convertTranscriptionToText({ segments: joinSentences(cues) });
}

/** Transcript text for an asset from the Gumlet API, or '' when it has none. */
async function fetchAssetTranscript(asset) {
  return (await fromTranscriptFile(asset)) || fromSubtitles(asset);
}

const subtitleWarning = asset => [].concat(asset.warning || []).find(item => /SUBTITLE/i.test(item?.code || ''));
const askedForSubtitles = asset => Boolean(asset.input?.transformations?.generate_subtitles);

/**
 * Whether waiting longer for Gumlet's subtitles is pointless: it reported a
 * problem, was never asked, or has had plenty of time since processing.
 */
function gumletGaveUp(asset, now = Date.now()) {
  if (asset.status !== 'ready') return false;
  if (subtitleWarning(asset) || !askedForSubtitles(asset)) return true;
  return now - Number(asset.processed_at || 0) > SUBTITLE_WAIT_MS;
}

/** Why an asset has no transcript, in words an admin can act on. */
function missingTranscriptReason(asset) {
  if (asset.status !== 'ready') return 'Gumlet is still processing this media. Try again in a few minutes.';
  const warning = subtitleWarning(asset);
  if (warning) return `Gumlet could not make subtitles for this media. Its reason: "${warning.message}" Type the transcript, or upload a copy with clearer sound.`;
  return askedForSubtitles(asset)
    ? 'Gumlet has not made subtitles for this media yet. Try again in a few minutes, or type the transcript.'
    : 'Gumlet was not asked to make subtitles for this media. Upload it again to get them, or type the transcript.';
}

module.exports = { fetchAssetTranscript, missingTranscriptReason, gumletGaveUp, parseVtt, joinSentences, download, parsePlaylist };
