'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { judge, shovelingFor, inferRoadState } = require('./judge');

const commute = [
  { type: 'walk', minutes: 3 },
  { type: 'transit', minutes: 20 },
  { type: 'walk', minutes: 5 },
];

test('packed snow: 8 walking minutes at 1.8x adds 7 minutes (ceil)', () => {
  const r = judge({
    baseDeparture: '08:00',
    segments: commute,
    roadState: 'packed_snow',
    snowfallCm: 0,
  });
  assert.equal(r.breakdown.walkExtraMinutes, 7);
  assert.equal(r.departureTime, '07:53');
  assert.equal(r.shoes, 'ice_grip_boots');
});

test('dry road: no extra time, regular shoes', () => {
  const r = judge({
    baseDeparture: '08:00',
    segments: commute,
    roadState: 'dry',
    snowfallCm: 0,
  });
  assert.equal(r.totalExtraMinutes, 0);
  assert.equal(r.departureTime, '08:00');
  assert.equal(r.shoes, 'regular_shoes');
});

test('fresh snow 5cm: shoveling 10 min and anti-slip boots', () => {
  const r = judge({
    baseDeparture: '08:00',
    segments: commute,
    roadState: 'fresh_snow',
    snowfallCm: 5,
  });
  assert.equal(r.shoveling.minutes, 10);
  // walk extra: ceil(8 * 0.5) = 4; total = 4 + 10 = 14
  assert.equal(r.totalExtraMinutes, 14);
  assert.equal(r.departureTime, '07:46');
  assert.equal(r.shoes, 'anti_slip_boots');
});

test('transit delay is added on top', () => {
  const delayed = [
    { type: 'walk', minutes: 3 },
    { type: 'transit', minutes: 20, delayMinutes: 12 },
    { type: 'walk', minutes: 5 },
  ];
  const r = judge({
    baseDeparture: '08:00',
    segments: delayed,
    roadState: 'icy',
    snowfallCm: 0,
  });
  // walk extra: ceil(8 * 1.0) = 8; total = 8 + 12 = 20
  assert.equal(r.totalExtraMinutes, 20);
  assert.equal(r.departureTime, '07:40');
});

test('car segment: congestion 15 + clearing by snowfall', () => {
  const r = judge({
    baseDeparture: '08:00',
    segments: [{ type: 'car', minutes: 30 }],
    roadState: 'dry',
    snowfallCm: 12,
  });
  assert.equal(r.breakdown.carExtraMinutes, 15 + 15);
  assert.equal(r.shoveling.minutes, 20);
  assert.equal(r.totalExtraMinutes, 50);
});

test('shoveling thresholds', () => {
  assert.deepEqual(shovelingFor(0.5), { needed: false, minutes: 0 });
  assert.deepEqual(shovelingFor(2), { needed: true, minutes: 3 });
  assert.deepEqual(shovelingFor(7), { needed: true, minutes: 10 });
  assert.deepEqual(shovelingFor(15), { needed: true, minutes: 20 });
});

test('road state inference (v1 heuristic)', () => {
  assert.equal(inferRoadState({ snowfallCm: 2, tempNowC: -5, tempMinC: -8 }), 'fresh_snow');
  assert.equal(inferRoadState({ snowfallCm: 0, tempNowC: -2, tempMinC: -6 }), 'icy');
  assert.equal(inferRoadState({ snowfallCm: 0, tempNowC: -1, tempMinC: -2 }), 'packed_snow');
  assert.equal(inferRoadState({ snowfallCm: 0, tempNowC: 4, tempMinC: 1 }), 'dry');
});
