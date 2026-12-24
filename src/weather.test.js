'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseOpenMeteo,
  parseGeocode,
  fetchWeather,
  fetchSapporoWeather,
  geocodeCity,
} = require('./weather');

function makeFixture({ date = '2026-12-04', currentTime, currentTemp, temps, snows }) {
  const time = Array.from(
    { length: 24 },
    (_, i) => `${date}T${String(i).padStart(2, '0')}:00`
  );
  return {
    hourly: { time, temperature_2m: temps, snowfall: snows },
    current: { time: currentTime, temperature_2m: currentTemp },
  };
}

test('parseOpenMeteo: sums snowfall from midnight to the current hour only', () => {
  const temps = [0, -2, -4, -6, -7, -6, -5, -4, -3, -2, -1, 0, 0, 0, 0, -12, 0, 0, 0, 0, 0, 0, 0, 0];
  const snows = new Array(24).fill(0.3);
  const json = makeFixture({
    currentTime: '2026-12-04T09:00',
    currentTemp: -2,
    temps,
    snows,
  });
  const w = parseOpenMeteo(json);
  assert.equal(w.snowfallCm, 3.0); // 10 hours x 0.3cm, hours after 09:00 excluded
  assert.equal(w.tempNowC, -2);
  assert.equal(w.tempMinC, -7); // the -12 at 15:00 is after "now" and excluded
  assert.equal(w.roadState, 'fresh_snow');
});

test('parseOpenMeteo: local-date cut holds for a timezone-shifted (Chicago) fixture', () => {
  // Hourly arrays are in the location's local time (America/Chicago).
  // Snow after the current local hour belongs to "later today" and the
  // cold snap at 20:00 local must not leak into this morning's minimum.
  const temps = [-1, -2, -2, -1, 0, 1, 2, 3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, -20, 5, 5, 5];
  const snows = [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5];
  const json = makeFixture({
    currentTime: '2026-12-04T07:00',
    currentTemp: 3,
    temps,
    snows,
  });
  const w = parseOpenMeteo(json);
  assert.equal(w.snowfallCm, 4.0); // 8 local hours x 0.5cm
  assert.equal(w.tempNowC, 3);
  assert.equal(w.tempMinC, -2);
  assert.equal(w.roadState, 'fresh_snow');
});

test('parseOpenMeteo: dry morning with no snow', () => {
  const temps = new Array(24).fill(5);
  const snows = new Array(24).fill(0);
  const json = makeFixture({
    currentTime: '2026-12-04T06:00',
    currentTemp: 5,
    temps,
    snows,
  });
  const w = parseOpenMeteo(json);
  assert.equal(w.snowfallCm, 0);
  assert.equal(w.roadState, 'dry');
});

test('parseGeocode: extracts the top result', () => {
  const json = {
    results: [
      {
        id: 4887398,
        name: 'Chicago',
        latitude: 41.85003,
        longitude: -87.65005,
        country: 'United States',
        timezone: 'America/Chicago',
        admin1: 'Illinois',
      },
    ],
  };
  assert.deepEqual(parseGeocode(json), {
    latitude: 41.85003,
    longitude: -87.65005,
    name: 'Chicago',
    country: 'United States',
    timezone: 'America/Chicago',
  });
});

test('parseGeocode: no results yields null', () => {
  assert.equal(parseGeocode({ results: [] }), null);
  assert.equal(parseGeocode({}), null);
  assert.equal(parseGeocode(null), null);
});

function fakeFetchReturning(json, captured) {
  return async (url) => {
    captured.url = url;
    return { ok: true, json: async () => json };
  };
}

test('fetchWeather: passes coordinates and timezone to Open-Meteo', async () => {
  const temps = new Array(24).fill(0);
  const snows = new Array(24).fill(0);
  const json = makeFixture({
    currentTime: '2026-12-04T07:00',
    currentTemp: 0,
    temps,
    snows,
  });
  const captured = {};
  const w = await fetchWeather(
    { latitude: 41.85, longitude: -87.65, timezone: 'America/Chicago' },
    fakeFetchReturning(json, captured)
  );
  assert.ok(captured.url.includes('latitude=41.85'));
  assert.ok(captured.url.includes('longitude=-87.65'));
  assert.ok(captured.url.includes('timezone=America%2FChicago'));
  assert.equal(w.snowfallCm, 0);
});

test('fetchSapporoWeather: uses the Sapporo defaults', async () => {
  const temps = new Array(24).fill(-5);
  const snows = new Array(24).fill(0);
  const json = makeFixture({
    currentTime: '2026-12-04T07:00',
    currentTemp: -5,
    temps,
    snows,
  });
  const captured = {};
  await fetchSapporoWeather(fakeFetchReturning(json, captured));
  assert.ok(captured.url.includes('latitude=43.0618'));
  assert.ok(captured.url.includes('timezone=Asia%2FTokyo'));
});

test('geocodeCity: falls back to language=ja when the English index misses', async () => {
  const seenLanguages = [];
  const fakeFetch = async (url) => {
    const lang = new URL(url).searchParams.get('language');
    seenLanguages.push(lang);
    if (lang === 'ja') {
      return {
        ok: true,
        json: async () => ({
          results: [
            {
              name: 'シカゴ',
              latitude: 41.85003,
              longitude: -87.65005,
              country: 'アメリカ合衆国',
              timezone: 'America/Chicago',
            },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({}) };
  };
  const geo = await geocodeCity('シカゴ', fakeFetch);
  assert.deepEqual(seenLanguages, ['en', 'ja']);
  assert.equal(geo.timezone, 'America/Chicago');
  assert.equal(geo.latitude, 41.85003);
});

test('geocodeCity: resolves via the Geocoding API shape', async () => {
  const captured = {};
  const geo = await geocodeCity(
    'Chicago',
    fakeFetchReturning(
      {
        results: [
          {
            name: 'Chicago',
            latitude: 41.85003,
            longitude: -87.65005,
            country: 'United States',
            timezone: 'America/Chicago',
          },
        ],
      },
      captured
    )
  );
  assert.ok(captured.url.startsWith('https://geocoding-api.open-meteo.com/v1/search'));
  assert.ok(captured.url.includes('name=Chicago'));
  assert.equal(geo.name, 'Chicago');
  assert.equal(geo.timezone, 'America/Chicago');
});
