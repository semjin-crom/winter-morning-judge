'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CallSession, cleanCityName, extractCityChange } = require('./session');

// fresh_snow + 5cm with the default profile (8 walking minutes):
// walk extra ceil(8 * 0.5) = 4, shoveling 10 -> 14 min early -> 07:46.
const FAKE_WEATHER = { snowfallCm: 5, tempNowC: -4, tempMinC: -8, roadState: 'fresh_snow' };

function makeSession() {
  return new CallSession({
    llmChat: async () => 'LLM reply.',
    fetchWeather: async () => ({ ...FAKE_WEATHER }),
    geocodeCity: async (name) => {
      if (/chicago|シカゴ/i.test(name)) {
        return {
          latitude: 41.85,
          longitude: -87.65,
          name: 'Chicago',
          country: 'United States',
          timezone: 'America/Chicago',
        };
      }
      return null;
    },
  });
}

test('start: greets and asks for location confirmation (Sapporo default)', () => {
  const s = makeSession();
  const greeting = s.start();
  assert.ok(greeting.includes('札幌でいいですか'));
  assert.equal(s.state, 'awaiting_location');
  const en = makeSession().start('en');
  assert.ok(en.includes('are you in Sapporo'));
});

test('location answer "yes": judges for Sapporo and briefs with the city name', async () => {
  const s = makeSession();
  s.start();
  const reply = await s.handleUtterance('はい');
  assert.equal(s.state, 'active');
  assert.equal(s.location.name, 'Sapporo');
  assert.ok(reply.includes('札幌の今朝の判定は'));
  assert.ok(reply.includes('07:46'));
});

test('location answer with a city name: geocodes and briefs for that city (EN)', async () => {
  const s = makeSession();
  s.start('en');
  const reply = await s.handleUtterance('Chicago');
  assert.equal(s.state, 'active');
  assert.equal(s.location.name, 'Chicago');
  assert.equal(s.location.timezone, 'America/Chicago');
  assert.ok(reply.includes('For Chicago this morning'));
  assert.ok(reply.includes('07:46'));
});

test('major Japanese city (JA answer): resolves from the built-in table, no geocoding', async () => {
  const s = makeSession(); // the geocode stub only knows Chicago
  s.start();
  const reply = await s.handleUtterance('大阪');
  assert.equal(s.state, 'active');
  assert.equal(s.location.name, 'Osaka');
  assert.equal(s.location.latitude, 34.6937);
  assert.ok(reply.includes('大阪の今朝の判定は'));
});

test('major Japanese city (romaji answer in EN session): table hit, English briefing', async () => {
  const s = makeSession();
  s.start('en');
  const reply = await s.handleUtterance('Tokyo');
  assert.equal(s.state, 'active');
  assert.equal(s.location.name, 'Tokyo');
  assert.ok(reply.includes('For Tokyo this morning'));
});

test('mid-call change to a major city (JA): re-judges from the table', async () => {
  const s = makeSession();
  s.start();
  await s.handleUtterance('はい');
  const reply = await s.handleUtterance('福岡に変えて');
  assert.equal(s.location.name, 'Fukuoka');
  assert.ok(reply.includes('福岡の今朝の判定は'));
});

test('North-American major (EN answer): table hit with its own timezone', async () => {
  const s = makeSession(); // the geocode stub returns null for Toronto
  s.start('en');
  const reply = await s.handleUtterance('Toronto');
  assert.equal(s.state, 'active');
  assert.equal(s.location.name, 'Toronto');
  assert.equal(s.location.timezone, 'America/Toronto');
  assert.ok(reply.includes('For Toronto this morning'));
});

test('location answer with an unknown city: asks again, stays awaiting', async () => {
  const s = makeSession();
  s.start('en');
  const reply = await s.handleUtterance('Atlantis');
  assert.equal(s.state, 'awaiting_location');
  assert.ok(reply.includes('could not find'));
});

test('mid-call location change (JA): re-judges for the new city', async () => {
  const s = makeSession();
  s.start();
  await s.handleUtterance('はい');
  const reply = await s.handleUtterance('シカゴに変えて');
  assert.equal(s.location.name, 'Chicago');
  assert.equal(s.location.latitude, 41.8781); // built-in table, not the geocoder
  assert.ok(reply.includes('シカゴの今朝の判定は'));
});

test('mid-call change without a city: asks which city, next answer applies', async () => {
  const s = makeSession();
  s.start();
  await s.handleUtterance('はい');
  const ask = await s.handleUtterance('別の都市にして');
  assert.ok(ask.includes('どの都市'));
  assert.equal(s.state, 'awaiting_location');
  const reply = await s.handleUtterance('シカゴです');
  assert.equal(s.location.name, 'Chicago');
  assert.equal(s.state, 'active');
});

test('car switch still works after the location is set', async () => {
  const s = makeSession();
  s.start();
  await s.handleUtterance('はい');
  const reply = await s.handleUtterance('車で');
  // car: 15 congestion + 10 clearing + 10 shoveling = 35 min early
  assert.ok(reply.includes('車に切り替えて再判定しました'));
  assert.ok(reply.includes('07:25'));
});

test('ordinary follow-up goes to the LLM', async () => {
  const s = makeSession();
  s.start();
  await s.handleUtterance('はい');
  const reply = await s.handleUtterance('なぜ早いの？');
  assert.equal(reply, 'LLM reply.');
});

test('cleanCityName strips request phrasing', () => {
  assert.equal(cleanCityName('シカゴに変えて'), 'シカゴ');
  assert.equal(cleanCityName('シカゴです'), 'シカゴ');
  assert.equal(cleanCityName('in Chicago'), 'Chicago');
  assert.equal(cleanCityName('Chicago'), 'Chicago');
});

test('extractCityChange: v1 heuristic cases', () => {
  assert.deepEqual(extractCityChange('都市をシカゴに変えて'), { city: 'シカゴ' });
  assert.deepEqual(extractCityChange('シカゴに変えて'), { city: 'シカゴ' });
  assert.deepEqual(extractCityChange('別の都市にして'), { ask: true });
  assert.deepEqual(extractCityChange('change to Chicago'), { city: 'Chicago' });
  assert.equal(extractCityChange('なぜ10分早いの？'), null);
  assert.equal(extractCityChange('Will it snow in December?'), null);
  assert.equal(extractCityChange('車で行きたい'), null);
});
