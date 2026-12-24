'use strict';

// Conversation Relay transport for the Winter Morning Judge.
//
// Replaces the TwiML <Say>/<Gather> call flow (2026-12-17) with Twilio
// Conversation Relay, one of the hackathon's required technologies
// (see ../RULES_CHECKLIST.md item 3-1). Twilio now owns speech
// recognition and synthesis; this server only exchanges text with
// Twilio over a WebSocket:
//
//   Twilio -> server : setup / prompt / interrupt / dtmf / info / error
//   server -> Twilio : text (tokens to speak) / language (switch) / end
//
// Message shapes follow the official references:
//   https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
//   https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
//
// The conversation itself is unchanged: CallSession (session.js) still
// owns the flow (location confirmation -> judgment briefing ->
// follow-ups), judge.js still computes the numbers, and the LLM still
// only answers free-form follow-ups. This module is the parity layer
// for the old /respond + /reprompt endpoints:
//   - Language auto-detection and the DTMF menu still happen in
//     server.js before the Relay session starts; the chosen language
//     arrives in the setup message's customParameters (set in TwiML
//     with a <Parameter> child of <ConversationRelay>).
//   - The first-utterance language flip now also sends a Relay
//     "language" switch message so STT/TTS follow the session. Both
//     languages are pre-declared as <Language> children in the TwiML,
//     and the switch message still carries the full per-language
//     settings, as the docs require for a language switch.
//   - Relay sends no "caller stayed silent" event (the speechTimeout
//     timer only starts after the caller speaks), so the old Gather
//     no-input reprompts are re-created with a server-side silence
//     timer — the pattern Twilio's own docs recommend ("run your own
//     silence timer").
//
// Known limitation: the WebSocket handshake's X-Twilio-Signature is
// not validated, because that needs the account Auth Token, which the
// operator holds personally and this server never receives. The
// Media Streams version had the same limitation.

const { WebSocketServer, WebSocket } = require('ws');
const { CallSession, detectLang } = require('./session');

// Per-language Relay configuration. Voices use Relay's Amazon
// voice-id format ("<Name>-Neural", per the official voice guide).
// English keeps the old <Say> pick (Polly Joanna). Japanese cannot:
// Mizuki exists in Polly only as a Standard-engine voice, so
// "Mizuki-Neural" is an illegal combination — a live call on
// 2026-12-23 died on the first TTS cycle with Twilio error 64112
// ("Illegal language ja-jp and voice Mizuki-Neural", session ended
// before the greeting finished). Takumi is Polly's male ja-JP voice
// with a Neural variant and is confirmed working in Conversation
// Relay; the pre-Relay keypad menu still uses standard Polly.Mizuki
// via <Say>, which is valid there. Transcription stays on Google's
// telephony model, the same recognizer family the <Gather> flow used.
const LANG_CONFIG = {
  en: {
    code: 'en-US',
    ttsProvider: 'Amazon',
    voice: 'Joanna-Neural',
    transcriptionProvider: 'Google',
    speechModel: 'telephony',
  },
  ja: {
    code: 'ja-JP',
    ttsProvider: 'Amazon',
    voice: 'Takumi-Neural',
    transcriptionProvider: 'Google',
    speechModel: 'telephony',
  },
};

// Spoken strings that used to live in server.js' LANGS table (the
// conversation prompts themselves come from session.js).
const STRINGS = {
  en: {
    reprompt: "Sorry, I couldn't hear you. Please say that again.",
    noInputEnd: "I couldn't hear you well. Please feel free to call again.",
    errorRetry: 'Sorry, something went wrong. Please say that again.',
    goodbye: 'Thank you for calling. Have a great morning!',
    goodbyeRe: /\b(goodbye|bye|hang up|that'?s all|i'?m done)\b/i,
  },
  ja: {
    reprompt: 'すみません、聞き取れませんでした。もう一度お願いします。',
    noInputEnd: 'うまく聞き取れませんでした。お手数ですが、もう一度おかけ直しください。',
    errorRetry: 'すみません、うまくいきませんでした。もう一度お願いします。',
    goodbye: 'ありがとうございました。行ってらっしゃい。',
    goodbyeRe: /(さようなら|さよなら|バイバイ|もういいです|切ります|終わります)/,
  },
};

// The location question, re-asked when the language flips mid-call
// (same wording as the old server.js).
const LOCATION_QUESTION = {
  en: 'Are you in Sapporo? If you are in a different city, just tell me the city name.',
  ja: 'お住まいは札幌でいいですか？別の都市なら、都市名を教えてください。',
};

const DEFAULT_SILENCE_MS = 20000;
const MAX_REPROMPTS = 2;

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Rough TTS playback estimate, used only to keep the silence timer
// from firing while a long briefing is still being spoken, and to let
// the goodbye finish before the session ends. The silence timer starts
// when the text is SENT, so this estimate is the only thing standing
// between a long briefing and a premature "I couldn't hear you": it
// must over-estimate, never under-estimate. Rates are therefore set
// well below real Polly playback speed (~11 chars/sec for English,
// ~5 chars/sec for Japanese), the cap is high (120s), and a flat
// buffer covers synthesis/start latency. (Raised 2026-12-23 after the
// owner pointed out the old 45s cap let the timer fire mid-briefing.)
function estimateSpeakMs(text, lang) {
  const perSec = lang === 'ja' ? 5 : 11;
  return Math.min(120000, Math.ceil(((text || '').length / perSec) * 1000)) + 2500;
}

// The TwiML that hands a call to Conversation Relay. `lang` is the
// session language chosen by server.js ('en' | 'ja'); both languages
// are declared so a mid-call switch is always available.
function relayTwiml({ host, lang }) {
  const active = LANG_CONFIG[lang] || LANG_CONFIG.en;
  const languages = Object.values(LANG_CONFIG)
    .map(
      (c) =>
        `      <Language code="${c.code}" ttsProvider="${c.ttsProvider}" voice="${c.voice}" transcriptionProvider="${c.transcriptionProvider}" speechModel="${c.speechModel}"/>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${esc(host)}/relay" language="${active.code}" ttsProvider="${active.ttsProvider}" voice="${active.voice}" transcriptionProvider="${active.transcriptionProvider}" speechModel="${active.speechModel}" speechTimeout="auto" interruptible="any">
${languages}
      <Parameter name="lang" value="${lang === 'ja' ? 'ja' : 'en'}"/>
    </ConversationRelay>
  </Connect>
</Response>`;
}

// One Relay conversation (one WebSocket connection = one call).
// Transport and timing are injectable for tests:
//   opts.send           (obj) => void          — required
//   opts.createSession  () => CallSession-like — defaults to CallSession
//   opts.silenceMs      silence before a reprompt (default 20000)
//   opts.maxReprompts   reprompts before ending (default 2)
//   opts.estimateSpeakMs (text, lang) => ms    — playback estimate
//   opts.endBufferMs    grace after the goodbye before "end" (1000)
class RelayConversation {
  constructor(opts = {}) {
    if (typeof opts.send !== 'function') throw new Error('RelayConversation: opts.send is required');
    this.sendRaw = opts.send;
    this.createSession = opts.createSession || (() => new CallSession(opts.sessionDeps));
    this.silenceMs = opts.silenceMs ?? DEFAULT_SILENCE_MS;
    this.maxReprompts = opts.maxReprompts ?? MAX_REPROMPTS;
    this.estimateSpeakMs = opts.estimateSpeakMs || estimateSpeakMs;
    this.endBufferMs = opts.endBufferMs ?? 1000;
    this.session = null;
    this.lang = 'en';
    this.callSid = null;
    this.reprompts = 0;
    this.utterances = 0;
    this.langFlipped = false;
    this.timer = null;
    this.closed = false;
    this.chain = Promise.resolve();
  }

  send(obj) {
    if (this.closed) return;
    try {
      this.sendRaw(obj);
    } catch (err) {
      console.warn('[relay] send failed:', err.message);
    }
  }

  // Speak a complete reply as a single final text token.
  speak(text) {
    this.send({ type: 'text', token: text, last: true });
  }

  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  // (Re-)arm the silence timer. `extraMs` covers the playback time of
  // the text just sent, so the timer measures caller silence after
  // the agent has finished speaking, not from the send instant.
  armSilence(extraMs = 0) {
    this.clearTimer();
    if (this.closed || !this.session) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.enqueue(() => this.handleNoInput());
    }, this.silenceMs + extraMs);
    if (this.timer.unref) this.timer.unref();
  }

  endSession() {
    if (this.closed) return;
    this.send({ type: 'end' });
    this.close();
  }

  close() {
    this.closed = true;
    this.clearTimer();
  }

  // Serialize message handling: a prompt's reply (weather fetch, LLM)
  // must be spoken before the next prompt is processed.
  enqueue(fn) {
    this.chain = this.chain.then(fn).catch((err) => {
      console.warn('[relay] handler failed:', err.message);
    });
    return this.chain;
  }

  handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return this.chain;
    switch (msg.type) {
      case 'setup':
        return this.enqueue(() => this.handleSetup(msg));
      case 'prompt':
        return this.enqueue(() => this.handlePrompt(msg));
      case 'interrupt':
        // Relay itself stops the TTS playback; the caller's words
        // arrive next as a prompt. Just note it and stop counting
        // the caller as silent.
        console.log(
          `[relay] interrupt (${this.callSid}) heard="${msg.utteranceUntilInterrupt || ''}"`
        );
        this.clearTimer();
        return this.chain;
      case 'dtmf':
        console.log(`[relay] dtmf (${this.callSid}) digit=${msg.digit}`);
        return this.chain;
      case 'error':
        console.warn(`[relay] error (${this.callSid}): ${msg.description || ''}`);
        return this.chain;
      case 'info':
        console.log(`[relay] info (${this.callSid}): ${msg.name || ''}`);
        return this.chain;
      default:
        console.log(`[relay] ignoring message type=${msg.type}`);
        return this.chain;
    }
  }

  handleSetup(msg) {
    this.callSid = msg.callSid || null;
    const param = (msg.customParameters && msg.customParameters.lang) || '';
    this.lang = param === 'ja' ? 'ja' : 'en';
    this.session = this.createSession();
    const greeting = this.session.start(this.lang);
    console.log(
      `[call] start ${this.callSid} lang=${this.lang} via=relay From=${msg.from || '?'}`
    );
    this.speak(greeting);
    this.armSilence(this.estimateSpeakMs(greeting, this.lang));
  }

  // Switch the Relay session's STT/TTS language (full settings, as
  // the docs require) and the CallSession's reply language together.
  switchLanguage(lang) {
    const c = LANG_CONFIG[lang];
    this.send({
      type: 'language',
      ttsLanguage: c.code,
      transcriptionLanguage: c.code,
      ttsProvider: c.ttsProvider,
      voice: c.voice,
      transcriptionProvider: c.transcriptionProvider,
      speechModel: c.speechModel,
    });
    this.lang = lang;
    if (this.session) this.session.lang = lang;
    console.log(`[lang] relay switch -> ${c.code} (CallSid=${this.callSid})`);
  }

  // No caller input: the old /reprompt flow. Speak the reprompt, and
  // after maxReprompts close politely.
  async handleNoInput() {
    if (this.closed || !this.session) return;
    const S = STRINGS[this.lang];
    if (this.reprompts >= this.maxReprompts) {
      console.log(`[call] no-input end ${this.callSid}`);
      this.speak(S.noInputEnd);
      const wait = this.estimateSpeakMs(S.noInputEnd, this.lang) + this.endBufferMs;
      this.clearTimer();
      this.timer = setTimeout(() => this.endSession(), wait);
      if (this.timer.unref) this.timer.unref();
      return;
    }
    this.reprompts += 1;
    this.speak(S.reprompt);
    this.armSilence(this.estimateSpeakMs(S.reprompt, this.lang));
  }

  async handlePrompt(msg) {
    if (!this.session) {
      console.warn('[relay] prompt before setup; ignoring');
      return;
    }
    // Partial prompts (last=false) are not enabled in our TwiML, but
    // never act on an unfinished turn if one arrives anyway.
    if (msg.last === false) return;
    this.clearTimer();
    const text = (msg.voicePrompt || '').trim();
    console.log(`[stt] (${this.callSid}) "${text}"`);
    // Language unification, same rules as the old /respond endpoint:
    // the first exchange can still correct the session language. If
    // the first transcript arrives in the other language's script,
    // adopt that language on the spot. If the first utterance comes
    // back empty — the classic symptom of speaking Japanese into an
    // English recognizer — flip the language once and re-ask the
    // location question in the new language.
    if (text && this.utterances === 0) {
      const heard = detectLang(text);
      if (heard !== this.lang) {
        this.switchLanguage(heard);
        this.langFlipped = true;
      }
    }
    if (!text && this.utterances === 0 && !this.langFlipped) {
      const other = this.lang === 'en' ? 'ja' : 'en';
      this.switchLanguage(other);
      this.langFlipped = true;
      this.speak(LOCATION_QUESTION[other]);
      this.armSilence(this.estimateSpeakMs(LOCATION_QUESTION[other], other));
      return;
    }
    if (!text) {
      await this.handleNoInput();
      return;
    }
    this.utterances += 1;
    this.reprompts = 0;
    const S = STRINGS[this.lang];
    if (S.goodbyeRe.test(text)) {
      console.log(`[call] goodbye ${this.callSid}`);
      this.speak(S.goodbye);
      const wait = this.estimateSpeakMs(S.goodbye, this.lang) + this.endBufferMs;
      this.timer = setTimeout(() => this.endSession(), wait);
      if (this.timer.unref) this.timer.unref();
      return;
    }
    try {
      const reply = await this.session.handleUtterance(text);
      console.log(`[agent] (${this.callSid}) "${reply}"`);
      this.speak(reply);
      this.armSilence(this.estimateSpeakMs(reply, this.lang));
    } catch (err) {
      console.warn('[relay] respond failed:', err.message);
      this.speak(S.errorRetry);
      this.armSilence(this.estimateSpeakMs(S.errorRetry, this.lang));
    }
  }
}

// Attach the Relay WebSocket endpoint (/relay) to an HTTP server.
function attachRelay(server, opts = {}) {
  const wss = new WebSocketServer({ server, path: '/relay' });
  wss.on('connection', (ws) => {
    const convo = new RelayConversation({
      ...opts,
      send: (obj) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
      },
    });
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        console.warn('[relay] non-JSON message ignored');
        return;
      }
      convo.handleMessage(msg);
    });
    ws.on('close', () => convo.close());
    ws.on('error', (err) => console.warn('[relay] ws error:', err.message));
  });
  return wss;
}

module.exports = {
  LANG_CONFIG,
  STRINGS,
  LOCATION_QUESTION,
  estimateSpeakMs,
  relayTwiml,
  RelayConversation,
  attachRelay,
};
