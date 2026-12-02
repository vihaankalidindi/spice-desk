const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pcmWave, readCachedDuration, storeVoice } = require('./voice.cjs');

const DEFAULT_VOICE = { id: 'nPczCjzI2devNBz1zQrb', model: 'eleven_multilingual_v2', speed: 1, stability: 0.42 };
const VOICE_ID = /^[a-zA-Z0-9_-]{1,100}$/u;
const VOICE_MODEL = /^eleven_[a-z0-9_]{1,75}$/u;
const SAMPLE_RATE = 24000;
const ROOT = 'https://api.elevenlabs.io';

function cleanSpeech(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim();
}

async function request(endpoint, key, { body, signal, scope }) {
  if (!key) throw new Error('Add your ElevenLabs API key in Settings.');
  const timeout = AbortSignal.timeout(body ? 120000 : 20000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetch(ROOT + endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { 'xi-api-key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: combined,
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(timeout.aborted ? 'ElevenLabs took too long to respond. Try again.' : 'Could not reach ElevenLabs. Check your connection or choose the offline voice in Settings.');
  }
  const payload = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (response.ok && payload) return payload;
  if (response.status === 401 || response.status === 403) {
    const code = payload?.detail?.status;
    if (code === 'quota_exceeded') throw new Error('The ElevenLabs account is out of credits. Choose the offline voice in Settings to continue.');
    throw new Error('ElevenLabs rejected the key. Check the key and its ' + scope + ' permission in ElevenLabs.');
  }
  if (response.status === 402) throw new Error('This ElevenLabs request needs more credits or a different plan. Check your account or select the offline voice.');
  if (response.status === 429) throw new Error('ElevenLabs is rate-limiting this key. Wait briefly and try again.');
  if (response.status === 400 || response.status === 404 || response.status === 422) {
    throw new Error('ElevenLabs could not use the selected voice, model, or settings. Check them in Settings.');
  }
  throw new Error('ElevenLabs could not complete the request. Try again.');
}

async function listElevenLabsVoices(key, signal) {
  const voices = [];
  let token = '';
  for (let page = 0; page < 3; page += 1) {
    const search = new URLSearchParams({ page_size: '100' });
    if (token) search.set('next_page_token', token);
    const response = await request('/v2/voices?' + search, key, { signal, scope: 'Voices Read' });
    for (const { voice_id: id, name } of Array.isArray(response.voices) ? response.voices : []) {
      if (typeof id === 'string' && VOICE_ID.test(id) && typeof name === 'string' && name.trim()) {
        voices.push({ id, name: name.trim().slice(0, 120) });
      }
    }
    const next = response.has_more && response.next_page_token;
    token = typeof next === 'string' && next !== token && next.length < 1024 ? next : '';
    if (!token) break;
  }
  return [...new Map(voices.map(voice => [voice.id, voice])).values()];
}

function wordTimings(alignment, text, duration) {
  const characters = alignment?.characters;
  if (!Array.isArray(characters) || characters.join('') !== text) return null;
  const starts = alignment.character_start_times_seconds;
  const ends = alignment.character_end_times_seconds;
  if (starts?.length !== characters.length || ends?.length !== characters.length) return null;
  const words = [];
  let token = '';
  let start;
  const finish = end => {
    if (/[\p{L}\p{N}]/u.test(token)) words.push({ start, end });
    token = '';
  };
  for (let index = 0; index < characters.length; index += 1) {
    if (/\s/u.test(characters[index])) {
      if (token) finish(ends[index - 1]);
    } else {
      if (!token) start = starts[index];
      token += characters[index];
    }
  }
  if (token) finish(ends.at(-1));
  return words.length && words.every(({ start: begin, end }, index) =>
    Number.isFinite(begin) && Number.isFinite(end) && begin >= 0 && end > begin && end <= duration + 0.04 &&
    (index === 0 || begin >= words[index - 1].end - 0.001)) ? words : null;
}

function createElevenLabsVoice({ key, voice, cachePath, align }) {
  let queue = Promise.resolve();
  async function generate({ text, previousText, nextText, signal }) {
    signal?.throwIfAborted();
    const speech = cleanSpeech(text);
    if (!speech || speech.length > 1800) throw new Error('Split this narration into shorter lines for ElevenLabs.');
    const v3 = voice.model === 'eleven_v3';
    const body = {
      text: speech,
      model_id: voice.model,
      voice_settings: {
        speed: voice.speed,
        stability: v3 ? Math.round(voice.stability * 2) / 2 : voice.stability,
        ...(v3 ? {} : { similarity_boost: 0.75 }),
      },
      ...(v3 ? {} : {
        ...(previousText ? { previous_text: cleanSpeech(previousText).slice(-280) } : {}),
        ...(nextText ? { next_text: cleanSpeech(nextText).slice(0, 280) } : {}),
      }),
    };
    const hash = createHash('sha256').update(JSON.stringify(['elevenlabs-pcm-v1', voice.id, body])).digest('hex');
    const wav = path.join(cachePath, hash + '.wav');
    const timing = path.join(cachePath, hash + '.json');
    const cached = await readCachedDuration(wav);
    if (cached) {
      const words = await fs.readFile(timing, 'utf8').then(JSON.parse).catch(() => null);
      signal?.throwIfAborted();
      return { path: wav, duration: cached, timings: Array.isArray(words) ? words : null };
    }
    const data = await request('/v1/text-to-speech/' + voice.id + '/with-timestamps?output_format=pcm_24000',
      key, { body, signal, scope: 'Text to Speech' });
    const pcm = typeof data.audio_base64 === 'string' && /^[A-Za-z0-9+/]+={0,2}$/u.test(data.audio_base64)
      ? Buffer.from(data.audio_base64, 'base64') : null;
    if (!pcm?.length || pcm.length % 2 || pcm.length > SAMPLE_RATE * 2 * 180) {
      throw new Error('ElevenLabs returned unreadable narration audio. Try another voice or model.');
    }
    const duration = pcm.length / 2 / SAMPLE_RATE;
    const timings = wordTimings(data.alignment ?? data.normalized_alignment, speech, duration);
    await fs.mkdir(cachePath, { recursive: true });
    await storeVoice(timing, JSON.stringify(timings), signal);
    await storeVoice(wav, pcmWave(pcm, SAMPLE_RATE), signal);
    return { path: wav, duration, timings };
  }
  return {
    continuousSpeech: true,
    align,
    synthesize(options) {
      const result = queue.then(() => generate(options));
      queue = result.catch(() => {});
      return result;
    },
  };
}

module.exports = { createElevenLabsVoice, DEFAULT_VOICE, listElevenLabsVoices, VOICE_ID, VOICE_MODEL };
