# Changelog

All notable changes to this project will be documented in this file.

## [0.9.2] - 2026-12-12

### Added
- Saved rides record which trainer and heart rate source were used (Bluetooth name, Web Bluetooth id, seconds used; heart rate from a separate monitor or the trainer itself), so a mid-ride swap shows both. Stored in the new `ride_sessions.devices_json` column, added automatically; shown in session history, returned by the MCP ride list and passed to the ride summary.

### Fixed
- The "power change in 10 s" chime no longer plays over the voice coach. Effort announcements start 15 s before the change and last about 10 s, so the chime landed on their last sentence and made it sound cut off. It now waits until the coach finishes, and is dropped if it would come within 1 s of the change.

## [0.9.1] - 2026-12-07

### Changed
- Voice coach in ERG: it still announces and acknowledges target-power changes, but as something the trainer does ("the trainer takes you up to 250 W") instead of a number the rider has to reach or hold.

## [0.9] - 2026-12-07

### Changed
- The voice coach now knows who holds the power. In ERG mode it no longer tells the rider to push harder or raise the watts (the trainer sets them) and coaches cadence, form and breathing instead; in resistance mode pacing and watts cues stay. The live snapshot carries `trainerControl` for this.
- The voice coach and the post-ride summary know what the workout is for. `lib/workout-intent.ts` derives the purpose (VO2max, anaerobic, threshold, sweet spot, tempo, endurance, recovery, test) from the name or the interval powers, with the heart-rate behaviour to expect. In VO2max, anaerobic and test sessions, high heart rate and drift are treated as the session working instead of a problem; whole-ride decoupling is only judged on steady rides.
- Saved rides store `workoutContext` (purpose, description, planned trainer mode, seconds in ERG and resistance) in the new `ride_sessions.workout_context_json` column, added automatically. The summary no longer credits or blames the rider for hitting watts in ERG.
- Upgraded Next.js to `16.5.0` and `cross-spawn` to `7.1.2` (npm audit fix).
- Hosted mode: a signed-in browser now stays signed in. The session cookie lasts 400 days (the most browsers allow) and is renewed on every page load, so it only runs out after 400 days without opening the app. Changing `APP_AUTH_TOKEN` still signs every browser out. Before, the cookie expired 30 days after login.

### Fixed
- Heart rate sources are easier to find: the HRM picker also lists known HR brands by name (Amazfit, Polar, Garmin, Wahoo, Coospo, ...) because watch HR broadcasts such as Amazfit Heart rate push and some straps don't advertise the Heart Rate service; a "Show all Bluetooth devices" link is the fallback. The first connect is retried, and a dropped HRM reconnects on its own.

## [0.8] - 2026-12-01

### Changed
- The voice coach prepares cue-point messages ahead of time and plays them on the cue second. AI cues start generating 12 s early (measured text plus speech generation: median 7 s, at most 9.9 s); scripted cues fetch their audio 3 s early. Before, an AI cue started speaking about 7 s late, so "starts in 15 s" announcements often ran into the effort.

### Added
- `LIVE_COACH_REASONING_EFFORT` (minimal, low, medium, high) turns on hidden reasoning for the live coach. Models that otherwise answer without reasoning, such as DeepSeek Flash, would draft and self-check inside the spoken text.
- `LIVE_COACH_IGNORE_PROVIDERS` (comma-separated OpenRouter provider slugs) keeps the live coach off providers that produce broken text. In a replay of 12 real coach requests on DeepSeek Flash, Wafer and Baidu gave run-on replies with leaked notes 7 of 8 times, while the other providers gave 16 of 16 clean replies.
- The browser reports the timing of each spoken coach message (text, speech audio, decoding, wait for the cue, lateness, real audio length) to `/api/coach/timing`, stored as `coach-speech-timing` in the API call log.

### Fixed
- A structured LLM call that timed out no longer logs a retry that fails at once on the same expired timeout.

## [0.7] - 2026-11-24

### Added
- Voice coach cue points: workouts can carry `coachCues`, the moments where the voice coach speaks (sparse on long Z2 rides, before efforts, halfway through long efforts and at recoveries on interval sessions). The player uses them by default; the Coach control can still switch to a fixed 1/3/5/10/15-minute interval. Workouts without cues get cues derived from their blocks.
- MCP: `save_workout` and `load_workout` accept `coachCues`, the new `set_coach_cues` tool changes them on a saved workout, `list_workouts`/`get_workout` report them, and the initialize instructions tell agents how to place them. `build_workout` now asks the model for cue points too. Agent skill version 11.
- `scripts/backfill-coach-cues.mjs` adds derived cue points to saved workouts that have none. The workouts in `workouts/` and the built-in workouts now have cue points.

### Changed
- The power profile test speaks fixed, scripted instructions matched to its resistance-mode protocol (gear and cadence pacing, countdowns and "go" calls for the 5 s, 1 min, 5 min and 20 min efforts) instead of AI comments, so the timing is exact.
- Upgraded Next.js to `16.4.5` and React to `19.3.1`, and applied `npm audit` fixes.

### Security
- Next.js `16.4.5` fixes unauthenticated remote code execution advisories in Next.js `<=16.4.0` (Image Optimization with SVG, `use cache` typed arrays). Hosted installs should update.

## [0.6] - 2026-11-01

### Changed
- MCP `build_workout` now works like the app's Build button: it saves the built workout to the library and loads it into the open app tab (not started) by default, so an agent can set up a ride session in one call. Pass `save: false` / `load: false` to opt out; the result reports `saved` and `loaded`.
- The MCP server sends short usage instructions on initialize (how to set up a ride, trainer and confirmation rules), so any MCP client learns the flow without installing the skill.
- Agent skill version 10: new "Setting Up a Ride" section (`get_trainer_status` -> `build_workout` -> `start_workout` on the rider's word).

### Fixed
- The AI workout builder failed with "400 Provider returned error" on Gemini models (`~google/gemini-flash-latest`), which reject `maxItems` in the structured-output schema. The 80-block limit is now checked after parsing.

## [0.5] - 2026-11-01

### Added
- MCP server at `/api/mcp` (Streamable HTTP via `mcp-handler`) with 23 tools: rider profile and memory, ride history (filter by date or workout, full LLM evaluation, downsampled telemetry), ride statistics overall or per week or month, monthly summaries, workout library (list, inspect, AI-build, save, delete), and trainer control.
- Trainer control for agents through the open app tab: set ERG watts or resistance, load, start, pause or seek a workout, finish and save or discard the ride. The tab relays queued commands via `/api/trainer-bridge`; Bluetooth stays in the browser.
- Hosted mode as a second official setup next to local: setting `APP_AUTH_TOKEN` protects every page and API route. Browsers sign in once at `/login` (30-day session), agents send the token as a bearer token. See `docs/HOSTING.md`.
- `docs/HOSTING.md`: comparison of the local and hosted setups and a step-by-step guide (service, HTTPS reverse proxy, verification, maintenance).

### Changed
- Local mode now only answers requests addressed to `localhost`, blocking other websites from reaching the app's APIs.
- Agent onboarding (README, `AGENTS.md`, skill `INSTALL.md`) starts by explaining the local and hosted setups and letting the user choose. The portable agent skill is now version 9: MCP first, hosted token handling, trainer control on rider request.
- The upcoming-target countdown is now a horizontal bar above the ERG slider that fills over the last 10 seconds before a power change.
- Workout file storage and the AI workout builder moved into shared server helpers (`lib/workout-store.ts`, `lib/workout-builder.ts`) used by both the HTTP routes and MCP tools.

## [0.4] - 2026-10-04

### Changed
- Redesigned the dashboard layout: the Time / Cadence / HR telemetry strip now spans the full width beneath both columns, with larger, responsive readouts and the HR zone shown below the heart rate.
- Moved live power into the Workout Controller's Power card, showing current watts next to the target, plus a "Next · in Ns" countdown before workout target changes.
- Cleaned up the Power card: the target is shown once, the active trainer mode appears as a status badge in the card header, and the ERG and resistance controls use a compact slider and input row with an upcoming-target marker on the ERG slider.
- Removed the separate Active Mode / Time ribbon from the player console; that information now lives in the Power card and telemetry strip.
- Workout chart now uses the shared card background and stretches to align with the left column.
- Upgraded Next.js to `16.3.3`, `eslint-config-next` to `16.3.3`, and Zod to `^4.5.4`.

## [0.3] - 2026-08-11

### Added
- Added package scripts for convenience in production/sandbox execution:
  - `start:free`: Starts the Next.js production server on an automatically allocated free port (`PORT=0`).
  - `build:start`: Builds the production bundle and runs it on a free port in one command.
- Added SQLite-backed API call logging for structured LLM requests/results and TTS requests/results.
- Added the local `GET /api/debug/api-calls?limit=50` endpoint for inspecting sanitized recent AI calls.

### Fixed
- Fixed LLM repetition and looping responses in the Live Coach API (`POST /api/coach/live`):
  - Added strict `maxLength: 500` validation constraints directly to the JSON schema `RiderCueSchema` sent to the model.
  - Refactored the live coach system prompt, consolidating critical anti-repetition, layout, and style rules at the very top under `CRITICAL OUTPUT RULES`.
  - Replaced the assistant-only feedback history in the workout player with structured user/assistant conversation history to avoid the LLM "echo chamber" effect.
  - Raised default temperature to `0.4` for adaptive instructions to increase response diversity.
  - Reduced overall token budget boundaries (`maxOutputTokens` from `1800` to `1200` for adaptive intents, and `1200` to `800` for non-adaptive intents) to prevent rambling.
  - Replaced the post-processing deduplication/regex-cleansing logic with these upstream fixes to preserve output naturalness.
- Prevented overlapping or stale coach speech from interrupting the current spoken message.
- Deduplicated the 10-second pre-transition resistance notification so each resistance change is announced once.
- Rejected structured live-coach responses that end with `finish_reason: "length"` and increased the short-coach output budget, preventing incomplete cues such as "Your heart" from being spoken or added to conversation history.
- Upgraded Next.js from `16.2.12` to `16.3.0`.
