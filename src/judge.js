'use strict';

// Deterministic judgment core for the Winter Morning Judge.
// Ported from the Google AI Challenge "Winter Morning Judge" design:
// the numbers and the verdict come from these rules, never from the LLM.
// The LLM only drives the conversation and verbalizes the result.

// Road surface coefficients: walking time is multiplied by this factor.
const ROAD_COEFFICIENTS = {
  packed_snow: 1.8, // trampled / compacted snow
  icy: 2.0, // frozen surface
  fresh_snow: 1.5, // newly fallen snow
  dry: 1.0,
};

const SHOES = {
  ice_grip_boots: 'ice-grip winter boots',
  anti_slip_boots: 'anti-slip boots',
  regular_shoes: 'regular shoes',
};

// Snow shoveling in front of the house: needed from 1cm of new snow.
function shovelingFor(snowfallCm) {
  if (snowfallCm < 1) return { needed: false, minutes: 0 };
  if (snowfallCm <= 3) return { needed: true, minutes: 3 };
  if (snowfallCm <= 10) return { needed: true, minutes: 10 };
  return { needed: true, minutes: 20 };
}

// Clearing snow off a car, by snowfall amount.
function carClearingFor(snowfallCm) {
  if (snowfallCm <= 3) return 3;
  if (snowfallCm <= 10) return 10;
  return 15;
}

function shoesFor(roadState) {
  if (roadState === 'icy' || roadState === 'packed_snow') return 'ice_grip_boots';
  if (roadState === 'fresh_snow') return 'anti_slip_boots';
  return 'regular_shoes';
}

// v1 heuristic: infer the road state from Open-Meteo style weather values.
// This is an estimate and is presented as one; it never overrides a
// caller-reported road condition.
function inferRoadState({ snowfallCm, tempNowC, tempMinC }) {
  if (snowfallCm >= 0.5) return 'fresh_snow';
  if (tempMinC <= -3) return 'icy';
  if (tempNowC <= 0) return 'packed_snow';
  return 'dry';
}

function parseHHMM(s) {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

function formatHHMM(totalMinutes) {
  const t = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(t / 60);
  const m = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// segments: [{ type: 'walk', minutes },
//            { type: 'transit', minutes, delayMinutes? },
//            { type: 'car', minutes }]
function judge({ baseDeparture, segments, roadState, snowfallCm }) {
  const coefficient = ROAD_COEFFICIENTS[roadState];
  if (coefficient === undefined) throw new Error(`unknown roadState: ${roadState}`);

  const walkTotal = segments
    .filter((s) => s.type === 'walk')
    .reduce((acc, s) => acc + s.minutes, 0);
  // Extra walking time from the road surface; fractions round up.
  const walkExtra = Math.ceil(walkTotal * (coefficient - 1));

  const transitDelay = segments
    .filter((s) => s.type === 'transit')
    .reduce((acc, s) => acc + (s.delayMinutes || 0), 0);

  const hasCar = segments.some((s) => s.type === 'car');
  const carExtra = hasCar ? 15 + carClearingFor(snowfallCm) : 0; // 15 = congestion

  const shoveling = shovelingFor(snowfallCm);

  const totalExtra = walkExtra + transitDelay + carExtra + shoveling.minutes;
  const departureTime = formatHHMM(parseHHMM(baseDeparture) - totalExtra);

  return {
    departureTime,
    baseDeparture,
    totalExtraMinutes: totalExtra,
    breakdown: {
      walkExtraMinutes: walkExtra,
      transitDelayMinutes: transitDelay,
      carExtraMinutes: carExtra,
      shovelingMinutes: shoveling.minutes,
    },
    shoveling,
    shoes: shoesFor(roadState),
    shoesLabel: SHOES[shoesFor(roadState)],
    roadState,
    roadCoefficient: coefficient,
    snowfallCm,
  };
}

module.exports = {
  ROAD_COEFFICIENTS,
  SHOES,
  shovelingFor,
  carClearingFor,
  shoesFor,
  inferRoadState,
  judge,
};
