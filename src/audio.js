'use strict';

// Audio primitives for the Twilio Media Streams pipeline.
// Twilio sends/expects G.711 μ-law, 8kHz, mono, in 20ms base64 frames.
// STT (Whisper) wants a WAV file; TTS returns linear PCM.
// Everything here is pure and unit-tested (see audio.test.js).

// ---- G.711 μ-law codec (standard algorithm) ----

const MULAW_BIAS = 0x84; // 132
const MULAW_CLIP = 32635;

function encodeMulawSample(sample) {
  let sign = 0;
  let pcm = sample | 0;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  if (pcm > MULAW_CLIP) pcm = MULAW_CLIP;
  pcm += MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function decodeMulawSample(byte) {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign ? -sample : sample;
}

// ---- Buffer conversions ----

// Int16 PCM samples -> μ-law bytes.
function pcmToMulaw(pcm) {
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) {
    out[i] = encodeMulawSample(pcm[i]);
  }
  return out;
}

// μ-law bytes -> Int16 PCM samples.
function mulawToPcm(buf) {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i += 1) {
    out[i] = decodeMulawSample(buf[i]);
  }
  return out;
}

// Twilio media payloads are base64-encoded μ-law frames.
function base64ToMulaw(base64) {
  return Buffer.from(base64, 'base64');
}

function mulawToBase64(buf) {
  return buf.toString('base64');
}

// Convenience: one Twilio media payload straight to PCM samples.
function frameToPcm(base64) {
  return mulawToPcm(base64ToMulaw(base64));
}

// ---- Linear resampling ----

// Resample an Int16Array between sample rates with linear interpolation.
function resampleLinear(pcm, fromRate, toRate) {
  if (fromRate === toRate) return Int16Array.from(pcm);
  const outLength = Math.round((pcm.length * toRate) / fromRate);
  const out = new Int16Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = pcm[idx];
    const b = idx + 1 < pcm.length ? pcm[idx + 1] : a;
    out[i] = Math.round(a + (b - a) * frac);
  }
  return out;
}

// ---- WAV encoding (PCM16, mono) ----

// Wrap Int16 PCM samples in a 44-byte RIFF/WAVE header for STT upload.
function encodeWav(pcm, sampleRate) {
  const dataSize = pcm.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < pcm.length; i += 1) {
    buf.writeInt16LE(pcm[i], 44 + i * 2);
  }
  return buf;
}

module.exports = {
  encodeMulawSample,
  decodeMulawSample,
  pcmToMulaw,
  mulawToPcm,
  base64ToMulaw,
  mulawToBase64,
  frameToPcm,
  resampleLinear,
  encodeWav,
};
