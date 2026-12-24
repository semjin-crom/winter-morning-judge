'use strict';

// Thin wrapper over Gemini generateContent for conversation replies.
// The caller (session.js) owns the system prompt, the conversation
// history, and the grounding text (judge results + weather). This module
// only shapes the request and extracts the reply text.

// Model history: gemini-2.5-flash was retired for new users — a live
// call on 2026-12-23 hit HTTP 404 ("no longer available to new users")
// on every follow-up question, silently degrading them all to the
// canned fallback. The API error itself named the replacement below.
const MODEL = 'gemini-3.5-flash-lite';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

// chat({ system, grounding, history, userText, apiKey?, fetchImpl? }) -> string
// history: [{ role: 'user' | 'assistant', text }] in chronological order.
async function chat({ system, grounding, history = [], userText, apiKey, fetchImpl }) {
  const key = apiKey || process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set');
  const doFetch = fetchImpl || fetch;

  const systemText = grounding ? `${system}\n\n${grounding}` : system;
  const contents = history.map((h) => ({
    role: h.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: h.text }],
  }));
  contents.push({ role: 'user', parts: [{ text: userText }] });

  const res = await doFetch(ENDPOINT, {
    method: 'POST',
    // Hard timeout: on a hang the caller falls back to a canned reply
    // instead of stalling the phone call (see session.js).
    signal: AbortSignal.timeout(10000),
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini LLM failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  const parts =
    json.candidates && json.candidates[0] && json.candidates[0].content
      ? json.candidates[0].content.parts || []
      : [];
  return parts
    .map((p) => p.text || '')
    .join('')
    .trim();
}

module.exports = { chat, ENDPOINT, MODEL };
