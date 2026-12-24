'use strict';

// Speech-to-text via Groq Whisper (OpenAI-compatible endpoint).
// Input is a complete utterance as a WAV buffer; output is the transcript.

const ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MODEL = 'whisper-large-v3-turbo';

// transcribe(wavBuffer, { apiKey?, fetchImpl?, language? }) -> string
// apiKey defaults to process.env.GROQ_API_KEY.
// language is optional; when omitted Whisper auto-detects (ja/en both work).
async function transcribe(wavBuffer, opts = {}) {
  const apiKey = opts.apiKey || process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');
  const doFetch = opts.fetchImpl || fetch;

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'utterance.wav');
  form.append('model', MODEL);
  form.append('response_format', 'json');
  if (opts.language) form.append('language', opts.language);

  const res = await doFetch(ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Groq STT failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  return (json.text || '').trim();
}

module.exports = { transcribe, ENDPOINT, MODEL };
