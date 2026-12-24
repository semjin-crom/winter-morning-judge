'use strict';

// CallSession: per-call state and conversation logic for the Winter
// Morning Judge. Owns the location, the commute profile, the latest
// weather and judgment, and the conversation history.
//
// Call flow:
//   start()            -> greeting + location confirmation question
//                         (default location is Sapporo)
//   handleUtterance()  -> while awaiting the location answer: an
//                         affirmative reply judges for Sapporo; anything
//                         else is treated as a city name, geocoded, and
//                         judged for that city. Once active: location
//                         changes and transport changes re-judge, and
//                         other questions go to the LLM.
//
// The judgment itself always comes from judge.js (deterministic rules).
// The LLM is used only for free-form follow-up questions, grounded on
// the judge output; if the LLM is unavailable the session degrades to
// restating the verdict instead of failing the call.

const { judge } = require('./judge');
const llm = require('./llm');
const weatherApi = require('./weather');

const DEFAULT_LOCATION = {
  name: 'Sapporo',
  nameJa: '札幌',
  latitude: 43.0618,
  longitude: 141.3545,
  timezone: 'Asia/Tokyo',
};

// Japan's major cities, resolved from this built-in table instead of
// the geocoding API. Geocoding a Japanese city name against the
// English index is unreliable (wrong-kanji and wrong-region hits), and
// these are the cities callers actually name — in kanji, kana, or
// romaji. Covers both readings of the "big five" (Tokyo / Osaka /
// Nagoya / Kyoto / Kobe and Tokyo / Yokohama / Osaka / Nagoya /
// Fukuoka) plus Sapporo (the product's home) and Sendai.
// Coordinates are the city centers; timezone is Asia/Tokyo throughout.
const JP_MAJOR_CITIES = [
  { name: 'Sapporo', nameJa: '札幌', latitude: 43.0618, longitude: 141.3545, aliases: ['札幌', 'サッポロ', 'さっぽろ', 'Sapporo'] },
  { name: 'Sendai', nameJa: '仙台', latitude: 38.2682, longitude: 140.8694, aliases: ['仙台', 'センダイ', 'せんだい', 'Sendai'] },
  { name: 'Tokyo', nameJa: '東京', latitude: 35.6762, longitude: 139.6503, aliases: ['東京', 'トウキョウ', 'とうきょう', 'Tokyo'] },
  { name: 'Yokohama', nameJa: '横浜', latitude: 35.4437, longitude: 139.638, aliases: ['横浜', 'ヨコハマ', 'よこはま', 'Yokohama'] },
  { name: 'Nagoya', nameJa: '名古屋', latitude: 35.1815, longitude: 137.9066, aliases: ['名古屋', 'ナゴヤ', 'なごや', 'Nagoya'] },
  { name: 'Kyoto', nameJa: '京都', latitude: 35.0116, longitude: 135.7681, aliases: ['京都', 'キョウト', 'きょうと', 'Kyoto'] },
  { name: 'Osaka', nameJa: '大阪', latitude: 34.6937, longitude: 135.5023, aliases: ['大阪', 'オオサカ', 'おおさか', 'Osaka'] },
  { name: 'Kobe', nameJa: '神戸', latitude: 34.6901, longitude: 135.1956, aliases: ['神戸', 'コウベ', 'こうべ', 'Kobe'] },
  { name: 'Fukuoka', nameJa: '福岡', latitude: 33.5904, longitude: 130.4017, aliases: ['福岡', 'フクオカ', 'ふくおか', 'Fukuoka'] },
];

function findMajorCity(name) {
  const key = (name || '').trim().toLowerCase();
  if (!key) return null;
  return (
    JP_MAJOR_CITIES.find((c) => c.aliases.some((a) => a.toLowerCase() === key)) || null
  );
}

// North-American majors a (snow-country) caller or a hackathon judge
// is likely to name. English names geocode reliably — unlike Japanese
// names — so this table is NOT a correctness fix; it removes the
// residual ambiguity of same-name cities (Vancouver BC vs WA,
// Portland OR vs ME) and makes the demo path deterministic. Deliberately
// a short list: the long tail stays with the geocoder.
const WORLD_MAJOR_CITIES = [
  { name: 'New York', nameJa: 'ニューヨーク', latitude: 40.7128, longitude: -74.006, timezone: 'America/New_York', aliases: ['New York', 'New York City', 'NYC', 'ニューヨーク'] },
  { name: 'Chicago', nameJa: 'シカゴ', latitude: 41.8781, longitude: -87.6298, timezone: 'America/Chicago', aliases: ['Chicago', 'シカゴ'] },
  { name: 'Boston', nameJa: 'ボストン', latitude: 42.3601, longitude: -71.0589, timezone: 'America/New_York', aliases: ['Boston', 'ボストン'] },
  { name: 'Minneapolis', nameJa: 'ミネアポリス', latitude: 44.9778, longitude: -93.265, timezone: 'America/Chicago', aliases: ['Minneapolis', 'ミネアポリス'] },
  { name: 'Denver', nameJa: 'デンバー', latitude: 39.7392, longitude: -104.9903, timezone: 'America/Denver', aliases: ['Denver', 'デンバー'] },
  { name: 'Seattle', nameJa: 'シアトル', latitude: 47.6062, longitude: -122.3321, timezone: 'America/Los_Angeles', aliases: ['Seattle', 'シアトル'] },
  { name: 'Portland', nameJa: 'ポートランド', latitude: 45.5152, longitude: -122.6784, timezone: 'America/Los_Angeles', aliases: ['Portland', 'ポートランド'] },
  { name: 'San Francisco', nameJa: 'サンフランシスコ', latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles', aliases: ['San Francisco', 'サンフランシスコ'] },
  { name: 'Los Angeles', nameJa: 'ロサンゼルス', latitude: 34.0522, longitude: -118.2437, timezone: 'America/Los_Angeles', aliases: ['Los Angeles', 'ロサンゼルス'] },
  { name: 'Toronto', nameJa: 'トロント', latitude: 43.6532, longitude: -79.3832, timezone: 'America/Toronto', aliases: ['Toronto', 'トロント'] },
  { name: 'Vancouver', nameJa: 'バンクーバー', latitude: 49.2827, longitude: -123.1207, timezone: 'America/Vancouver', aliases: ['Vancouver', 'バンクーバー'] },
  { name: 'Montreal', nameJa: 'モントリオール', latitude: 45.5017, longitude: -73.5673, timezone: 'America/Toronto', aliases: ['Montreal', 'Montréal', 'モントリオール'] },
];

// Any city the built-in tables know, Japanese or North-American.
function findKnownCity(name) {
  return findMajorCity(name) || WORLD_MAJOR_CITIES.find((c) => {
    const key = (name || '').trim().toLowerCase();
    return key && c.aliases.some((a) => a.toLowerCase() === key);
  }) || null;
}

// Used only if Open-Meteo is unreachable, so a call never dies on weather.
const FALLBACK_WEATHER = { snowfallCm: 0, tempNowC: 2, tempMinC: 0, roadState: 'dry' };

const DEFAULT_PROFILE = {
  baseDeparture: '08:00',
  segments: [
    { type: 'walk', minutes: 3 },
    { type: 'transit', minutes: 20 },
    { type: 'walk', minutes: 5 },
  ],
};

const CAR_PROFILE = {
  baseDeparture: '08:00',
  segments: [{ type: 'car', minutes: 30 }],
};

const SHOES_JA = {
  ice_grip_boots: '氷上グリップの冬靴',
  anti_slip_boots: '滑り止め付きブーツ',
  regular_shoes: '通常の靴',
};

const ROAD_JA = {
  packed_snow: '圧雪',
  icy: '凍結',
  fresh_snow: '新雪',
  dry: '乾燥',
};

const ROAD_EN = {
  packed_snow: 'packed snow',
  icy: 'icy roads',
  fresh_snow: 'fresh snow',
  dry: 'dry roads',
};

const SYSTEM_PROMPT =
  'You are the Winter Morning Judge, a phone voice agent for snowy mornings. ' +
  'Answer the caller\'s follow-up question briefly: at most 2-3 short sentences, plain spoken language, no lists, no markdown. ' +
  'The judgment numbers in the grounding below are fixed facts computed by a deterministic rule engine: use them exactly, never invent or change numbers. ' +
  'If the caller asks why, explain using the breakdown in the grounding. ' +
  'Respond in the same language as the caller\'s latest message (Japanese or English).';

function detectLang(text) {
  return /[\u3040-\u30ff\u4e00-\u9fff]/.test(text) ? 'ja' : 'en';
}

function isCarRequest(text) {
  return /(車|くるま|クルマ)/.test(text) || /\b(car|drive|driving)\b/i.test(text);
}

// Affirmative replies to the location confirmation ("Sapporo is fine").
function isAffirmative(text) {
  if (/(札幌|Sapporo)/i.test(text)) return true;
  if (/(はい|いいです|いいよ|そうです|そのまま|大丈夫|お願いします)/.test(text)) return true;
  return /\b(yes|yeah|yep|ok|okay|sure|correct)\b/i.test(text);
}

// v1 heuristic: clean a raw utterance into a bare city-name candidate.
// Strips sentence-final request phrases in Japanese ("〜に変えて",
// "〜にして", "〜です", "お願いします") and English lead-ins ("in",
// "to"). Deliberately simple; a miss just means geocoding returns null
// and we ask again.
const JA_SUFFIXES = [
  'に変えてください',
  'に変更してください',
  'に変えて',
  'に変更して',
  'に変更',
  'にしたい',
  'にして',
  'でお願いします',
  'をお願いします',
  'お願いします',
  'です',
  'だよ',
  'だ',
];

function cleanCityName(text) {
  let t = (text || '').trim().replace(/[。.]+$/, '').trim();
  t = t.replace(/^(in|to|for)\s+/i, '').trim();
  for (let i = 0; i < 3; i += 1) {
    const before = t;
    for (const suffix of JA_SUFFIXES) {
      if (t.endsWith(suffix)) t = t.slice(0, -suffix.length).trim();
    }
    if (t === before) break;
  }
  return t;
}

// v1 heuristic: detect a mid-call location change and extract the city.
// - Japanese: a change verb is required (変えて / 変更 / にして) or the
//   phrase 別の都市 / 違う都市. The city is the segment right before the
//   particle に/へ, after dropping any earlier case particles (を/は/が)
//   so "都市をシカゴに変えて" yields "シカゴ". A candidate that fails
//   geocoding just produces a not-found reply and keeps the location.
// - English: a change keyword (change / switch / move / another city /
//   different city) is required, and the city is the trailing phrase
//   after "to"/"in" ("change to Chicago", "switch to Denver"). The
//   keyword requirement keeps ordinary questions ("will it snow in
//   December?") from being misread as location changes.
// Returns { city } when a city was named, { ask: true } when a change
// was requested without a city, or null when this is not a change.
function extractCityChange(text) {
  const jaChange = /(変えて|変更|にして|別の都市|違う都市|別の場所|違う場所)/.test(text);
  if (jaChange) {
    const core = text.replace(/.*(を|は|が)/, '');
    const m = core.match(/^(.+?)(?:に|へ)(?:変えて|変更|にして|したい)/);
    if (m) return { city: cleanCityName(m[1]) };
    const bare = cleanCityName(text);
    if (bare && bare !== text.trim() && !/(別の都市|違う都市|別の場所|違う場所)/.test(bare)) {
      return { city: bare };
    }
    return { ask: true };
  }
  if (/\b(change|switch|move)\b/i.test(text) || /\b(another|different)\s+city\b/i.test(text)) {
    const m = text.match(/(?:to|in)\s+([A-Za-z][A-Za-z .'-]*?)\s*[.!?]*$/i);
    if (m) return { city: m[1].trim() };
    return { ask: true };
  }
  return null;
}

function walkTotalOf(profile) {
  return profile.segments
    .filter((s) => s.type === 'walk')
    .reduce((acc, s) => acc + s.minutes, 0);
}

// One-line rationale built from the judge breakdown (never from the LLM).
function rationaleJa(result, profile) {
  const parts = [];
  const b = result.breakdown;
  if (b.walkExtraMinutes > 0) {
    parts.push(
      `${ROAD_JA[result.roadState]}で徒歩${walkTotalOf(profile)}分が約${result.roadCoefficient}倍 → +${b.walkExtraMinutes}分`
    );
  }
  if (b.transitDelayMinutes > 0) parts.push(`交通の遅延 +${b.transitDelayMinutes}分`);
  if (b.carExtraMinutes > 0) parts.push(`車の雪下ろし・渋滞で +${b.carExtraMinutes}分`);
  if (result.shoveling.minutes > 0) parts.push(`除雪 約${result.shoveling.minutes}分`);
  if (parts.length === 0) return '根拠：路面は乾燥していて、追加の時間は要りません。';
  return `根拠：${parts.join('、')}。`;
}

function rationaleEn(result, profile) {
  const parts = [];
  const b = result.breakdown;
  if (b.walkExtraMinutes > 0) {
    parts.push(
      `${ROAD_EN[result.roadState]} makes the ${walkTotalOf(profile)}-minute walk about ${result.roadCoefficient}x longer (+${b.walkExtraMinutes} min)`
    );
  }
  if (b.transitDelayMinutes > 0) parts.push(`transit delays +${b.transitDelayMinutes} min`);
  if (b.carExtraMinutes > 0) parts.push(`car snow clearing and congestion +${b.carExtraMinutes} min`);
  if (result.shoveling.minutes > 0) parts.push(`snow shoveling about ${result.shoveling.minutes} min`);
  if (parts.length === 0) return 'Why: roads are dry, no extra time needed.';
  return `Why: ${parts.join(', ')}.`;
}

class CallSession {
  // Dependencies are injectable for testing:
  //   opts.llmChat      (defaults to llm.chat)
  //   opts.fetchWeather (defaults to weather.fetchWeather)
  //   opts.geocodeCity  (defaults to weather.geocodeCity)
  constructor(opts = {}) {
    this.llmChat = opts.llmChat || llm.chat;
    this.fetchWeather = opts.fetchWeather || weatherApi.fetchWeather;
    this.geocodeCity = opts.geocodeCity || weatherApi.geocodeCity;
    this.profile = DEFAULT_PROFILE;
    this.profileName = 'default';
    this.location = { ...DEFAULT_LOCATION };
    this.weather = null;
    this.result = null;
    this.lang = 'ja';
    this.state = 'awaiting_location'; // -> 'active' once judged
    this.history = [];
  }

  locationLabelJa() {
    return this.location.nameJa || this.location.name;
  }

  locationLabelEn() {
    return this.location.name;
  }

  runJudge() {
    this.result = judge({
      baseDeparture: this.profile.baseDeparture,
      segments: this.profile.segments,
      roadState: this.weather.roadState,
      snowfallCm: this.weather.snowfallCm,
    });
    return this.result;
  }

  // Fetch weather for the current location and (re-)run the judgment.
  async judgeForCurrentLocation() {
    try {
      this.weather = await this.fetchWeather(this.location);
    } catch (err) {
      console.warn('[session] weather fetch failed, using fallback:', err.message);
      this.weather = { ...FALLBACK_WEATHER };
    }
    return this.runJudge();
  }

  // Called when the call connects. Returns the greeting plus the
  // location confirmation question; no judgment is made yet.
  start(lang = 'ja') {
    this.lang = lang;
    const text =
      lang === 'en'
        ? 'Good morning, this is the Winter Morning Judge. First, a quick check: are you in Sapporo? If you are in a different city, just tell me the city name.'
        : 'おはようございます。冬の朝ジャッジです。まず確認です：お住まいは札幌でいいですか？別の都市なら、都市名を教えてください。';
    this.history.push({ role: 'assistant', text });
    return text;
  }

  briefingJa(r) {
    const extra =
      r.totalExtraMinutes > 0
        ? `いつもより${r.totalExtraMinutes}分早めです`
        : 'いつもと同じ時刻です';
    const shoveling = r.shoveling.needed
      ? `必要です（約${r.shoveling.minutes}分かかります）`
      : '不要です';
    const closing =
      this.profileName === 'car'
        ? 'ほかに聞きたいことがあればどうぞ。'
        : 'いつもの徒歩と地下鉄で出かけますか？車に変える場合は「車で」と言ってください。ほかに聞きたいことがあればどうぞ。';
    return (
      `${this.locationLabelJa()}の今朝の判定は、出発が${r.departureTime}、${extra}。` +
      `靴は${SHOES_JA[r.shoes]}がおすすめです。除雪は${shoveling}。` +
      `${rationaleJa(r, this.profile)}` +
      closing
    );
  }

  briefingEn(r) {
    const extra =
      r.totalExtraMinutes > 0
        ? `that's ${r.totalExtraMinutes} minutes earlier than usual`
        : 'your usual time';
    const shoveling = r.shoveling.needed
      ? `yes, about ${r.shoveling.minutes} minutes`
      : 'not needed today';
    const closing =
      this.profileName === 'car'
        ? 'Feel free to ask me anything else.'
        : 'Will you go with your usual walk and subway? Say "by car" to switch to driving. Feel free to ask me anything else.';
    return (
      `For ${this.locationLabelEn()} this morning: leave at ${r.departureTime} — ${extra}. ` +
      `I recommend ${r.shoesLabel}. Snow shoveling: ${shoveling}. ` +
      `${rationaleEn(r, this.profile)} ` +
      closing
    );
  }

  briefing() {
    return this.lang === 'en' ? this.briefingEn(this.result) : this.briefingJa(this.result);
  }

  carUpdateJa(r) {
    const extra =
      r.totalExtraMinutes > 0
        ? `いつもより${r.totalExtraMinutes}分早めです`
        : 'いつもと同じ時刻です';
    const shoveling =
      r.shoveling.minutes > 0 ? `、除雪 約${r.shoveling.minutes}分` : '';
    return (
      `車に切り替えて再判定しました。出発は${r.departureTime}、${extra}。` +
      `内訳は、車の雪下ろしと渋滞で+${r.breakdown.carExtraMinutes}分${shoveling}。` +
      `靴は${SHOES_JA[r.shoes]}でお願いします。`
    );
  }

  carUpdateEn(r) {
    const extra =
      r.totalExtraMinutes > 0
        ? `that's ${r.totalExtraMinutes} minutes earlier than usual`
        : 'your usual time';
    const shoveling =
      r.shoveling.minutes > 0 ? `, plus about ${r.shoveling.minutes} minutes of snow shoveling` : '';
    return (
      `Switching to driving. Updated judgment: leave at ${r.departureTime} — ${extra}. ` +
      `That includes +${r.breakdown.carExtraMinutes} minutes for clearing snow off the car and congestion${shoveling}. ` +
      `Shoes: ${r.shoesLabel}.`
    );
  }

  groundingText() {
    const w = this.weather;
    const r = this.result;
    const b = r.breakdown;
    return (
      `[Grounding — fixed facts, do not change these numbers]\n` +
      `Location: ${this.location.name} (${this.location.timezone}). ` +
      `Weather this morning: snowfall since local midnight ${w.snowfallCm} cm, ` +
      `temperature now ${w.tempNowC}°C, minimum ${w.tempMinC}°C, road state: ${r.roadState}.\n` +
      `Judgment: leave at ${r.departureTime} (${r.totalExtraMinutes} min earlier than the usual ${r.baseDeparture}). ` +
      `Breakdown: walking +${b.walkExtraMinutes} min, transit delay +${b.transitDelayMinutes} min, ` +
      `car +${b.carExtraMinutes} min, shoveling ${b.shovelingMinutes} min. ` +
      `Shoes: ${r.shoesLabel}. Shoveling needed: ${r.shoveling.needed} (${r.shoveling.minutes} min). ` +
      `Commute profile in use: ${this.profileName}.`
    );
  }

  fallbackReply() {
    if (!this.result) {
      return this.lang === 'en'
        ? 'Sorry, something went wrong. Please tell me your city name again.'
        : 'すみません、うまくいきませんでした。もう一度、都市名を教えてください。';
    }
    const r = this.result;
    // Always end with an invitation to continue: without it the reply
    // sounds like a dead end and the caller hears the conversation
    // stop (field report from the first live call, 2026-12-17).
    if (this.lang === 'en') {
      return (
        `Sorry, I could not answer that. Today's judgment stands: leave at ${r.departureTime}, ` +
        `${r.shoesLabel}, shoveling ${r.shoveling.needed ? 'needed' : 'not needed'}. ` +
        'Anything else you would like to ask?'
      );
    }
    return (
      `すみません、うまく答えられませんでした。今日の判定は、出発${r.departureTime}、` +
      `靴は${SHOES_JA[r.shoes]}、除雪は${r.shoveling.needed ? '必要' : '不要'}です。` +
      'ほかに聞きたいことがあれば、どうぞ。'
    );
  }

  // Resolve a city name to a new location and re-judge.
  // Returns the spoken reply (briefing, or a not-found message).
  async applyCity(cityName) {
    // Cities in the built-in tables resolve locally: exact
    // coordinates, no geocoding ambiguity, in either script.
    const major = findKnownCity(cityName);
    if (major) {
      this.location = {
        name: major.name,
        nameJa: major.nameJa,
        latitude: major.latitude,
        longitude: major.longitude,
        timezone: major.timezone || 'Asia/Tokyo',
      };
      await this.judgeForCurrentLocation();
      this.state = 'active';
      return this.briefing();
    }
    // Sapporo is the built-in default; never send it to the geocoder
    // (a Japanese query against the English index is unreliable).
    if (/^(札幌|Sapporo)$/i.test((cityName || '').trim())) {
      this.location = { ...DEFAULT_LOCATION };
      await this.judgeForCurrentLocation();
      this.state = 'active';
      return this.briefing();
    }
    let geo = null;
    try {
      geo = await this.geocodeCity(cityName);
    } catch (err) {
      console.warn('[session] geocoding failed:', err.message);
    }
    if (!geo) {
      return this.lang === 'en'
        ? `I could not find "${cityName}". Please tell me the city name again, or say "Sapporo" to use Sapporo.`
        : `「${cityName}」が見つかりませんでした。もう一度都市名を教えてください。札幌でよければ「札幌で」と言ってください。`;
    }
    this.location = {
      name: geo.name,
      nameJa: geo.name, // geocoding names come back in English
      latitude: geo.latitude,
      longitude: geo.longitude,
      timezone: geo.timezone,
    };
    await this.judgeForCurrentLocation();
    this.state = 'active';
    return this.briefing();
  }

  // Handle the reply to the location confirmation question.
  async handleLocationAnswer(utterance) {
    if (isAffirmative(utterance)) {
      this.location = { ...DEFAULT_LOCATION };
      await this.judgeForCurrentLocation();
      this.state = 'active';
      return this.briefing();
    }
    const city = cleanCityName(utterance);
    if (!city) {
      return this.lang === 'en'
        ? 'Please tell me the city name, or say "yes" for Sapporo.'
        : '都市名を教えてください。札幌でよければ「はい」と言ってください。';
    }
    return this.applyCity(city);
  }

  pushHistory(userText, reply) {
    this.history.push({ role: 'user', text: userText });
    this.history.push({ role: 'assistant', text: reply });
  }

  // Handle one recognized utterance; returns the text to speak back.
  async handleUtterance(text) {
    const utterance = (text || '').trim();
    if (utterance) this.lang = detectLang(utterance);

    // 0) Still confirming the location: this utterance is the answer.
    if (this.state === 'awaiting_location') {
      if (!utterance) {
        return this.lang === 'en'
          ? 'Please tell me the city name, or say "yes" for Sapporo.'
          : '都市名を教えてください。札幌でよければ「はい」と言ってください。';
      }
      const reply = await this.handleLocationAnswer(utterance);
      this.pushHistory(utterance, reply);
      return reply;
    }

    if (!utterance) return this.fallbackReply();

    // 1) Mid-call location change (v1 heuristic, see extractCityChange).
    const change = extractCityChange(utterance);
    if (change) {
      let reply;
      if (change.ask) {
        this.state = 'awaiting_location';
        reply =
          this.lang === 'en'
            ? 'Sure. Which city should I use?'
            : 'わかりました。どの都市にしますか？都市名を教えてください。';
      } else {
        reply = await this.applyCity(change.city);
      }
      this.pushHistory(utterance, reply);
      return reply;
    }

    // 2) Mode switch: driving instead of walk/transit.
    if (isCarRequest(utterance)) {
      this.profile = CAR_PROFILE;
      this.profileName = 'car';
      const r = this.runJudge();
      const reply = this.lang === 'en' ? this.carUpdateEn(r) : this.carUpdateJa(r);
      this.pushHistory(utterance, reply);
      return reply;
    }

    // 3) Free-form follow-up, answered by the LLM grounded on the judgment.
    let reply;
    try {
      reply = await this.llmChat({
        system: SYSTEM_PROMPT,
        grounding: this.groundingText(),
        history: this.history,
        userText: utterance,
      });
      if (!reply) reply = this.fallbackReply();
    } catch (err) {
      console.warn('[session] LLM unavailable, using fallback reply:', err.message);
      reply = this.fallbackReply();
    }
    this.pushHistory(utterance, reply);
    return reply;
  }
}

module.exports = {
  CallSession,
  DEFAULT_LOCATION,
  DEFAULT_PROFILE,
  CAR_PROFILE,
  JP_MAJOR_CITIES,
  WORLD_MAJOR_CITIES,
  findMajorCity,
  findKnownCity,
  detectLang,
  isCarRequest,
  isAffirmative,
  cleanCityName,
  extractCityChange,
};
