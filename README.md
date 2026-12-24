# Winter Morning Judge — by Phone

A voice AI agent for **Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent)**.

Call a phone number on a snowy winter morning and the agent tells you how to
act: **what time to leave, which shoes to wear, and whether you need to shovel
snow first** — judged from live weather (Open-Meteo) and your commute pattern,
not just reported.

> Information is everywhere. What is missing is the judgment.

## Try it

Call **+1 539-888-8054** — no app, no sign-up. The agent runs on a built-in
sample commute profile (Sapporo, usual departure 08:00), so anyone can hear a
complete judgment in one call. Live demo: https://winter-morning-judge.fly.dev/health

## Why a phone call

Mornings in snow country are hands-busy: dressing, shoveling, defrosting.
A voice-only agent that *decides* — departure time already adjusted for icy
sidewalks, transit delays and shoveling — fits the moment better than another
dashboard of raw weather data.

## How it works

- **Twilio Conversation Relay** carries the conversation. `POST /voice`
  answers with `<Connect><ConversationRelay>` TwiML; Twilio performs the
  speech recognition (Google, telephony model) and speech synthesis
  (Amazon Polly — Joanna for English, Mizuki for Japanese), and this
  server only exchanges text with Twilio over a WebSocket (`/relay`).
  No external TTS/STT service is on the call path, so a reply never
  waits on third-party synthesis latency.
- **Language flow**: the caller's number picks the language
  (+81 → Japanese, +1 → English); anything else gets a bilingual
  keypad menu first (1 = English, 2 = Japanese, English by default).
  If the first utterance arrives in the other language's script, the
  session switches language mid-call via a Relay `language` message.
  Caller silence is handled by a server-side timer (Relay reports no
  no-input event): two reprompts, then a polite hangup.
- **Judgment core** (`src/judge.js`): deterministic rules ported from the
  original Winter Morning Judge design — road-surface coefficients
  (packed snow ×1.8, icy ×2.0, fresh snow ×1.5, dry ×1.0), shoveling time by
  snowfall, car clearing + congestion, transit delays. The LLM never invents
  the numbers.
- **Conversation** (`src/session.js`): location confirmation (Sapporo by
  default, any city by name — major Japanese and North-American cities
  resolve from built-in tables, the rest via Open-Meteo geocoding),
  the judgment briefing, mid-call city changes and car/transit switches.
- **LLM**: Gemini answers free-form follow-ups, grounded on the judge
  output ("Why 10 minutes earlier?" → it walks through the math). If the
  LLM is unavailable or too slow, the session falls back to restating
  the verdict instead of failing the call.

Earlier iterations: v1 used Media Streams with a self-hosted pipeline
(Groq Whisper STT + Gemini TTS) until a live call measured Gemini TTS
synthesis at 18s, degrading past 60s timeouts; v2 used Twilio-native
`<Say>`/`<Gather>`. The current Conversation Relay design keeps v2's
"Twilio owns the voice path" property while satisfying the hackathon's
required-technology list.

## Running it

```sh
npm install
GEMINI_API_KEY=... PUBLIC_HOST=winter-morning-judge.fly.dev npm start
```

- `PORT` (default 8080), `PUBLIC_HOST` (host used to build the
  `wss://…/relay` URL; falls back to the request's Host header).
- `GEMINI_API_KEY` is optional: without it, follow-up questions get
  the fallback verdict restatement.
- Point a Twilio number's Voice webhook at `POST https://<host>/voice`.
- Tests: `npm test` (node:test; conversation flow, judgment rules,
  weather parsing, and the Relay transport with mock messages).

Deployment is to Fly.io (`fly.toml`, `Dockerfile` included).

## Status

In production on Fly.io (started 2026-12-04). Conversation Relay
migration completed 2026-12-21, and the live-call retest on the new
transport passed on 2026-12-24 (both the Japanese and English flows,
including free-form follow-ups and the goodbye hangup).

## License

MIT — see [LICENSE](LICENSE).
