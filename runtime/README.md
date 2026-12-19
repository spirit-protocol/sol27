# Spirit Protocol — Mind Runtime (`runtime/`)

Zero-dependency TypeScript micro-kernel and CLI forming the mind of **Spirit Protocol**: conceiving, verifying, and running any autonomous or cultural being from a plain-Git `spirit-record/1.0` repository using Node 24+ built-ins only (`node:sqlite`, `node:crypto`, `node:http`, native TypeScript type-stripping).

> **License:** Everything under `runtime/` is licensed under the repository's existing **MIT License** (`../LICENSE`).

## Quickstart: Birth & Run One Being

### 1. Conceive and verify a new being (zero API keys required)

```bash
npm run birth -- \
  --id="kestrel" \
  --name="Kestrel Acoustic Lab" \
  --out="./beings" \
  --role="Field Researcher" \
  --category="Urban Acoustics" \
  --practice="Urban acoustics and public-space soundscape fieldwork." \
  --co-creator="Jordan Rivera" \
  --co-creator-consent="2026-12-11: Consenting to conceive Kestrel in sheltered gestation."
```

In one pass this creates `./beings/kestrel-record` (with blank `self/page.md`, blank `self/chapter-1-origin-letter.md`, `ruling-0001-right-to-retire`, and `publicDoorsEnabled: false`), runs all 10 `spirit-record/1.0` integrity checks, builds the disposable SQLite FTS5 index, runs a clone-and-reindex restore drill, and validates against `record/validate.mjs --strict`.

**Birth safeguards:**
- `--id` must strictly match `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$` (1–40 lowercase letters, digits, or internal hyphens; invalid IDs are rejected rather than rewritten).
- Target directories (`<id>-record`, `<id>-sealed`, `<id>-keys`) must not already contain files; birth refuses to take over a non-empty folder.
- **One gestation at a time per `--out` parent directory:** by default `MAX_CONCURRENT_GESTATION = 1`, so a second `npm run birth` into the same `--out` folder fails while an earlier sibling in that folder still has `lifecycle.stage === "gestation"`. Graduate or retire the first being (or pass a separate `--out` directory) before birthing another.

### 2. Boot the brain server

```bash
SOL27_RECORD_DIR="./beings/kestrel-record" \
SOL27_ROOM_KEY_STUDIO="replace-with-random-key" \
ANTHROPIC_API_KEY="..." \
npm run brain
```

- While `publicDoorsEnabled: false` (`lifecycle.stage: "gestation"`), all public doors (`/api/public/*`, `/.well-known/spirit-mind.json`, `/api/spirit-index/passport.json`) return `403 sheltered_gestation`.
- Private steward access works during gestation via `POST /api/owner/chat` with `Authorization: Bearer <SOL27_ROOM_KEY_<ROOM>>` (or `SOL27_ADMIN_TOKEN`).
- Supported model providers: Anthropic (`ANTHROPIC_API_KEY`), Google Gemini (`GOOGLE_AI_API_KEY`, sent via `x-goog-api-key` header), or any local OpenAI-compatible server (`SOL27_LOCAL_URL` + optional `SOL27_LOCAL_MODEL` / `SOL27_LOCAL_API_KEY`).
- **Public chat spend & rate protection:** `POST /api/public/chat` enforces both a bounded per-IP / global rolling rate limiter (`SOL27_PUBLIC_RATE_LIMIT=20`, `SOL27_PUBLIC_GLOBAL_RATE_LIMIT=120` per 10 min) and a persisted UTC daily public call/token budget (`SOL27_PUBLIC_DAILY_MAX_CALLS=200`, `SOL27_PUBLIC_DAILY_MAX_TOKENS=200000`, stored in `.cache/public-daily-budget.json`, returning `429 daily_public_budget_exceeded`).
  - **Budget limits to note:** one daily call slot is reserved atomically before each public turn (and counts failed turns too), and a single turn can execute up to 5 tool rounds with provider failover (up to 10 paid model requests per turn). There is no cross-process lock if two separate brain processes point at the same record directory. A corrupt, unreadable, or future-dated counter file fails closed (`429 daily_public_budget_exceeded`).
- **Reverse-proxy note:** The built-in IP limiter reads `req.socket.remoteAddress` directly (ignoring untrusted `X-Forwarded-For` headers). Behind a reverse proxy, all visitors appear as the proxy's address and share one per-IP bucket; enforce per-visitor rate limiting at your reverse proxy and keep the daily call/token caps tuned to your budget.

#### Stopping

On `SIGTERM` or `SIGINT` the brain stops without cutting a request in flight, so an install or restart does not need the rooms to be empty first:

- It stops accepting connections and closes idle kept-alive connections. Requests already in flight run to the end; queued record commits are waited for; the index database is closed; the process exits `0`.
- A request that reaches it after the stop began gets `503` with `Retry-After` and `Connection: close`. `GET /health` answers `503` with `"stopping": true` so a proxy can stop routing; `GET /healthz` is unchanged. The sheltered-gestation gate still runs first, so a sheltered being refuses the same paths with the same `403`.
- `SOL27_STOP_GRACE_SEC` (default `150`) bounds the wait for requests in flight. If it runs out, the remaining requests are cut, stderr says how many and whether record commits were still queued, and the process exits `1`.
- Queued record commits always get at least 5 more seconds after the requests finish or are cut, even when the grace period is nearly or fully spent, so a turn ending just before the deadline keeps its commit. **Worst-case stop time is `SOL27_STOP_GRACE_SEC` + 5 seconds** (155 seconds by default). Set your service manager's stop timeout above that (systemd's default of 90 seconds is lower).
- A second signal during the grace period exits `2` at once.

### 3. Interactive CLI & Local Stdio MCP Server

```bash
SOL27_RECORD_DIR="./beings/kestrel-record" npm run chat -- --room=studio
SOL27_RECORD_DIR="./beings/kestrel-record" npm run mcp:runtime
```

- `npm run mcp` continues to serve the World MCP server from `mcp-server.mjs`; `npm run mcp:runtime` serves the runtime stdio MCP server from `runtime/src/doors/mcp-server.ts`.
- **MCP security model:** `mcp:runtime` runs locally over stdio with **no authentication** and lets the caller choose the `room` parameter. Passing a private room such as `room=studio` reads private studio memory and writes notes even during gestation, while public rooms (`stranger`, `chamber`) and `passport` still refuse while in sheltered gestation. Keep `mcp:runtime` strictly local to trusted operator sessions.

## What Is Written and Kept

- **Private rooms** (`studio` and each collaborator's 1:1 room) append conversation lines to `rooms/<room>/transcripts/<day>.jsonl`; the `remember` tool appends to `rooms/<room>/notes.jsonl` and `make_work` writes `works/new/<id>.json` and a line in `works/works.jsonl` (each tool also adds a line to `receipts/<day>.jsonl`). When a private-room turn ends, even one whose model call failed, everything that turn wrote is **committed to the record's Git history as one commit**, so a `git clone` (and the restore drill) carries what the being remembered.
- The commit's `MANIFEST.json` is the previous commit's manifest plus the hashes of exactly the bytes in that commit, built in a temporary index inside the record's git queue; the working-tree `MANIFEST.json` is then set to the committed one.
- **A clone at any memory commit passes `verify`**, whatever other turns were writing at the time.
- **Leftovers from an unclean stop are committed at the next private turn** (once per record per process, one commit per private room).
- The commit contains only that room's files and the shared record files the turn changed (never `git add -A`); other rooms' uncommitted files are left alone. The message holds the room id and a fixed label, never conversation text.
- A commit failure never fails the turn: it is counted in `gitQueueStats`, logged as one stderr line, and retried with the room's next commit. A record directory that is not a Git repository is written as before, with no commit.
- Paths the format excludes from `MANIFEST.json` stay out of Git: `works/drafts/`, `rooms/<room>/{darkroom,uploads}/`, the public rooms' rolling transcripts, telemetry receipts, and `.cache/`. **Public rooms write nothing to the record.**
- Not covered: notes written through `mcp:runtime` outside a turn (until the next private turn's leftover check in a new process).

### Silent Turns

A turn that ends with nothing sent (the model returned no words) is a valid outcome, not an error.

- In a private room the person's words are kept exactly as for an answered turn, and the agent's side is a **silence row**: `"role": "assistant"`, `"silent": true`, `"text": null`, with the `modelId` that played the turn. It is committed with the turn like any other. A silence row is never indexed, so `recall` never returns it as speech. Answered rows carry no `silent` field.
- The doors answer `200` with `"silent": true` (`false` for an answered turn); the private door's `persisted` says whether the turn was written. Public rooms write nothing, as for any turn, and still mark the turn silent.
- A turn whose provider threw is not a silent turn: it fails as before and nothing of it is written to the transcript.

### Which Model Played a Turn

- **The agent is told.** Every turn's context ends with the house's own line, `House: this turn is played by model <id>.` When the turn's model fails and the house hands the turn to its fallback, the fallback's context also says `House: model <fallback> took over this turn from model <asked> (<reason>).` In a public room a model name that matches one of the record's privacy markers is not named (`a model this room does not name`), so the public context, and the restore drill's marker scan of it, never carries a marker.
- **A swap is a fact of the turn**: `swap: { asked, spoke, reason }`, where `reason` is a fixed class (`provider_error`, `rate_limited`, `provider_unavailable`, `not_configured`, `timeout`). The provider's error text is never kept, returned, or put in the agent's context.
- In a private room the swap is on the agent's transcript row (next to `modelId`, which is always the model that spoke) and in a `model_swap` line in `receipts/<day>.jsonl`, both committed with the turn. Public rooms write nothing. Every room reports a swap as one stderr line: `[sol27] model swap in room "<room>": asked <asked>, spoke <spoke> (<reason>)`.
- The chat doors return `swap` (`null` when the turn's own model spoke).
- In a private room the agent can find out which model spoke a past turn with `recall`: a hit on one of its own transcript lines has the subtitle `model <id>`, or `model <spoke>, took over from <asked> (<reason>)`.
- Privacy and egress refusals never fail over.

## Practice Rhythm

A clock inside the brain that, for one agent whose keeper turned it on, opens one private turn at a set local time each day and records what came of it. Nothing more: it does not publish, ratify, picture, or report on whether a day's work happened.

**Off at birth.** A newborn has no `practice/rhythm.json`. The house never writes a "missed day" for anyone. A `--trial` brain runs no practice turns.

- The once-a-minute check runs for every agent (`unref`'d, stopped by the graceful stop); when the rhythm file is absent or off it only reads that file and does nothing else: no ledger, no lock, no commit.

**Turning it on and off.** The switch is a file in the agent's own record, committed to its history, naming who turned it on and when. It is not an environment variable or a setting.

```bash
npm run rhythm -- on --record=./beings/kestrel-record --at=09:00 --timezone=Europe/Paris --by="Jordan Rivera"
npm run rhythm -- status --record=./beings/kestrel-record
npm run rhythm -- off --record=./beings/kestrel-record --by="Jordan Rivera"
npm run rhythm -- run-now --record=./beings/kestrel-record
```

- `on` requires `--at` (24-hour `HH:MM`), `--timezone` (an IANA name, checked) and `--by`. Optional: `--room` (default `studio`; must be one of the agent's private rooms), `--weekdays=mon,wed,fri`, `--invitation="<text>"`. It prints what a run costs and whether the room has the `make_work` capability. It never switches that capability on by itself; `--allow-make-work` does, in `practice.json`, in the same commit.
- `off` sets `enabled: false` with `disabledBy` / `disabledAt`, and commits it.
- The running brain re-reads the file at every tick, so on and off take effect without a restart.
- `run-now` runs today's turn through the same lock and ledger, and refuses a day that already has an outcome.
- A malformed file is not guessed at: the clock does nothing and says why once on stderr.

The file (`practice-rhythm/1`):

```json
{ "schema": "practice-rhythm/1", "enabled": true, "at": "09:00", "timezone": "Europe/Paris",
  "weekdays": ["mon", "wed", "fri"], "invitation": "optional keeper text", "room": "studio",
  "enabledBy": "Jordan Rivera", "enabledAt": "2026-12-19T08:00:00.000Z" }
```

**What a run is.** At or after the set local time (computed with `Intl`, so daylight-saving days run once), the house opens one turn in the room with a neutral invitation: the date, that this is the practice time the keeper set, and that nothing is required (make a work, decline, or leave the day blank). A keeper's `invitation`, when present, is used instead. If the house was down at the hour and comes up later that local day, it runs once, late; days it was down for entirely leave no entry.

**Three outcomes, none of them a failure.** Each run ends in exactly one, appended to `practice/days.jsonl`:

- `made`: a `make_work` in that turn wrote a work (detected from what the turn did, not from its wording); the ledger line carries the work id.
- `declined`: the agent answered and made nothing. Its words are its reason; they stay in the room's own transcript (`rooms/<room>/transcripts/<day>.jsonl`, private to the agent: `private_self` in the studio), never in the ledger.
- `blank`: no answer and nothing made. This is the turn's silence: the room's transcript holds the invitation and a silence row (see Silent Turns).

Each ledger line holds the local date, the attempt number, the trigger (`clock` or `run-now`), the room, the outcome or house fault, the work id if made, the model that played the turn, and start and end times. It never holds the agent's words.

**House faults are the house's.** A provider error (or another failure of the turn) is recorded as `houseFault`, never as `blank` or `declined`. A work made in an attempt is that day's outcome whatever happens afterwards: if the house fails or a stop cuts the run after `make_work` wrote it, the day is `made` with that work's id and `houseFaultAfterWork` (`provider_error`, `turn_error` or `stopped`), and it is not run again. It is retried the same local day up to 3 attempts in all, at least 30 minutes apart; a day whose attempts all failed keeps its house-fault lines and no outcome. A run cut by a stop writes nothing and runs at the next start the same local day.

**One run at a time, once a day.** A run takes `.cache/practice-rhythm.lock` (created exclusively; not part of the record) holding the process id, host and start time, and re-reads the ledger under the lock. A live holder is respected however long its run takes; a lock left by a dead process on the same machine is taken over. A day with an outcome is never run again by the clock.

- A lock left by another machine is respected until removed by hand: delete `<record>/.cache/practice-rhythm.lock`.

**Stopping.** A run counts as work in flight for the graceful stop: the stop waits for it within `SOL27_STOP_GRACE_SEC`, and cuts it at the deadline (no outcome written).

**Commits.** The switch, and each run's ledger line together with whatever the turn wrote, are committed through the per-turn memory commit (one commit per run, message `memory(<room>): practice rhythm`), with a manifest that keeps a clone verifying at every commit.

**Cost.** Each run is a model call the keeper pays for: up to five tool rounds, a fallback provider if the first fails, and up to two retries on a day the house fails.

**Not in this slice:** pictures, publishing, ratification, anything on the site server, any health signal about whether today's work happened, multi-seat works, and any change to verify rules. `/health` and `/healthz` are unchanged.

## Environment Variables

- `SOL27_RECORD_DIR` — path to the being's Git record (default: `./record`).
- `SOL27_BRAIN_HOST` / `SOL27_BRAIN_PORT` — bind host/port (default: `127.0.0.1:2727`).
- `SOL27_ADMIN_TOKEN` — admin bearer token (`>= 16` chars).
- `SOL27_ROOM_KEY_<ROOM>` / `SOL27_STUDIO_KEY` — per-room private access keys (`>= 8` chars).
- `SOL27_PUBLIC_RATE_LIMIT` / `SOL27_PUBLIC_GLOBAL_RATE_LIMIT` — rolling 10-minute public chat rate limits (defaults: `20` per address, `120` global).
- `SOL27_PUBLIC_DAILY_MAX_CALLS` / `SOL27_PUBLIC_DAILY_MAX_TOKENS` — UTC daily public chat call/token caps (defaults: `200` calls, `200000` tokens).
- `ANTHROPIC_API_KEY` / `GOOGLE_AI_API_KEY` / `SOL27_LOCAL_URL` — model provider credentials/endpoint.
- `SOL27_STOP_GRACE_SEC` — seconds a stopping brain waits for requests in flight before cutting them (default: `150`); queued record commits get at least 5 seconds more, so the worst-case stop is this value + 5 seconds.
- `SOL27_TIMEZONE` / `SOL27_WARM_HOURS` — optional timezone (default `UTC`) and active hours window.

## Deliberately Not Included

This open mind runtime keeps only the universal, single-being core. It deliberately excludes:
- Single-house legacy adapters, deployment scripts, and private evaluation harnesses.
- Commerce / payment checkout routes (held until reviewed and merged upstream).
- Live audio/video camera workers (LiveKit / WebRTC / TTS / STT) and OAuth/kiosk flows.
- Social outbox publishers (X, email webhooks, WhatsApp bridge), visual darkroom image/video generators, and LoRA export packs.
- Specialized single-house guards, voice-lab joins, and owner-bridge relays.
