'use strict';

// Winter Morning Judge — phone server (Conversation Relay version).
//   POST /voice -> auto-detect the language from the caller's number
//                  (+81 -> Japanese, +1 -> English) and hand the call
//                  to Conversation Relay in that language; when the
//                  number is anonymous or from another country, fall
//                  back to a bilingual keypad select: "For English,
//                  press 1 / 日本語は2"
//   POST /menu  -> second (final) play of the keypad menu
//   POST /lang  -> keypad branch: hand the call to Conversation
//                  Relay in the chosen language
//   WS   /relay -> the Conversation Relay session (see relay.js)
//   GET  /health
//
// The judges of this hackathon are not Japanese speakers, so the call
// opens bilingually and defaults to English when no key is pressed;
// the product's home user picks Japanese with "2". session.js is
// bilingual throughout (greetings, judgments, LLM prompts).
//
// Speech recognition and synthesis are Twilio's (Conversation Relay,
// Amazon Polly voices): the call path never waits on an external
// TTS/STT service. The judgment itself is deterministic (judge.js);
// the LLM only answers free-form follow-ups, and the session degrades
// to a canned reply when the LLM is unavailable or too slow.
//
// History: v1 used Media Streams + Groq STT + Gemini TTS. A live call
// test on 2026-12-17 measured Gemini TTS synthesis at 18s, degrading
// to >60s timeouts — the caller heard 27s of silence and hung up — so
// v2 switched to Twilio-native <Say>/<Gather input="speech">. That
// kept the call working but used none of the hackathon's required
// technologies (RULES_CHECKLIST.md item 3-1), so on 2026-12-21 the
// conversation moved to Conversation Relay: /voice and /lang now
// return <Connect><ConversationRelay>, and relay.js runs the same
// CallSession flow over the Relay WebSocket.

const express = require('express');
const { relayTwiml, attachRelay } = require('./relay');

const PORT = process.env.PORT || 8080;

// Voices for the pre-Relay keypad menu (<Say> voice names).
const MENU = {
  en: { voice: 'Polly.Joanna', stt: 'en-US' },
  ja: { voice: 'Polly.Mizuki', stt: 'ja-JP' },
};

if (!process.env.GEMINI_API_KEY) {
  console.warn('[config] GEMINI_API_KEY is not set: LLM follow-ups disabled (fallback replies)');
}

const app = express();
app.use(express.urlencoded({ extended: false }));

app.get('/health', (_req, res) => res.json({ ok: true }));

// Public host for the wss:// Relay URL (Fly sets PUBLIC_HOST; locally
// the Host header is the fallback).
function publicHost(req) {
  return process.env.PUBLIC_HOST || req.headers.host;
}

function sendRelay(res, req, lang, via) {
  console.log(`[call] -> relay lang=${lang} via=${via} From=${req.body.From || '?'}`);
  res.type('text/xml').send(relayTwiml({ host: publicHost(req), lang }));
}

// Bilingual keypad menu. The timeout is generous (15s): on a phone,
// opening the keypad mid-call takes a few seconds, and an 8s timeout
// let the menu expire before the owner's "2" arrived in the first
// live test (the session then defaulted to English). When the final
// menu also times out, /lang defaults to English.
function twimlMenu(isFinal) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="dtmf" numDigits="1" timeout="15" action="/lang" method="POST">
    <Say voice="${MENU.en.voice}" language="en-US">Good morning! This is the Winter Morning Judge. For English, press 1.</Say>
    <Say voice="${MENU.ja.voice}" language="ja-JP">日本語をご希望の場合は、2を押してください。</Say>
  </Gather>
  <Redirect method="POST">${isFinal ? '/lang' : '/menu'}</Redirect>
</Response>`;
}

app.post('/voice', (req, res) => {
  // Language auto-detection from the caller's number: Japanese
  // numbers get Japanese, US/Canada numbers get English, and anything
  // else (anonymous caller ID, other countries) falls back to the
  // bilingual keypad select. Judges calling from +1 numbers and the
  // owner calling from +81 both skip the menu entirely.
  const from = (req.body.From || '').trim();
  if (from.startsWith('+81')) return sendRelay(res, req, 'ja', 'auto-from');
  if (from.startsWith('+1')) return sendRelay(res, req, 'en', 'auto-from');
  console.log(`[call] language select for From=${from || '(empty)'}`);
  res.type('text/xml').send(twimlMenu(false));
});

// Second (final) play of the keypad menu after a timeout.
app.post('/menu', (_req, res) => {
  res.type('text/xml').send(twimlMenu(true));
});

app.post('/lang', (req, res) => {
  const digits = (req.body.Digits || '').trim();
  console.log(`[lang] Digits="${digits}" CallSid=${req.body.CallSid || '?'}`);
  const lang = digits === '2' ? 'ja' : 'en';
  sendRelay(res, req, lang, 'dtmf');
});

const server = app.listen(PORT, () => {
  console.log(`winter-morning-judge-phone listening on :${PORT}`);
});
attachRelay(server);
