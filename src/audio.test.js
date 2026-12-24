'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  encodeMulawSample,
  decodeMulawSample,
  pcmToMulaw,
  mulawToPcm,
  base64ToMulaw,
  mulawToBase64,
  frameToPcm,
  resampleLinear,
  encodeWav,
} = require('./audio');

test('mu-law: silence round-trips to 0', () => {
  assert.equal(decodeMulawSample(encodeMulawSample(0)), 0);
});

test('mu-law: round-trip stays within quantization error', () => {
  const values = [0, 100, -100, 1000, -1000, 5000, -12000, 20000, -30000, 32635, -32635];
  for (const v of values) {
    const back = decodeMulawSample(encodeMulawSample(v));
    const tolerance = Math.max(64, Math.abs(v) * 0.08);
    assert.ok(
      Math.abs(back - v) <= tolerance,
      `value ${v}: round-trip gave ${back} (tolerance ${tolerance})`
    );
  }
});

test('mu-law: buffer round-trip preserves length and approximate values', () => {
  const pcm = new Int16Array([0, 2000, -2000, 16000, -16000]);
  const back = mulawToPcm(pcmToMulaw(pcm));
  assert.equal(back.length, pcm.length);
  for (let i = 0; i < pcm.length; i += 1) {
    assert.ok(Math.abs(back[i] - pcm[i]) <= Math.max(64, Math.abs(pcm[i]) * 0.08));
  }
});

test('base64 frame conversion round-trips', () => {
  const pcm = new Int16Array([0, 3000, -3000, 9000]);
  const b64 = mulawToBase64(pcmToMulaw(pcm));
  assert.deepEqual(base64ToMulaw(b64), pcmToMulaw(pcm));
  const back = frameToPcm(b64);
  assert.equal(back.length, pcm.length);
  assert.equal(back[0], 0);
});

test('resample: 24kHz -> 8kHz shrinks to one third', () => {
  const input = new Int16Array(24000).fill(1000);
  const out = resampleLinear(input, 24000, 8000);
  assert.equal(out.length, 8000);
  assert.equal(out[0], 1000);
  assert.equal(out[7999], 1000);
});

test('resample: same rate is an identity copy', () => {
  const input = new Int16Array([1, -2, 3, -4, 5]);
  const out = resampleLinear(input, 8000, 8000);
  assert.deepEqual(Array.from(out), Array.from(input));
});

test('resample: 8kHz -> 16kHz doubles length and interpolates', () => {
  const input = new Int16Array([0, 1000]);
  const out = resampleLinear(input, 8000, 16000);
  assert.equal(out.length, 4);
  assert.equal(out[0], 0);
  assert.equal(out[1], 500);
  assert.equal(out[2], 1000);
});

test('WAV: header fields and payload are correct', () => {
  const pcm = new Int16Array(160);
  pcm[0] = 12345;
  pcm[159] = -12345;
  const wav = encodeWav(pcm, 8000);
  assert.equal(wav.length, 44 + 320);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 8000); // sample rate
  assert.equal(wav.readUInt16LE(34), 16); // bits per sample
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 320); // data size
  assert.equal(wav.readInt16LE(44), 12345);
  assert.equal(wav.readInt16LE(44 + 159 * 2), -12345);
});
