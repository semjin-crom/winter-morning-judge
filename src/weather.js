'use strict';

// Weather for the Winter Morning Judge, from Open-Meteo (no API key).
// Locations are variable: any { latitude, longitude, timezone } works,
// and city names are resolved through the Open-Meteo Geocoding API.
// Sapporo remains the default location.
//
// parseOpenMeteo / parseGeocode are separated from the fetches so they
// can be unit-tested against fixtures and the fetch can be swapped.

const { inferRoadState } = require('./judge');

const SAPPORO = {
  latitude: 43.0618,
  longitude: 141.3545,
  timezone: 'Asia/Tokyo',
  name: 'Sapporo',
};

function buildUrl({ latitude, longitude, timezone }) {
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    hourly: 'temperature_2m,snowfall',
    current: 'temperature_2m',
    // Passing the location's timezone makes Open-Meteo return hourly
    // arrays in that location's local time, starting at local 00:00.
    timezone: timezone || 'UTC',
    forecast_days: '1',
  });
  return `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
}

// Parse an Open-Meteo forecast response into the judge's weather inputs.
// - snowfallCm: total hourly snowfall from local 00:00 today up to the
//   current hour (Open-Meteo snowfall is already in cm). Because the
//   request carries the location's timezone, the hourly array starts at
//   that location's local midnight, so summing indices 0..current is
//   exactly "local date" accounting even across timezones.
// - tempNowC: temperature at the current hour.
// - tempMinC: minimum hourly temperature from local 00:00 to now.
// The current hour is located via json.current.time, which Open-Meteo
// guarantees matches one of the hourly.time entries.
function parseOpenMeteo(json) {
  const times = json && json.hourly && json.hourly.time;
  const temps = json && json.hourly && json.hourly.temperature_2m;
  const snows = json && json.hourly && json.hourly.snowfall;
  if (!Array.isArray(times) || !Array.isArray(temps) || !Array.isArray(snows)) {
    throw new Error('Open-Meteo response is missing hourly arrays');
  }

  let idx = times.length - 1;
  if (json.current && typeof json.current.time === 'string') {
    const found = times.indexOf(json.current.time);
    if (found >= 0) idx = found;
  }

  let snowfallCm = 0;
  let tempMinC = Infinity;
  for (let i = 0; i <= idx; i += 1) {
    snowfallCm += snows[i] || 0;
    if (typeof temps[i] === 'number' && temps[i] < tempMinC) tempMinC = temps[i];
  }
  const tempNowC =
    json.current && typeof json.current.temperature_2m === 'number'
      ? json.current.temperature_2m
      : temps[idx];

  const weather = {
    snowfallCm: Math.round(snowfallCm * 10) / 10,
    tempNowC,
    tempMinC: tempMinC === Infinity ? tempNowC : tempMinC,
  };
  weather.roadState = inferRoadState(weather);
  return weather;
}

// Fetch weather for an arbitrary location { latitude, longitude, timezone }.
// fetchImpl is injectable for tests.
async function fetchWeather(location, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const { latitude, longitude, timezone } = location || SAPPORO;
  const res = await doFetch(buildUrl({ latitude, longitude, timezone }));
  if (!res.ok) throw new Error(`Open-Meteo request failed: HTTP ${res.status}`);
  return parseOpenMeteo(await res.json());
}

// Default location shortcut (Sapporo), kept for backward compatibility.
async function fetchSapporoWeather(fetchImpl) {
  return fetchWeather(SAPPORO, fetchImpl);
}

// Original name from the first implementation; alias of fetchSapporoWeather.
const getWeather = fetchSapporoWeather;

// ---- Geocoding (city name -> coordinates) ----

function buildGeocodeUrl(name, language = 'en') {
  const params = new URLSearchParams({
    name,
    count: '1',
    language,
    format: 'json',
  });
  return `https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`;
}

// Parse a Geocoding API response. Returns
// { latitude, longitude, name, country, timezone } or null when the
// city was not found.
function parseGeocode(json) {
  const results = json && json.results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const r = results[0];
  return {
    latitude: r.latitude,
    longitude: r.longitude,
    name: r.name,
    country: r.country,
    timezone: r.timezone,
  };
}

// Resolve a city name to its top geocoding match, or null.
// The English index does not match Japanese spellings (シカゴ, 大阪),
// so when the 'en' lookup finds nothing we retry with language=ja.
// The retry costs one extra free API call and only happens on a miss.
async function geocodeCity(name, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  for (const language of ['en', 'ja']) {
    const res = await doFetch(buildGeocodeUrl(name, language));
    if (!res.ok) throw new Error(`Open-Meteo geocoding failed: HTTP ${res.status}`);
    const geo = parseGeocode(await res.json());
    if (geo) return geo;
  }
  return null;
}

module.exports = {
  SAPPORO,
  LAT: SAPPORO.latitude,
  LON: SAPPORO.longitude,
  buildUrl,
  parseOpenMeteo,
  fetchWeather,
  fetchSapporoWeather,
  getWeather,
  buildGeocodeUrl,
  parseGeocode,
  geocodeCity,
};
