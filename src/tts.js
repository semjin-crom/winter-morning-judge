'use strict';

// Text-to-speech via Gemini TTS (AI Studio).
// Returns a Buffer of μ-law 8kHz audio ready to stream back to Twilio:
// Gemini returns base64 PCM (24kHz / 16bit / mono), which we resample
// to 8kHz and μ-law encode here.

const { mulawToPcm, resampleLinear, pcmToMulaw } = require('./audio');

const MODEL = 'gemini-2.5-flash-preview-tts';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const DEFAULT_VOICE = 'Kore';
const SOURCE_RATE = 24000; // Gemini TTS PCM output rate
const TARGET_RATE = 8000; // Twilio Media Streams rate

// synthesize(text, { apiKey?, fetchImpl?, voice? }) -> Buffer (μ-law 8kHz)
async function synthesize(text, opts = {}) {
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const doFetch = opts.fetchImpl || fetch;
  const voice = opts.voice || DEFAULT_VOICE;

  const res = await doFetch(ENDPOINT, {
    method: 'POST',
    // Hard timeout: a hung TTS request must surface as an error, not as
    // a silent call (observed 2026-12-17: ~18s synthesis, caller heard
    // nothing and hung up before any audio was sent).
    signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: voice },
          },
        },
      },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini TTS failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  const parts =
    json.candidates && json.candidates[0] && json.candidates[0].content
      ? json.candidates[0].content.parts || []
      : [];
  const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);
  if (!audioPart) throw new Error('Gemini TTS response contained no audio part');

  const pcm24 = Buffer.from(audioPart.inlineData.data, 'base64');
  const samples = new Int16Array(
    pcm24.buffer,
    pcm24.byteOffset,
    Math.floor(pcm24.length / 2)
  );
  const samples8 = resampleLinear(samples, SOURCE_RATE, TARGET_RATE);
  return pcmToMulaw(samples8);
}

// Re-exported for callers that need raw PCM handling.
module.exports = { synthesize, ENDPOINT, MODEL, DEFAULT_VOICE, mulawToPcm };
