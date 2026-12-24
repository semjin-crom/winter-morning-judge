'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  LANG_CONFIG,
  LOCATION_QUESTION,
  estimateSpeakMs,
  relayTwiml,
  RelayConversation,
} = require('./relay');

// Same fake weather as session.test.js: fresh_snow + 5cm with the
// default profile -> 14 min early -> departure 07:46.
const FAKE_WEATHER = { snowfallCm: 5, tempNowC: -4, tempMinC: -8, roadState: 'fresh_snow' };

const SESSION_DEPS = {
  llmChat: async () => 'LLM reply.',
  fetchWeather: async () => ({ ...FAKE_WEATHER }),
  geocodeCity: async () => null,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeConvo(opts = {}) {
  const sent = [];
  const convo = new RelayConversation({
    send: (obj) => sent.push(obj),
    sessionDeps: SESSION_DEPS,
    estimateSpeakMs: () => 0,
    endBufferMs: 0,
    ...opts,
  });
  return { convo, sent };
}

function setup(convo, lang = 'en') {
  return convo.handleMessage({
    type: 'setup',
    sessionId: 'VX00000000000000000000000000000000',
    callSid: 'CA00000000000000000000000000000000',
    from: '+15551234567',
    to: '+15398888054',
    customParameters: { lang },
  });
}

function prompt(convo, voicePrompt, extra = {}) {
  return convo.handleMessage({ type: 'prompt', voicePrompt, lang: 'en-US', last: true, ...extra });
}

test('relayTwiml (en): ConversationRelay with wss url, en-US config, both languages, lang parameter', () => {
  const xml = relayTwiml({ host: 'example.fly.dev', lang: 'en' });
  assert.ok(xml.includes('<ConversationRelay url="wss://example.fly.dev/relay"'));
  assert.ok(xml.includes('language="en-US"'));
  assert.ok(xml.includes('ttsProvider="Amazon"'));
  assert.ok(xml.includes('voice="Joanna-Neural"'));
  assert.ok(xml.includes('transcriptionProvider="Google"'));
  assert.ok(xml.includes('<Language code="en-US"'));
  assert.ok(xml.includes('<Language code="ja-JP"'));
  assert.ok(xml.includes('voice="Takumi-Neural"'));
  assert.ok(xml.includes('<Parameter name="lang" value="en"/>'));
});

test('relayTwiml (ja): ja-JP is the active language', () => {
  const xml = relayTwiml({ host: 'example.fly.dev', lang: 'ja' });
  assert.ok(xml.includes('language="ja-JP"'));
  assert.ok(xml.includes('voice="Takumi-Neural"'));
  assert.ok(xml.includes('<Parameter name="lang" value="ja"/>'));
});

test('LANG_CONFIG: Joanna-Neural (en) / Takumi-Neural (ja; Mizuki has no Neural variant)', () => {
  assert.equal(LANG_CONFIG.en.voice, 'Joanna-Neural');
  assert.equal(LANG_CONFIG.ja.voice, 'Takumi-Neural');
});

test('estimateSpeakMs: Japanese is budgeted slower per char, and capped', () => {
  assert.ok(estimateSpeakMs('あ'.repeat(70), 'ja') > estimateSpeakMs('a'.repeat(70), 'en'));
  assert.equal(estimateSpeakMs('a'.repeat(100000), 'en'), 122500);
});

test('setup: greets in the language from customParameters (en)', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'text');
  assert.equal(sent[0].last, true);
  assert.ok(sent[0].token.includes('this is the Winter Morning Judge'));
  assert.ok(sent[0].token.includes('are you in Sapporo'));
  convo.close();
});

test('setup (ja): greets in Japanese', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'ja');
  assert.ok(sent[0].token.includes('冬の朝ジャッジです'));
  assert.ok(sent[0].token.includes('札幌でいいですか'));
  convo.close();
});

test('prompt "Yes": location confirmed, briefing spoken (same flow as <Gather>)', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  await prompt(convo, 'Yes');
  const last = sent[sent.length - 1];
  assert.equal(last.type, 'text');
  assert.ok(last.token.includes('For Sapporo this morning'));
  assert.ok(last.token.includes('07:46'));
  convo.close();
});

test('prompt (ja) "はい": Japanese briefing', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'ja');
  await prompt(convo, 'はい');
  const last = sent[sent.length - 1];
  assert.ok(last.token.includes('札幌の今朝の判定は'));
  assert.ok(last.token.includes('07:46'));
  convo.close();
});

test('partial prompt (last=false) is ignored', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  const before = sent.length;
  await prompt(convo, 'Ye', { last: false });
  assert.equal(sent.length, before);
  convo.close();
});

test('first utterance in the other script: language switch message, then reply in that language', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  await prompt(convo, 'はい');
  // sent: [greeting, language-switch, briefing]
  assert.equal(sent[1].type, 'language');
  assert.equal(sent[1].ttsLanguage, 'ja-JP');
  assert.equal(sent[1].transcriptionLanguage, 'ja-JP');
  assert.equal(sent[1].voice, 'Takumi-Neural');
  assert.ok(sent[2].token.includes('札幌の今朝の判定は'));
  assert.equal(convo.lang, 'ja');
  convo.close();
});

test('empty first utterance: flips language once and re-asks the location question', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  await prompt(convo, '');
  assert.equal(sent[1].type, 'language');
  assert.equal(sent[1].ttsLanguage, 'ja-JP');
  assert.equal(sent[2].type, 'text');
  assert.equal(sent[2].token, LOCATION_QUESTION.ja);
  assert.equal(convo.langFlipped, true);
  convo.close();
});

test('goodbye: goodbye token is spoken, then the session ends', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  await prompt(convo, 'Yes');
  await prompt(convo, 'goodbye');
  const goodbye = sent[sent.length - 1];
  assert.equal(goodbye.type, 'text');
  assert.ok(goodbye.token.includes('Thank you for calling'));
  await sleep(30);
  assert.equal(sent[sent.length - 1].type, 'end');
  assert.equal(convo.closed, true);
});

test('goodbye (ja): the short form さよなら also ends the session', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'ja');
  await prompt(convo, 'はい');
  await prompt(convo, 'さよなら');
  const goodbye = sent[sent.length - 1];
  assert.equal(goodbye.type, 'text');
  assert.ok(goodbye.token.includes('ありがとうございました'));
  await sleep(30);
  assert.equal(sent[sent.length - 1].type, 'end');
  assert.equal(convo.closed, true);
});

test('silence: reprompts up to the max, then a polite end (server-side timer)', async () => {
  const { convo, sent } = makeConvo({ silenceMs: 40 });
  await setup(convo, 'en');
  await sleep(300);
  const tokens = sent.filter((m) => m.type === 'text').map((m) => m.token);
  assert.equal(tokens.length, 4); // greeting + 2 reprompts + no-input ending
  assert.ok(tokens[1].includes("couldn't hear you"));
  assert.ok(tokens[2].includes("couldn't hear you"));
  assert.ok(tokens[3].includes('feel free to call again'));
  assert.equal(sent[sent.length - 1].type, 'end');
});

test('interrupt / dtmf / error / info messages do not crash or speak', async () => {
  const { convo, sent } = makeConvo();
  await setup(convo, 'en');
  const before = sent.length;
  await convo.handleMessage({ type: 'interrupt', utteranceUntilInterrupt: 'Ye', durationUntilInterruptMs: 100 });
  await convo.handleMessage({ type: 'dtmf', digit: '1' });
  await convo.handleMessage({ type: 'error', description: 'test error' });
  await convo.handleMessage({ type: 'info', name: 'configUpdated' });
  assert.equal(sent.length, before);
  convo.close();
});
