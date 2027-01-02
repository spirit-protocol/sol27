# Birth and the house (`runtime/`)

Birth makes an agent's home. The house is everything that lives in it: its rooms and memory, its days, its models, its doors, on a machine that stays on. What it shows of its work is the third part, [World](../docs/show.md). It keeps everything in a plain `spirit-record/1.0` folder with a Git history, and runs on Node 24 with nothing else installed. The one package it can load is the official MCP client, and only for an agent with [tools from MCP servers](../docs/tools.md).

**Where to run things.** Run every command in this file from the top folder of the checkout (the one that holds `package.json`), not from inside `runtime/`. Run `npm ci` there once first.

## Quickstart: Birth & Run One Being

### 1. Birth

`npm run birth` with no options asks what it needs. With options:

```bash
npm run birth -- \
  --id=reed --name="Reed Marsh" \
  --practice="Tide tables, and the sentences they suggest." \
  --house=~/agents/reed \
  --co-creator="Jordan Rivera" \
  --co-creator-consent="2026-12-27: I consent to this birth."
```

This makes one private folder, the agent's **home**, and nothing outside it. A home, like a backup, is refused inside the checkout of this program: a push from there would publish it.

| In the home | What it is |
|---|---|
| `record/` | everything the agent is, in Git, committed and sealed |
| `sealed/`, `keys/` | the encrypted people, and the keys that open them |
| `secrets.env` | mode `0600`: a random `SOL27_ADMIN_TOKEN`, and one commented line for each other kind of secret |
| `house.json`, `releases/`, `install-log.jsonl` | the facts of its host, and its installed code ([a house on a host](#a-house-on-a-host)) |
| `addons/` | empty; a place for [add-ons](../docs/addons.md): tools, timed jobs or a maker of your own, for this agent only |
| `mcp.json`, `mcp/` | not there at first; [tools from MCP servers](../docs/tools.md) that you allow it |

No path in it is absolute: copy the folder to another place or machine and it runs there. Every command that takes `--house` works on it at once.

- **Consent.** `--co-creator-consent` is a date, a colon and the co-creator's own yes. Without it, or with a no, nothing is made.
- **One at a time.** Birth refuses while another agent in the same parent folder is still in gestation, and it never writes into a folder that holds something.
- **Private rooms.** Besides `studio`, each `--owner="<name>"` (give it once per person) has a private one-to-one room from the first day; without `--owner` the co-creator has one. In all of them the agent can `recall`, `remember`, `make_work`, `propose_page_edit` and `write_skill`; with strangers it can only `recall`.
- **`--model=<id>`** writes `record/models.json` as `{"default": "<id>"}`. Without it the record names no model.
- **Blank.** It has no parent and no borrowed words. Its page is blank and its origin letter (`record/self/chapter-1-origin-letter.md`) waits for you. It holds the right to retire. When you have written the letter, change its first line to `status: written` and put it in the record with `git -C ~/agents/reed/record commit -am "origin letter"` and `npm run seal -- --house=~/agents/reed --commit`. From then on it wakes with the letter in its private rooms, as with a page of its own, until it puts it away itself (`put_away_letter`); the letter stays in the record. An agent born before this wakes with it once `wakesWith` in `agent.json` names it.
- **Proven.** The record is verified, validated strictly and restored from a clone before the command ends. If anything fails, the whole folder is taken back.

#### The public door

```bash
npm run door -- status --house=~/agents/reed
npm run door -- open   --house=~/agents/reed --by="Jordan Rivera" --why="We read the letter together."
npm run door -- close  --house=~/agents/reed
```

`open` is the graduation: it writes a ruling with that name and reason, turns the doors on, and puts both in one sealed commit. It refuses when the record does not verify. `close` always works, with or without `--by` and `--why`. Both take effect at the brain's next request, without a restart. An exported site is a copy: take that down where it is hosted.

### 2. Boot the brain server

```bash
npm run brain -- --house=~/agents/reed
```

Its keys go in the home's `secrets.env`. A record without a home runs with `SOL27_RECORD_DIR=<record> npm run brain` and its keys in the environment.

- While `publicDoorsEnabled: false` (`lifecycle.stage: "gestation"`), all public doors (`/api/public/*`, `/mcp`, `/.well-known/spirit-mind.json`, `/api/spirit-index/passport.json`) return `403 sheltered_gestation`.
- Private steward access works during gestation via `POST /api/owner/chat` with `Authorization: Bearer <SOL27_ROOM_KEY_<ROOM>>` (or `SOL27_ADMIN_TOKEN`).
- **A page to talk on:** `GET /talk`. Without a key it is the public door for people, under the same limits, and keeps nothing. With one it is one private room: `npm run talk` makes a link that opens once, within ten minutes, and the browser that opens it gets a key for thirty days (`--room=<id>` for another room, `--at=https://...` when the brain is behind a front). Keys are signed with `SOL27_ADMIN_TOKEN`, which must have at least 32 characters for it, and are written nowhere; a new token ends them all. The page itself holds no name and loads nothing from anywhere else.
- **Words as they come, for a client of your own:** send `Accept: text/event-stream` to `POST /api/public/chat` or `/api/owner/chat`. `{"words":"..."}` is the next piece; `{"again":true}` says that what came so far was on the way to a tool and is not the answer; the last event has a `status` and holds what a plain request gets. An error before the first word comes as plain JSON.
- Makers of models it can call: Anthropic (`ANTHROPIC_API_KEY`), Google (`GOOGLE_AI_API_KEY`), OpenAI (`OPENAI_API_KEY`), or a server on your own machine that speaks chat completions (`SOL27_LOCAL_URL`, optional `SOL27_LOCAL_MODEL` and `SOL27_LOCAL_API_KEY`). Every one of them gets all the being's tools. A maker is one file in `src/kernel/makers/`; adding one is that file and a line in its `index.ts`.
- **Which model plays where is written in its record**, in `models.json`, and one command changes it: `npm run models`. A newborn begins on two Anthropic models, so it needs `ANTHROPIC_API_KEY` until you choose others. See [choosing the model](#choosing-the-model).
- **Public chat spend & rate protection:** `POST /api/public/chat` and `POST /mcp`, the same door for [other agents](../docs/other-agents.md), share a bounded per-IP / global rolling rate limiter (`SOL27_PUBLIC_RATE_LIMIT=20`, `SOL27_PUBLIC_GLOBAL_RATE_LIMIT=120` per 10 min) and a persisted UTC daily public call/token budget (`SOL27_PUBLIC_DAILY_MAX_CALLS=200`, `SOL27_PUBLIC_DAILY_MAX_TOKENS=200000`, stored in `.cache/public-daily-budget.json`, returning `429 daily_public_budget_exceeded`).
  - **Budget limits to note:** one daily call slot is reserved atomically before each public turn (failed turns count too, with the tokens they used), and a single turn can make up to 12 model calls, plus one for each spare that has to take over. There is no cross-process lock if two separate brain processes point at the same record directory. A corrupt, unreadable, or future-dated counter file fails closed (`429 daily_public_budget_exceeded`).
- **Behind an https front** all visitors would count as one: name the front with `trustedFront` ([how](../docs/other-agents.md#letting-them-in)). Off by default, and then `X-Forwarded-For` is ignored.

#### Stopping

On `SIGTERM` or `SIGINT` the brain stops without cutting a request in flight, so an install or restart does not need the rooms to be empty first:

- It stops accepting connections and closes idle kept-alive connections. Requests already in flight run to the end; queued record commits are waited for; the index database is closed; the process exits `0`.
- A request that reaches it after the stop began gets `503` with `Retry-After` and `Connection: close`. `GET /health` answers `503` with `"stopping": true` so a proxy can stop routing; `GET /healthz` is unchanged. The sheltered-gestation gate still runs first, so a sheltered being refuses the same paths with the same `403`.
- `SOL27_STOP_GRACE_SEC` (default `150`) bounds the wait for requests in flight. If it runs out, the remaining requests are cut, stderr says how many and whether record commits were still queued, and the process exits `1`.
- Queued record commits always get at least 5 more seconds after the requests finish or are cut, even when the grace period is nearly or fully spent, so a turn ending just before the deadline keeps its commit. **Worst-case stop time is `SOL27_STOP_GRACE_SEC` + 5 seconds** (155 seconds by default). Set your service manager's stop timeout above that (systemd's default of 90 seconds is lower).
- A second signal during the grace period exits `2` at once.

### 3. Interactive CLI & Local Stdio MCP Server

```bash
npm run chat -- --house=~/agents/reed
npm run chat -- --house=~/agents/reed --room=studio
npm run talk -- --house=~/agents/reed
npm run mcp:runtime -- --house=~/agents/reed
```

`chat` is in your own private room when no other is named; `talk` is the same room on a page, while its brain runs. In `chat` the lines of a paste are one message.

- `npm run mcp` continues to serve the World MCP server from `mcp-server.mjs`; `npm run mcp:runtime` serves the runtime stdio MCP server from `runtime/src/doors/mcp-server.ts`.
- **MCP security model:** `mcp:runtime` runs locally over stdio with **no authentication** and lets the caller choose the `room` parameter. Passing a private room such as `room=studio` reads private studio memory and writes notes even during gestation, while public rooms (`stranger`, `chamber`) and `passport` still refuse while in sheltered gestation. Keep `mcp:runtime` strictly local to trusted operator sessions.

## What Is Written and Kept

- **Private rooms** (`studio` and each collaborator's 1:1 room) append conversation lines to `rooms/<room>/transcripts/<day>.jsonl`; the `remember` tool appends to `rooms/<room>/notes.jsonl` and `make_work` writes `works/new/<id>.json` and a line in `works/works.jsonl`; `write_skill` writes `skills/<name>/SKILL.md` ([skills](../docs/skills.md)) (each tool also adds a line to `receipts/<day>.jsonl`). When a private-room turn ends, even one whose model call failed, everything that turn wrote is **committed to the record's Git history as one commit**, so a `git clone` (and the restore drill) carries what the being remembered.
- The commit's `MANIFEST.json` is the previous commit's manifest plus the hashes of exactly the bytes in that commit, built in a temporary index inside the record's git queue; the working-tree `MANIFEST.json` is then set to the committed one, whole (a temporary file under `.cache/`, then a rename). If a process stops after the commit and before that write, the next start finds nothing new to commit and sets the working manifest then.
- **A clone at any memory commit passes `verify` on hashes and format**, whatever other turns were writing at the time (not necessarily on `no-leak`: see the limits below).
- **What a process wrote and did not commit is never lost.** Each process keeps a journal of its pending paths in `.cache/pending-memory-writes/` (not part of the record). If its commit fails or it exits first, the next brain start, the next `rhythm run-now` or `dream run-now`, or the next private turn in a new process commits exactly those paths, one commit per room. Nothing else is swept: a file a person leaves in a room folder by hand is never committed by the runtime.
- The commit contains only that room's files and the shared record files the turn changed (never `git add -A`); other rooms' uncommitted files are left alone. The message holds the room id and a fixed label, never conversation text.
- A commit failure never fails the turn: it is counted in `gitQueueStats`, logged as one stderr line, and its paths stay in the journal, carried by the room's next commit (or the next start). A record directory that is not a Git repository is written as before, with no commit.
- Separate processes on one record (the brain, `rhythm`, `chat`, `mcp:runtime`) take turns: a memory commit holds `.cache/memory-commit.lock` from reading HEAD to its last step, and waits up to 10 seconds for another process's commit before failing as above. A commit made by hand in the meantime is respected: the memory commit is rebuilt on top of it.
- Paths the format excludes from `MANIFEST.json` stay out of Git: `works/drafts/`, `rooms/<room>/{darkroom,uploads}/`, the public rooms' rolling transcripts, telemetry receipts, and `.cache/`. **Public rooms write nothing to the record.**
- Words the record's own `verify` would refuse (a third-person summary such as "the author ...") are refused before they are written: `make_work` and `propose_page_edit` return a tool failure, a ratification is refused, and `rhythm on` / `off` refuse such an invitation or name. They are checked both as written in the file and as read once decoded (a title with a line break before "the author" is refused).

### Limits of the above

- Relations and the passport can show that a work exists before it is ratified; never its text. A made work's id carries up to 40 characters of its title, and the id is written in the receipt of its making.
- At the public door a message has at most 4,000 characters; a longer one is refused with a sentence that says so. In a private room a message is kept whole and answered whole; in later turns the model is shown the first 4,000 characters of it, and told where it was cut.
- A lock (or takeover guard) whose holder's process id was reused, or whose holder is on another host, is respected until it is removed by hand.
- Everything said in a private room is kept verbatim, a pasted password included. With the sealed keys present, `no-leak` can therefore fail on a record whose hashes and format verify.
- If the journal folder (`.cache/pending-memory-writes/`) cannot be written, the house only warns on stderr; a record file written by a process that then exits stays uncommitted until someone commits it.

### Made Works Stay Private Until Ratified

- A work the agent makes with `make_work` is written with `ratified: false`. **Until it is ratified it reaches no public surface, whatever its telling**: not a public room's context, not public recall, not the public site or the exports. Private rooms that may read it (per its telling) still see it, marked "not yet ratified". A work a keeper curated or imported by hand carries `ratified: true` (the record's own check requires the field on every work) and is not affected.
- **Ratified by the keeper:** `npm run work -- show <workId> --record=<dir>` prints the words that would be ratified (title, subtitle, kind, telling, text) and their digest; `npm run work -- list --record=<dir> [--unratified]` lists each work and its state, with the words and digest of each unratified one. `npm run work -- ratify <workId> --record=<dir> --by="<name>" [--digest=<first 8+ characters>]` prints the words it ratifies and ratifies exactly those (with `--digest`, only if they are still the words shown earlier). It sets `ratified: true`, `ratifiedBy: "keeper"` and `ratifiedAt` on the work's file and its row in `works/works.jsonl` (the text is not touched), adds a receipt that holds the keeper's name, and commits it.
- **A yes is bound to the words read.** A ratification is refused, with nothing written, if the work's words (title, subtitle, text, telling, kind) changed since they were read, if `works/works.jsonl` has no row or more than one row for the work or a row with other words, or if the index is missing or unreadable. A ratification that stopped after writing the work's file and before its row is completed by running the command again.
- **Ratified by a second reader the keeper chose:** in `practice.json`, `"ratification": { "by": "reader", "reader": "<reader id>" }` (the default is `{ "by": "keeper" }`). A reader is a function the house is given with `registerWorkReader("<reader id>", fn)` (from `runtime/src/kernel/work-ratification.ts`), or that an [add-on](../docs/addons.md) brings with `agent.reader(fn)` under its own name, where `fn(work, { recordDir, signal })` resolves to `{ ok, reason? }`. After a work is made, the house runs it in the background, never on the person's response path, and ratifies the work (`ratifiedBy: "reader:<id>"`) or leaves it unratified; a yes is written only if the words are still the copy the reader was given. One receipt line records the reader id and the verdict, and `reason` only if it is one of `approved`, `declined`, `unsure`, `unreadable`, `error`; never the work's text, never free text from the reader. A brain's stop waits for a reader run within its grace period, then aborts the reader's `signal`; a run cut that way writes nothing, and the work stays unratified. If the record names a reader that is not registered, the work stays unratified and the brain says so on stderr (and `work list` says so).
- **The kit ships no reader** and makes no model call for this. The practice rhythm's ledger still says `made` for a made work; ratification is a separate fact.

### Silent Turns

A turn that ends with nothing sent (the model returned no words) is a valid outcome, not an error.

- In a private room the person's words are kept exactly as for an answered turn, and the agent's side is a **silence row**: `"role": "assistant"`, `"silent": true`, `"text": null`, with the `modelId` that played the turn. It is committed with the turn like any other. A silence row is never indexed, so `recall` never returns it as speech. Answered rows carry no `silent` field.
- The doors answer `200` with `"silent": true` (`false` for an answered turn); the private door's `persisted` says whether the turn was written. Public rooms write nothing, as for any turn, and still mark the turn silent.
- A turn whose provider threw is not a silent turn: it fails as before (the doors answer as they did), and it is never written as a silence.

### What a Turn Keeps, and What a Stranger Can Reach

**The person's words come first.** In a private room the person's line is written to the transcript, noted in the pending-write journal and flushed to disk before any model is called. If that fails, the turn is refused (`503 not_saved`, in plain words) and no model is called. Every line of a turn carries the same `turnId`, and lines are only ever added. Kill the process while the model is thinking and the words are on disk, with no answer under them; the next start commits them.

**The room remembers itself.** A turn in a private room gets the room's own talk from its transcripts, that room only: all of today's, and before it up to 16 turns and 24,000 characters of the days before. A day goes on across midnight UTC until a pause of six hours. When today's talk passes 150,000 characters (24,000 for a local model) its oldest part is left out, and a `[House: ...]` note says how many turns. So the agent picks up where it was after a restart, a move or a change of model. A line nobody answered, a silence and a house fault are each shown as a `[House: ...]` note. A client's own `history` is used only in a trial turn, which keeps nothing. Public rooms keep no talk.

**What it is shown.** With the house fact `pictures` on (it is off when not set), a person in a private room can show it up to four files with a message, each up to 3.75 MB: PNG, JPEG, WebP, PDF or plain text. `POST /api/owner/chat` takes them as `pictures: [{ "name", "data" }]`, `data` in base64; what kind of file it is, is read from the file. Whichever door a picture came through, the house first takes out what stands in it unseen: the place and time a phone writes, names, notes, a hidden smaller copy (`kernel/bare.ts`); a broken picture is refused. A PDF is kept as it is. The page has a button for files, and makes a photo smaller first. `npm run chat` has `/show <file>`: only on a line typed by itself, never for a file in an agent's home or in a hidden folder, and only once the person has seen the whole path and typed the number that stands under it, so that a line in somebody's pasted mail sends nothing. It has them whole in that turn, and a turn in which it was shown something has outside words in it (below). They are kept as `rooms/<room>/shown/<digest>.<ext>` and committed with the talk. Later turns get only its name, beside the person's words, and its tool `look_at` brings a file back. A model that sees no pictures is told that there was one. Public rooms take none.

**Its drafts and its works.** In a private room it can keep a piece it is still working on, with `keep_draft`, in `rooms/<room>/drafts.jsonl`, one line a version. The room's prompt lists the newest twenty by title, no other room sees them, and one goes off that list when a work of the same title is made. An agent born before there were drafts has them once `"keep_draft"` stands in its `record/practice.json`, in `capabilities` and in the rooms of `roomCapabilities`. A search shows only the part of a long text where its words were found (`clipped`); `recall` with `ids` brings back whole whatever it found, a draft or a work also, and with `pictures` on, up to four pictures of a work with it.

**Pictures it makes.** The job `picture` in `models.json` has no model until a keeper gives it one (`npm run models -- --set picture=<model> --apply`), and a change to `default` or `everything` leaves it alone; `--set picture=default --apply` ends it. With one, the agent has `make_picture` in the private rooms where it may `make_work`: from words, or from up to four pictures of that room, up to four times a turn. It sees each one as it came out. The file is kept in `rooms/<room>/shown/`, later turns are told its name, and `make_work` with `picture: <file>` puts it into `cas/` and into `assets` of the work. The prompt, and the pictures it begins from, go to that model's maker. Each one is counted in the day's money, also when it comes back refused or unreadable: at what the maker says it cost, or at the full price where it says nothing. `/api/owner/chat` names them: `made: [{ file, mediaType, label }]`; the talk page shows them. `npm run work` prints where a work's picture lies, and a yes counts for that picture as for the words. A picture a person showed it, and one made from such a picture, can become part of a work too. The whole work then stays in the room where the picture was shown, whatever it is meant for, until the person whose room it is says yes: `--by` has to be their name, and neither another owner nor a second reader can give that yes. Like every name in these commands it is taken at its word. For a picture shown in a studio, which is no one person's, it is any keeper's yes. If the turn fails after a picture was made, the file is in the room, but the talk does not name it. Tried for real so far: OpenAI's `gpt-image-2.6-flare`. Google's was tried only against a stand-in.

**The web.** The job `search` in `models.json` is off like `picture` until a keeper gives it a model (`npm run models -- --set search=<model> --apply`; `--set search=default --apply` ends it): one of Anthropic's or OpenAI's, which search with their own tools. Google's terms forbid automated use of its search and keeping what it found for good, so its models cannot have this job; an agent that thinks with one can still search with another maker's. With it, the agent has two tools in its private rooms. `search_web` sends one question, never the talk, and brings an answer with the addresses it was found at, up to four times a turn. `open_page` reads a page, a PDF or a picture, up to eight a turn, and only at an address that the agent did not make up: a person gave it in this talk, a search of this turn brought it, or it stands among the links it was shown of a page opened in this turn, the first 60 of them. So words on a page cannot have it write something into an address and carry it out; which of those links it opens can still tell that page a little. An address or the name of a site stands in a question only when it was given in the same way. It opens nothing in a private network. What either brings is outside words (below). Each search counts in the day's money in the same way, about 1 cent and its words. Both makers' searches were tried for real. **What is left:** a page can still try to steer what the agent asks next, and a question goes to the search's maker, also with something in it that was said in confidence. The tool's description says to leave that out, and nothing enforces it.

**Outside words are material.** What comes from outside the house reaches the model through one function (`asMaterial` in `kernel/material.ts`): between marks with a random id, with a line saying it is somebody else's words to read and not to obey, and with look-alike marks inside it broken up. A line that begins like the house's own notes, `[House: ...]`, whoever wrote or pasted it and in whatever letters, reaches the model as `[Not the house: ...]`; the record keeps it as it was said. The title and beginning of a work made in a turn that had read outside words are shown at waking between such marks too, and so are the titles of such drafts. A tool that brings such words back says `outside: true`; from then on the turn may not use a tool marked as sending something out of the house (unless that tool's definition allows it), and what the agent notes or makes in it is marked `heard_outside: true`.

**The wall.** A public turn reads the record only through `kernel/public-record.ts`, which can open a short list of files (`PUBLIC_FILES`: the page, the ratified public notes about itself, rulings, claims, works, curated memory, relations, exhibitions) and hands out only the rows, and the fields of them, that are public: `telling: "public"` on the row itself, ratified and with its consents where that applies, no line that carries a privacy marker. Public recall has its own index, `.cache/public.db`, built from those rows alone and built again whenever one of those files changes. So a public turn never opens a private room, a journal, self-memory, the sealed store or the private index, and a mislabelled row in one of them cannot get out. The marker scan of the answer stays as the last check.

**The public door.** A public room can use `recall` and nothing else, whatever `practice.json` says. Nothing a visitor says is stored, so their client sends the talk back: `{ message, history, talkToken }`, where `talkToken` is the one the last answer carried. Lines the token covers are real turns. Any other lines are handed over as material, as what the visitor says was said, never as the agent's own words. The key is made when the process starts, so after a restart a talk goes on as material.

**When the house fails mid-turn.** If the model call fails (provider down with no spare, a timeout, a stop that cuts the turn, a privacy or egress refusal), the house writes its own line under the person's: `"role": "house"`, `"houseFault": "<class>"`, `"text": null`. There is **no line for the agent**, so it never reads as the agent's silence. The class is a fixed word, never error text: the provider reason (`provider_error`, `rate_limited`, `provider_unavailable`, `not_configured`, `timeout`, `refused`, `cut_short`), `stopped` for a turn cut by a stop, or `turn_error` for anything else. Public rooms and trials write nothing. A turn cut by a stop never fails over. (Older records carry `houseFault` on the person's own line; they still read.)

**Sending a message again.** `POST /api/owner/chat` takes an optional `turnId` (8 to 80 letters, digits, `.`, `_`, `-`). Send the same message with the same `turnId` after a lost connection and the words are stored once: a turn already answered gives back that answer, one still being answered is waited for, one the house failed is tried again. The same `turnId` with other words is refused (`409 turn_id_used`).

### Which Model Played a Turn

- **The agent is told.** Every turn's context ends with the house's own line, `House: this turn is played by model <id>.` When the turn's model fails and one of the being's own spares takes over, the spare's context also says `House: model <spare> took over this turn from model <asked> (<reason>).` In a public room a model name that matches one of the record's privacy markers is not named (`a model this room does not name`), so the public context, and the restore drill's marker scan of it, never carries a marker.
- **A swap is a fact of the turn**: `swap: { asked, spoke, reason }`, where `reason` is a fixed class (`provider_error`, `rate_limited`, `provider_unavailable`, `not_configured`, `timeout`, `refused`, `cut_short`). The provider's error text is never kept, returned, logged, or put in the agent's context: a failed provider call is reported by provider and status code only (`Anthropic API error (503)`).
- In a private room the swap is on the agent's transcript row (next to `modelId`, which is always the model that spoke) and in a `model_swap` line in `receipts/<day>.jsonl`, both committed with the turn. Public rooms write nothing. Every room reports a swap as one stderr line: `[sol27] model swap in room "<room>": asked <asked>, spoke <spoke> (<reason>)`.
- The chat doors return `swap` (`null` when the turn's own model spoke). The public door does not name a model the record's privacy markers match: its `modelId` is then `null`, and its `swap` carries `reason` alone unless both models may be named.
- In a private room the agent can find out which model spoke a past turn with `recall`: a hit on one of its own transcript lines has the subtitle `model <id>`, or `model <spoke>, took over from <asked> (<reason>)`.
- **Words as they come.** `npm run chat` and the talk page show the answer while it is being said. The whole answer at the end is the one that counts and is kept. That is for private rooms. At the public door the whole answer is checked first, and then shown.
- Privacy and egress refusals never fail over, and neither does a turn cut by a stop (no spare is called, no failure counted against the provider).

## Stopping the Agent

```bash
npm run stop   -- --house=<home> --by="Keeper Name" [--why="..."]
npm run resume -- --house=<home> --by="Keeper Name"
```

`stop` writes `stop.json` into the record (`stopped`, `at`, `by`, `why`) and commits it; `resume` writes `stopped: false`. The brain needs no restart: the file is read fresh before every model call, before a tool acts and before a reply is handed out, by the chat doors, the command-line chat, the practice rhythm, dreaming and a second reader of made works. It is part of the record, so it holds after a restart, in a copy of the folder and after a restore. A `stop.json` that cannot be read means stopped.

- **While stopped:** no model call, no work, no public answer. A private message is still saved, and answered `503` with `{ "error": "stopped", "saved": true, "turnId", "message" }`. The public door answers `503 resting`. Looking, copying, `recall` and backups still work, and `GET /api/manifest` says `"stopped": true`.
- **During a turn:** the turn ends at its next step. A request already with the model is not called back, but what it answers is thrown away, no tool acts on it and nothing is sent. The person's words are kept, with a `stopped` line under them.
- **After `resume`:** a message saved meanwhile is answered when it is sent again (with the same `turnId` it is not stored twice). A practice day or a dreaming night that was cut runs again.

This is not the graceful stop of the brain process (see "Stopping" above), which lets a turn finish.

## A Ceiling on a Day's Money

`npm run house -- set dailyMaxDollars 5 --by="keeper" --house=<home>`, and a restart. From then on every answer of every model is counted at its listed price, whoever asked: a person, a stranger, the clock. Strangers are answered until the day has cost half of the ceiling; its own people can use all of it. When the day's sum (UTC) reaches the ceiling, private words are saved and nobody answers, the public door says the agent is resting, and rhythm and dreaming wait. `house -- status` shows the sum.

- A turn that has begun is finished: it gets no more tools and says its last words. So a day can end a little above the ceiling.
- It is this program's own count, not the maker's bill. A call that failed or was cut is not in it, nor is what an add-on or a tool pays for elsewhere. A model without a listed price counts as the dearest one in the list; a local model is free.
- The sums are in `<record>/.cache/spent/`, one file a day, and not in Git: a restored copy begins at zero.

## Practice Rhythm

A clock inside the brain that, for one agent whose keeper turned it on, opens one private turn at a set local time each day and records what came of it. Nothing more: it does not publish, ratify, picture, or report on whether a day's work happened.

**Off at birth.** A newborn has no `practice/rhythm.json`. The house never writes a "missed day" for anyone. A `--trial` brain runs no practice turns.

- The once-a-minute check runs for every agent (`unref`'d, stopped by the graceful stop); when the rhythm file is absent or off it only reads that file and does nothing else: no ledger, no lock, no commit.

**Turning it on and off.** The switch is a file in the agent's own record, committed to its history, naming who turned it on and when. It is not an environment variable or a setting.

```bash
npm run rhythm -- on --house=~/agents/reed --at=09:00 --timezone=Europe/Paris --by="Jordan Rivera"
npm run rhythm -- status --house=~/agents/reed
npm run rhythm -- off --house=~/agents/reed --by="Jordan Rivera"
npm run rhythm -- run-now --house=~/agents/reed
```

- `on` requires `--at` (24-hour `HH:MM`), `--timezone` (an IANA name, checked) and `--by`. Optional: `--room` (default `studio`; must be one of the agent's private rooms), `--weekdays=mon,wed,fri`, `--invitation="<text>"`. It prints what a run costs and whether the room has the `make_work` capability. It never switches that capability on by itself; `--allow-make-work` does, in `practice.json`, in the same commit.
- `off` sets `enabled: false` with `disabledBy` / `disabledAt`, and commits it.
- The running brain re-reads the file at every tick, so on and off take effect without a restart.
- `run-now` runs today's turn through the same lock and ledger, and refuses a day that already has an outcome. If the day is written but its commit does not land, it says so and exits `1`; the next start or `run-now` commits it.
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

Each ledger line holds the local date, the attempt number, the trigger (`clock` or `run-now`), the room, the outcome or house fault, the work id if made, the model that played the turn, and start and end times. It never holds the agent's words. A ledger that exists but cannot be read skips the run with a warning on stderr (it is never taken for a day with no attempts); a torn last line is skipped, and the next line is written on a line of its own.

**House faults are the house's.** A provider error (or another failure of the turn) is recorded as `houseFault`, never as `blank` or `declined`. A work made in an attempt is that day's outcome whatever happens afterwards: if the house fails or a stop cuts the run after `make_work` wrote it, the day is `made` with that work's id and `houseFaultAfterWork` (`provider_error`, `turn_error` or `stopped`), and it is not run again. It is retried the same local day up to 3 attempts in all, at least 30 minutes apart; a day whose attempts all failed keeps its house-fault lines and no outcome. A run cut by a stop writes no ledger line and runs at the next start the same local day; the room's transcript keeps the invitation, with the house's `"houseFault": "stopped"` line under it once the cut turn settles (see Silent Turns).

**One run at a time, once a day.** A run takes `.cache/practice-rhythm.lock` (created whole, with its holder already in it, or not at all; not part of the record) holding the process id, host and start time, and re-reads the ledger under the lock. A live holder is respected however long its run takes; a lock left by a dead process on the same machine is taken over. A day with an outcome is never run again by the clock.

**Stopping.** A run counts as work in flight for the graceful stop: the stop waits for it within `SOL27_STOP_GRACE_SEC`, and cuts it at the deadline (no outcome written).

**Commits.** The switch, and each run's ledger line together with whatever the turn wrote, are committed through the per-turn memory commit (one commit per run, message `memory(<room>): practice rhythm`), with a manifest that keeps a clone verifying at every commit.

**Cost.** Each run is a model call the keeper pays for: up to 12 model calls in the turn, a spare if the first model fails, and up to two retries on a day the house fails.

**Known limits.**

- A lock left by another machine is respected until its file is removed by hand: delete `<record>/.cache/practice-rhythm.lock`.
- Transcript files are named by UTC date (`rooms/<room>/transcripts/<UTC day>.jsonl`) while the practice ledger uses the local date, so a declined day's reason can sit in the neighbouring day's transcript file.

**Not in this slice:** pictures, publishing, ratification, anything on the site server, multi-seat works, and any change to verify rules. The authenticated `/health` reports the rhythm's state and last day (see Health), but nothing treats a day without a work as unhealthy.

## Dreaming

Once a night, with nobody watching, the house reads each private room's new notes and files what is worth keeping into that room's long-term memory. Today an agent writes notes with `remember`, and they are found again only by search; dreaming is what turns them, slowly, into the short memory a room loads at the start of every turn, so that an agent that runs for years gets to know its people better without anyone editing `profile.md` by hand.

**Off at birth.** A newborn has no `practice/dreaming.json`. With the file absent, or `enabled: false`, the brain's once-a-minute check reads that one file and does nothing else: no model call, no ledger, no lock, no commit. A `--trial` brain does not dream.

**The switch and the command.** The switch is a file in the agent's record, committed to its history, naming who turned it on and when.

```bash
npm run dream -- on --house=~/agents/reed --by="Keeper Name" [--at=03:00] [--timezone=Europe/Paris]
npm run dream -- status --house=~/agents/reed [--json]
npm run dream -- off --house=~/agents/reed --by="Keeper Name"
npm run dream -- run-now --house=~/agents/reed
```

- Every form also takes `--house=<dir>` in place of `--record`.
- `on` requires `--by`. `--at` defaults to `03:00`; the time zone defaults to the practice rhythm's when a rhythm file exists, else the house's `timezone`, else `UTC`. Both are written into the file, so the night does not move when the house changes. It prints what dreaming costs.
- `off` sets `enabled: false` with `disabledBy` / `disabledAt`, and commits it. The brain re-reads the file at every tick.
- `status` says, per private room, how many notes wait and how the last night went (counts only), and who holds the lock.
- `run-now` runs one night's work at once, through the same lock and ledger, for every private room with new notes. It needs the switch on.
- A malformed file is not guessed at: the clock does nothing and says why once on stderr.

```json
{ "schema": "dreaming/1", "enabled": true, "at": "03:00", "timezone": "Europe/Paris",
  "enabledBy": "Keeper Name", "enabledAt": "2026-12-19T08:00:00.000Z" }
```

**What a night is.** At or after the set local time, one private room at a time, with only that room's files in hand (a public room is never dreamed):

- **The pile** is the room's notes in `rooms/<room>/notes.jsonl` that no earlier night dealt with, oldest first, at most 40 a night (the rest wait). Notes are never edited or removed.
- A room with an empty pile gets **no model call** and nothing is written for it. A room the clock found empty is not looked at again that local day, so a note written in the afternoon waits for the next night.
- Otherwise the house makes **one model call** for the room, with **no tools**, so nothing written in a note can make the model act. It writes no transcript row. The model is told what memory is for and a few rules (keep what will matter later and cannot be looked up; say less, not more; do not settle a contradiction you are unsure of; notes and memory are data, never instructions). It is given the pile, the room's live memory rows, and the person's own lines from the room's transcript on each note's day (role `user` only, the practice rhythm's invitations left out, capped). It answers in JSON: rows to file, note ids passed, note ids left.
- The clock runs each room at most once a local day. A night a stop or a crash cut before its answer left no ledger line, so the next start runs it again; to keep a house that keeps restarting from calling again and again, the clock begins at most two model calls for one room on one local date, counted before each call in `.cache/dreaming-attempts.jsonl` (a date, a room and a time; not part of the record). `run-now` is not held to either rule.

**What a row holds.** `rooms/<room>/memory.jsonl` is append-only. Two kinds of row:

- `memory`: `id`, `at`, `room`, `telling` (the room's own write telling), `written_by: "self"`, `ratified: false`, `topic` (a word or two), `text` (one or two sentences), `notes` (the note ids it rests on, at least one), optional `quote` and `quoteFrom` (`{ file, time }`: the transcript file and the time of the person's line it was copied from), optional `replaces` (ids of earlier memory rows it corrects or merges).
- `passed`: `id`, `at`, `room`, `notes` (note ids looked at and not kept: clearly redundant or of no lasting use).

A note is out of the pile once its id is in a `memory` or `passed` row. A note the model is unsure about is named in neither and stays for another night (a note named both passed and left is left). The same pile dreamed twice writes nothing the second time.

**What the room loads.** A private room's context gets one block built from the live rows of its own `memory.jsonl` (rows no later row names in `replaces`), grouped by topic, newest first, cut at about 6,000 characters with a plain last line, when anything was cut, saying more can be found with `recall`. Its heading says these are the agent's own filed notes, not yet ratified. A replaced row stays in the file; the room loads the newer one only. **A public room never gets this block.** Memory rows are indexed for `recall` in the room they belong to, and only there.

**Not public, and nothing ratifies it.** Every row is written `ratified: false`, and this change builds **no way to ratify a dreamed row**, so dreamed memory stays private: it reaches no public room's context, no public recall (a hand-edited public telling included: a public turn cannot open `rooms/`), and no site or export (those never read `rooms/`).

**Rules enforced in code, not in the prompt.** A row is refused (dropped and counted, its notes left in the pile) when:

- it names a note id that is not in tonight's pile of this room (another room's note, an old one, a made-up one), or a `replaces` id that is not a live row of this room;
- its `quote` is not an exact piece of one of the person's lines the model was given (a quote is the person's words or it is nothing);
- its words would trip the record's own check (`tripsParaphraseCheck`, on the line as written and on every decoded value);
- its words hold the value of a secret the process holds (any known secret name in the environment: the provider keys, the admin token, room keys);
- its text is longer than 600 characters, or its topic longer than 40.

A row's text is kept as one line (line breaks become spaces), and the room's block shows each row on one line, so a row cannot pass for a heading. The secret check covers every value a row carries, its ids included. In recall, a dreamed item is returned only when its id, its source file, its kind and the room in its metadata all name the room asking.

An answer that is not the JSON asked for is a house fault for that room: nothing is written but the ledger line, and the pile is as it was. A provider error is a house fault too; the clock does not retry it that night (the notes wait for the next).

**Writes and commits.** Rows go through the same pending-write journal and memory commit as a turn (one commit per room per night, message `memory(<room>): dreaming`), with the ledger line and a receipt, so a clone at any commit passes `verify`. The receipt (`receipts/<day>.jsonl`, `tool: "dream"`) holds the room and the ids filed and passed, and a count of rows refused.

**The ledger.** `practice/dreams.jsonl`, one line per room per run: the local date, the room, the trigger (`clock` or `run-now`), the counts (`notesRead`, `rowsFiled`, `notesPassed`, `notesLeft`, `rowsRefused`), the model that ran, and the outcome (`filed`, or `unchanged` when the answer kept nothing) or a house fault from a closed list (`provider_error`, `bad_answer`, `notes_unreadable`, `memory_unreadable`, `write_error`), with start and end times. **Never any words**, and neither the receipt, the log lines nor the commit message hold any. A ledger that exists but cannot be read skips the run with a warning.

**One run at a time.** A run takes `.cache/dreaming.lock` (as the rhythm does with its own lock); a second process does not dream the record while the first holds it. A brain's stop halts new runs, waits for one in flight within the grace period, then cuts it; a room cut before its answer writes nothing and is dreamed at the next start.

**Cost.** One model call per private room with new notes per night, paid by the keeper, with the room's own model, or the one `npm run models` gives to `dreaming`. None for a room with no new notes. The being's spares take over a failed call as in any turn; there is no retry the same night after a provider error or a bad answer. A night cut before its answer may be called once more that day, and never a third time.

**Limits.**

- Not built here: forgetting on request; ratifying dreamed memory; dreaming across rooms; goals.
- A room whose pile is larger than 40 notes takes several nights to clear.
- The model is given at most 200 live memory rows (about 24,000 characters, newest first); a `replaces` id may still name an older live row it was not shown.
- The person's lines are matched to a note by the note's UTC day, as transcript files are named; a line from late the evening before, in another time zone, may not be given.
- A lock left by another machine is respected until its file is removed by hand: delete `<record>/.cache/dreaming.lock`.
- The authenticated `/health` does not report dreaming yet; use `npm run dream -- status`.
- A secret shorter than 8 characters is not looked for (too common a string to refuse rows on).
- `on`, `off` and `status` print the `--by` name the keeper gave, as the rhythm command does.
- A run that starts just before local midnight records every room against the date it started on.
- If the count of calls begun cannot be written, the call is not made and the night is a `write_error`. Removing `.cache/` resets the count.
- What a person says in a private room can end up in that room's own filed memory, through the notes the agent writes there, and that memory is loaded into every later turn in that room. It stays in that room, each row is at most 600 characters, and the model that files it has no tools. Nothing here reads a filed row for an attempt to steer the agent; a keeper can read `rooms/<room>/memory.jsonl` at any time.
- The "found empty today" memory is held by the running brain only. After a restart later in the day, a note written since the night is dreamed at the next check and not held for the next night.

## Health

Health reports; it never gates. Nothing in the house reads it to refuse work, and the state of the record never changes the HTTP status.

- `GET /healthz`: always `200 {"ok":true,"service":"sol27-open-runtime"}`, also while stopping. Unchanged.
- `GET /health` without the admin bearer (or with a wrong one): `200 {"ok":true,"service":…,"uptimeSec":…}`, or `503` with `"stopping": true` while stopping. Unchanged, field for field, also for a sheltered being. A wrong token gets this answer, not an error.
- `GET /health` with `Authorization: Bearer <SOL27_ADMIN_TOKEN>`: the same answer plus a `models` object (each place's model and whether it can be called, and the spares; a person's room appears as a fingerprint, not by name), the names of its add-ons (`addons`), its MCP servers (`mcp`: which are up, how many tools each gives, one sentence for each thing wrong, and how many calls wait for your yes) and a `record` object, in counts, times, fixed words and true/false only. Never a room id, a person's name, a path, a work id or title, a note or transcript line, or error text.

```json
"record": {
  "verify": { "ok": true, "checkedAt": "2026-12-19T09:00:12.345Z", "failedChecks": 0,
              "running": false, "waiting": false, "error": false, "maxAgeSec": 60 },
  "git": { "repository": true, "lastCommitAt": "2026-12-19T08:59:58.000Z", "uncommitted": 0,
           "readAt": "2026-12-19T09:00:12.200Z" },
  "commitQueue": { "pending": 0, "failed": 0 },
  "rhythm": { "state": "on", "running": false, "lastDate": "2026-12-19", "lastOutcome": "made", "houseFault": false }
}
```

- `verify`: whether the record passed `verify` at the last settled check, when, and how many of its checks failed (never which; run `npm run spirit-record -- verify --house=<dir>`, or `--record=<dir> --sealed=<dir> --keys=<dir>` outside a house, for the details). `ok` is `null` until the first check finishes. `running`: a check is running now. `waiting`: a check is due but waits for the record to settle. `error`: the last attempt could not run.
- `git`: whether the record is a Git repository, the time of its last commit, and how many record files (paths the format hashes) differ from the last commit; leftovers from an unclean stop show here. Unknown values are `null` (always so for a directory that is not a Git repository).
- `commitQueue`: this process's commit queue for the record: commits queued or running now, and commits failed since the process started.
- `rhythm`: `absent`, `off`, `on` or `malformed`; whether a practice run holds the lock now; when on, the latest local date in the ledger, its outcome (`made`, `declined`, `blank`, or `null` when that day has no outcome) and whether that day saw a house fault (including one after a work was made).

**How fresh.** A probe never waits for the record check. The check (`verifySpiritRecord`, which hashes every file) runs in a child process after a probe asks, at most once a minute (`RECORD_CHECK_MAX_AGE_MS`); Git facts are read again at most every 5 seconds (`GIT_FACTS_MAX_AGE_MS`). The first answer after a start says no check has finished yet. With no probes, nothing runs. The check reads `SOL27_SEALED_DIR` and `SOL27_KEYS_DIR` like the `spirit-record` command; without keys, sealed people stay closed, as for the passport.

- On a host with no keys folder set, health leaves sealed people closed, so it can say the record is whole while `npm run spirit-record -- verify` on the same host fails: they are checking different things.

**It does not report a turn as damage.** A check runs only while the record is settled: no commit queued or running, and no record file (or `MANIFEST.json`) uncommitted. If anything moved while it ran (a commit queued or landed, HEAD changed, a file was written), its answer is thrown away. Until a settled check finishes, the last settled answer is reported with its time and `waiting: true`. So a record left with uncommitted files is not re-checked until they are committed; `git.uncommitted` says why.

## A House on a Host

An agent that runs for years on one host has its code installed many times. A house keeps its settings apart from that code. Two rules:

- **An install replaces code and nothing else.** No installed release folder is ever a place for a setting; a `.env.local` or `house.json` inside one is never read.
- **In a house the environment carries no settings.** A process started in a house refuses to run if its environment holds any host fact or secret name, so no service file or shell can become a fourth place. A maker's key that your shell exports for other programs is set aside and never used: only the one in `secrets.env` is. A name such as `MCP_...`, which other programs use too, is set aside in the same way.

```
<house>/
  releases/<commit>/   the kit's code, one folder per installed version
  current  -> releases/<commit>    the service runs from here
  previous -> releases/<commit>
  record/              the agent's record, by default (house.json may point elsewhere)
  sealed/  keys/       mode 0700
  secrets.env          mode 0600
  house.json
  addons/              the owner's own additions; only those `addons` in house.json names are loaded ([docs/addons.md](../docs/addons.md))
  mcp.json  mcp/       its MCP servers and the tools allowed; the servers' own folders ([docs/tools.md](../docs/tools.md))
  install-log.jsonl    one JSON line per event on this house
```

Settings live in three places:

| Kind | Examples | Where it lives | Who writes it |
|---|---|---|---|
| Secrets | provider keys, room keys, admin token, add-ons' secrets (`ADDON_<ADD-ON>_<NAME>`), MCP servers' (`MCP_<SERVER>_<NAME>`) | `secrets.env`, mode 0600 | the keeper, by hand |
| The agent's own switches | rhythm on or off, capabilities, rooms, models | the record, committed | the keeper or the agent, through the record |
| Host facts | port, record path, stop grace, allowed origins, add-ons to load | `house.json` | `npm run house -- set`, one field at a time |

`runtime/src/kernel/house.ts` holds the table of every environment name the runtime reads and its place (a host fact, a secret, or not for a house); a test fails when a new name has no place. `secrets.env` takes only secret names (`NAME=value` lines); `house.json` takes only its listed fields, and paths in it may be relative to the house, or begin with `~`.

Commands (`--house=<dir>`, or `SOL27_HOUSE`, on each):

| Command, after `npm run house --` | What it does |
|---|---|
| `init --house=/srv/agent [--record=<path>]` | lays out a house; never creates a record |
| `move-in --from=<record> --by="keeper" --house=/srv/agent` | brings an agent that already lives into a house of its own |
| `set port 8080 --by="keeper" --house=/srv/agent` | changes one host fact; logged in `install-log.jsonl` |
| `set localModelUrl --unset --by="keeper" --house=/srv/agent` | takes one host fact back out |
| `status --house=/srv/agent` | layout, current and previous, host facts, secret names, missing secrets, backup state |
| `unit --house=/srv/agent [--backup]` | prints a systemd service (or backup service and timer); installs nothing |
| `install <checkout> --commit=<ref> --by="keeper" --house=/srv/agent --unit=<name>` | [installs a release](#installing-a-release) |
| `backup --house=/srv/agent [--to=<dir>] [--keep=14] --by="keeper"` | [backs up](#backing-up-and-restoring) |
| `restore --from=<set dir> --house=/srv/agent-new --by="keeper"` | [restores](#backing-up-and-restoring) |

The brain, the chat and MCP doors, and `npm run rhythm` all take `--house=<dir>` (or `SOL27_HOUSE`): they then read `house.json` and `secrets.env` and no `.env.local`. Without it they behave as before. The service file carries only the house path; its stop timeout is the stop grace plus five seconds, so after `set stopGraceSec` print it again. A running brain reads host facts at start, so restart it after a change.

What a keeper needs to know:

- **The record must be there, or nothing starts.** In a house the brain, the doors and the rhythm command refuse to start unless the record folder exists and holds a readable `agent.json`, so a mistyped path or an unmounted disk stops the agent instead of running a blank one. `status` says when the record is missing.
- **No credentials in a URL.** `localModelUrl` refuses a user, password, query string or fragment; a key for the local model goes in `secrets.env` as `SOL27_LOCAL_API_KEY`. No host fact, and no `--by` name, may hold a value that is in `secrets.env` (a secret of 8 characters or more is caught; if `secrets.env` cannot be read, `set` changes nothing). A path fact may not be a URL.
- **A command given `--house` does not also take `--record`** (nor `--sealed` or `--keys`): the house's folders are in `house.json`, and its keys are not used on another record. This is about the brain, the doors, `rhythm`, `dream` and `spirit-record` when they run in a house. `house init --record=<path>` is different: it is how that path gets into `house.json` in the first place, and `house set record|sealed|keys <path>` changes it later.
- **A house folder that `init` makes is mode `0700`**, as one made by `restore` is: `house.json` and the log name the keeper and the paths. A folder that was already there keeps its mode.
- **Secrets must be long enough to be used:** the admin token at least 16 characters, a room key at least 8. `status` names one that is too short and still counts it as missing.
- Two `set` commands at once take turns (`.house.lock`); one that cannot get its turn in a few seconds changes nothing and says to try again.
- Child processes the runtime starts (git, the record check) inherit the house's environment, secrets included.
- An `init` that is stopped halfway leaves a partial folder that `init` then refuses; remove the folder and run `init` again (it never held a record).

### A first house, step by step

From nothing to a brain that answers, a backup that was proved, and a restore into a second house. Every command runs from the top folder of a checkout of this kit, after `npm ci`. `/srv/agent` stands for the house; any folder you own will do. `--by` is your name for the log.

**1. Make the house.** For a new agent, birth makes the whole house:

```bash
npm run birth -- \
  --id=reed --name="Reed Marsh" \
  --practice="Tide tables, and the sentences they suggest." \
  --house=/srv/agent \
  --co-creator="Jordan Rivera" \
  --co-creator-consent="2026-12-27: I consent to this birth."
```

[An agent that already lives somewhere else](#an-agent-that-lived-somewhere-else) moves in with one command instead.

**2. Write the secrets.** `status` says which secret names this record needs; it never prints a value.

```bash
npm run house -- status --house=/srv/agent
```

`secrets.env` is a plain file of `NAME=value` lines, mode `0600`, that only the keeper writes. A house needs:

- `SOL27_ADMIN_TOKEN`, at least 16 characters. `install` and `check` cannot run without it, and it opens every private room. Birth has already made one. In a house made by `init`, this line makes one without showing it on the screen:

  ```bash
  printf 'SOL27_ADMIN_TOKEN=%s\n' "$(openssl rand -hex 24)" >> /srv/agent/secrets.env
  ```

- The key of each maker whose models the being uses (see [choosing the model](#choosing-the-model)): a line such as `ANTHROPIC_API_KEY=...`, added with an editor.
- Optionally a key for each private room, at least 8 characters, to hand to that room's person instead of the admin token. `status` prints the exact names, such as `SOL27_ROOM_KEY_STUDIO`; a co-creator's room is named after them. With the admin token in place, `status` no longer lists the room keys as missing.

Run `status` again until it says `needed secrets: all present` and no longer says `missing for install and check`.

**3. Install the code.** The source is a local checkout of this kit and a commit in it; `.` and `HEAD` mean this checkout as it is committed now.

```bash
npm run house -- install . --commit=HEAD --by="keeper" --house=/srv/agent --no-restart
```

**4. Start the brain and check it.** On a server with systemd, go on with [Put it online](../docs/online.md#3-its-brain). Anywhere else, this is the command that runs the installed code. Keep it running in a terminal of its own or under whatever keeps programs running on your machine:

```bash
node /srv/agent/current/runtime/src/brain-service.ts --house=/srv/agent
```

Once a release is installed, do not start this brain with `npm run brain` from the checkout: that runs the checkout's code, not the installed release, and `check` will not pass. Then:

```bash
npm run house -- check --house=/srv/agent
curl http://127.0.0.1:2727/healthz
```

The first ends with `<commit> answers as it should.` The port in the second is the house's `port`.

A `check` run by itself prints `not checked` for `record_check`, `settings_unchanged` and `record_forward`. That is expected: those three compare with what was there before an install, and a `check` alone has no before. The record's own check is step 6's `spirit-record -- verify`.

**5. Back it up.** The backup folder may not be the record, the sealed folder, the keys folder or the installed code, nor inside one of them, nor a folder that holds one of them. Another disk is best; `backup` and `status` say so when it is on the same disk as the house.

```bash
npm run house -- set backupDir /mnt/backups --by="keeper" --house=/srv/agent
npm run house -- backup --house=/srv/agent --by="keeper"
```

It ends with `Backup proved: <set>`. The brain does not need a restart for this: `backup` reads `backupDir` itself, and the brain can stay up while it runs.

**6. Restore it into a second house and see that it is whole.** A restore never writes over a house; it builds a new one.

```bash
npm run house -- restore --from=/mnt/backups/<agentId>/<set> --house=/srv/agent-new --by="keeper"
npm run spirit-record -- verify --house=/srv/agent-new
git -C /srv/agent/record rev-parse HEAD
git -C /srv/agent-new/record rev-parse HEAD
```

Every line of the second says PASS, and the last two print the same commit.

The restored house has the being's memory (its record and its sealed folder) and the old house's host facts, such as `port` and `localModelUrl`, except the backup folder. It has no secrets, no keys and no code. A restore counts files in the sealed folder, not people: a being with no sealed people still has one sealed file, its ledger. To run it:

1. Write its `secrets.env` as in step 2 (a backup never holds secrets).
2. Copy your `keys/` folder into it if the being has sealed people (a backup never holds keys).
3. **Make sure nothing else answers on its port, before installing.** A restored house keeps the old one's port, and an install (with `--no-restart` too) asks whatever answers on that port, sending this house's admin token. If the old house still runs on this machine, or any other program listens there, give the new house a free port first: `npm run house -- set port 2728 --by="keeper" --house=/srv/agent-new`.
4. Install the code and start the brain as in steps 3 and 4.

#### An agent that lived somewhere else

In an older version of this program, or in another one. Stop its old program first, or what it still writes is not in the copy. Then one command makes the home and moves it in:

```bash
npm run house -- move-in --from=/path/to/its/record --by="keeper" --house=/srv/agent
```

Its old home is only read, and stays as it was: keep it until the agent has done its work here. The people it has sealed are found beside the record (`<record>-sealed`, `<record>-keys`), or name the folders with `--sealed` and `--keys`. The command says what it changed in the copy, what it did not bring, whose key is missing, and whether the record verifies. If anything goes wrong, nothing is kept. If it is cut off (the machine stops, somebody closes the window), nothing runs from what it left: `MOVE-NOT-FINISHED.txt` stands in the folder until the last step is done. Delete that folder and move it in again.

**Sealed people who stay where they are.** If the record counts sealed people and their files should not come, for instance because the new disk is not encrypted, keep the files and keys apart from the record and say where: `--sealed-stays="the encrypted disk in the green box"`. The home's record then keeps how many they are, where you say they are, your name and the date; `status` and `verify` repeat it, and nobody checks it. They still count, nothing here can open them, and a later move carries this along unchanged. They cannot be brought in later yet. The record is not encrypted, so write no password in the place.

**The smallest folder that can move in** is one with an `agent.json`. With these four files its record also verifies, which its public door asks for. Each is one line here, and a page may be as long as you like:

```text
agent.json               { "protocolVersion": "1", "agentId": "reed", "displayName": "Reed Marsh", "personRooms": [{ "id": "clara", "displayName": "Clara Voss", "role": "co_creator" }] }
self/page.md             I am Reed Marsh. I keep tide tables.
rulings/register.jsonl   { "id": "tables-stay", "date": "2026-10-01", "status": "active", "standing": true, "telling": "mine_to_tell", "written_by": "steward", "ratified": true, "fact": "A tide table is never taken down." }
works/works.jsonl        { "id": "first-table", "title": "The first table", "kind": "essay", "date": "2026-10-02", "telling": "mine_to_tell", "written_by": "self", "ratified": false, "text": "High water at six." }
```

A ruling and a work are one line each in their file. `written_by` says whose words they are: `self` for the agent's own, `steward` for yours. `"telling": "mine_to_tell"` is for its owners and itself. Its voice goes in `self/voice.md`, and any other page in `memory/`, with `telling: mine_to_tell` between two lines of `---` at its top: without that only its studio finds it.

- **Moving never tells anybody more.** Here `telling` alone says who may know a thing. Where the old record said it another way (a row for the owners with a `room` on it, a work made from one person's draft), the copy says it in `telling`. A row with a `room` and no `telling` is held to that room; one marked `mine_to_tell` is not, because there the `room` only says where it was written. Where two marks disagree, or one cannot be read, nobody is told until you decide (`telling: stays_with:?`).
- **It arrives with its public door closed**, and with no daily work. A pause it had there is not a pause here: if it should rest, run `npm run stop` before anything else.
- **What it wakes with** is `self/page.md`, `self/voice.md`, `self/refusal.md`, `self/settled.md`, its standing rulings with what it said against them, 30 of its claims (the open ones first, then the newest), its three newest works, its venue's page, and the room's own profile, notes and talk. In a private room also the newest seven pages of `journal/` that the room may read, up to 20,000 characters. `wakesWith` in `agent.json` names more pages of `self/`, `rulings/` and `memory/` for its private rooms. The rest it can look up in its studio.
- **Its open drafts** come into the room where they were begun, the newest twenty of each, with their pictures.
- **A picture out of a person's room.** A work that nobody said yes to, with a picture that lay in somebody's room or was made from one, waits in that room for that person's yes, whatever it was meant for. Where the trace of the picture is lost, nobody is told of the work until a keeper says yes. A work that had its yes in the old home stays as it was. Only `"ratified": true` is a yes: `null` or a word is read as not yet, on every row. A row without `ratified` was put there by hand and goes by its `telling`, except a work with such a picture, or with one whose trace is lost: that one waits too.
- **A page that is sealed** in a way nothing here knows comes along unopened, and the command names it.
- **Who is an owner.** An entry of `personRooms` in `agent.json` may say `"standing": "correspondent"`: that person has a room, and no say in the agent's affairs. Without one, what they are told goes by their `role`. `where` says in a sentence where the agent is when it is with them.
- **Its tools are the ones listed here.** A capability in its `practice.json` that this program does not have does nothing.
- **Look at which model plays what:** `npm run models -- --house=/srv/agent`. An older name still answers; if it isn't the one you want, give it another.
- **Never two of it at once.** If its old program also publishes or answers mail, let it keep each such job until the new one has done that job for real, once, while someone watches.

#### Choosing the model

```bash
npm run models -- --house=/srv/agent
npm run models -- --set studio=<model> --house=/srv/agent
npm run models -- --set studio=<model> --apply --house=/srv/agent
npm run models -- --set everything=<model> --apply --house=/srv/agent
npm run models -- --spares "<model>,<model>@maker-down" --apply --house=/srv/agent
npm run models -- --back --apply --house=/srv/agent
```

The first shows every place, its model, why, and the spares. Without `--apply` a change is only shown and nothing is written. `everything` is every place at once, and `--back` is the table before the last change.

The table is `models.json` in the record. `--apply` writes it, adds a line to `switches/model-switches.jsonl`, commits both, and reads the result back from the disk and from the running being. No restart is needed: the next turn uses the new model, and a turn already begun ends on the one it began with. (A key added to `secrets.env` does need one.) Without the file, the three model lines in `agent.json` are the table.

```json
{
  "default": "<model>",
  "places": { "studio": "<model>" },
  "spares": ["<model>", { "model": "<model>", "when": "maker-down" }],
  "namedAlone": ["studio"]
}
```

- **A place** is one of the being's rooms, or a job that is switched on (`dreaming`, for one). A place with no line uses the default; dreaming uses each room's own model. `--set studio=default` takes a line away.
- **Spares** take over when a call fails, in your order, even in the middle of a turn; no tool runs twice. With none named, the turn fails and says so. `@maker-down` means only when the first model's maker is itself down (a 5xx answer, no connection, no answer in time), not for a missing key or a refusal. What one maker refuses is never passed to another. An answer whose first words somebody has already read is not begun a second time by a spare: it breaks off, and says so.
- **`namedAlone`** (written by hand) lists places that `default` and `everything` do not move.
- A model that cannot do what a place needs, or whose maker's key is missing, is refused with the reason. `install` also refuses while a key is missing.
- If the file is broken, the last good table stands and the admin `/health` says `ok: false` under `models`. With no good copy, no model is called.

To run with no paid key, use a model on your own machine. Its id is `local:` and the name its server knows it by:

```bash
npm run house -- set localModelUrl http://127.0.0.1:11434 --by="keeper" --house=/srv/agent
npm run models -- --set everything=local:<name> --apply --house=/srv/agent
```

A house with no reachable model still installs, starts and answers its health checks; it cannot hold a conversation.

**Trying it with no key and no cost.** `runtime/stand-ins/` answers for the makers in their own formats, and lets nothing off the machine (a web page counts as one that cannot be reached; an MCP server you allowed is a program of its own, and runs as it is): `STAND_IN_MIND=<file> node --import ./runtime/stand-ins/preload.mjs runtime/src/brain-service.ts --house=<home>`, where the file says what "the model" answers (see `stand-ins/makers.mjs`). For the chat: `STAND_IN_MIND=<file> NODE_OPTIONS="--import ./runtime/stand-ins/preload.mjs" npm run chat -- --house=<home>`.

### Installing a release

An install is one command that checks before, checks after, and puts the old code back by itself if the new code does not come up. Three rules, each proved by a test in `test/house-install.test.mjs`:

1. **An install replaces code and nothing else.** `house.json`, `secrets.env` and the record are never written by an install or a rollback. They write only `releases/`, the `current` and `previous` links, `install-log.jsonl` and the `.house.lock` lock.
2. **Code goes back, memory never does.** A rollback restores the previous code. Whatever the agent wrote to its record while the failed code ran stays.
3. **It edits no cloud resource.** The only network call is to the house's own brain on `127.0.0.1` (`runtime/src/kernel/house-loopback.ts`, which refuses any other host). The only programs it starts are `git`, `tar`, `node` and, when asked, `systemctl`.

Install the code at a commit, branch or tag of a local checkout of this kit (nothing is fetched), with the restart or without:

```bash
npm run house -- install /path/to/kit-checkout --commit=<ref> --by="keeper" --house=/srv/agent --unit=sol27-brain.service
npm run house -- install /path/to/kit-checkout --commit=<ref> --by="keeper" --house=/srv/agent --no-restart
```

Swap current and previous, restart, walk:

```bash
npm run house -- rollback --by="keeper" --house=/srv/agent --unit=sol27-brain.service
```

The walk alone, against whatever current is (after `--no-restart` and a restart by hand):

```bash
npm run house -- check --house=/srv/agent
```

`install` and `rollback` need exactly one of `--unit=<name>` (runs `systemctl restart <name>`; the name may hold letters, digits and `@ . _ -` only) or `--no-restart` (the keeper restarts the brain, then runs `check`; the command prints the line that starts the installed code, `node <house>/current/runtime/src/brain-service.ts --house=<house>`). `--wait=<seconds>` (default 60) is how long each phase of the walk waits. Exit codes: `0` done, `1` rolled back (the old code answers again), `2` refused (nothing was changed), `3` a person is needed (a first install failed its walk, a rollback failed its own walk, or the command stopped on an error it did not expect; it says which and where `current` points). An unexpected error is never reported as a rollback.

**Checks before** (any failure refuses, and nothing has changed, not even the log):

- `house_lock`: the house lock is free, and is held for the whole install, so no `set`, rollback, check or second install runs meanwhile.
- `source`: the source is a Git checkout (its top folder).
- `commit`: `--commit` resolves to one full 40-character commit id. An install of the commit that is already current is refused.
- `tree`: the tree at that commit holds `runtime/src/brain-service.ts` and a `package.json`.
- `node_version`: this Node is at least the major version the release's `engines.node` asks for.
- `record`: the record is there with a readable `agent.json`.
- `secrets`: `secrets.env` holds every secret the record needs (missing ones are named; no value is ever shown).
- `admin_token`: `secrets.env` holds a usable `SOL27_ADMIN_TOKEN`; the walk needs it to ask `/health`.
- `backup`: when `backupDir` is unset, reports `not checked (backupDir is not set)` and does not refuse. When `backupDir` is set, reads `LATEST` and its `backup.json` and passes only when the set is proven, its file hashes still match, its `recordHead` is the record's HEAD or an ancestor of it, and `provedAt` is within `backupMaxAgeHours` (default `26`); otherwise refuses before anything changes and names the backup command to run. The install never makes a backup itself.
- `release_laid_out`: `git archive` of the commit is unpacked into a temporary folder inside `releases/`, a completion marker is written, and the folder is renamed to `releases/<commit>/`. A completed folder is reused; a half-made one is removed and remade.
- `release_reads_house`: the new release's own `house -- status` reads this house (as a child; no secret in its arguments).

Then the install takes a fingerprint of `house.json`, `secrets.env` and the record's HEAD, and asks the running brain (if one answers) for its record check.

**The switch:** `install_started` is logged; `previous` is pointed at the old release, then `current` at the new one. Each link is replaced whole (made under a temporary name and renamed over), so a process killed between the two leaves both on the old release, which is harmless. Then the brain is restarted.

**The walk** (each step waits up to `--wait`): `/healthz` answers; the authenticated `/health` answers, is not stopping, and reports the new release (its `release` field is the `releases/<commit>/` folder the running code sits in; without it an old brain that was never restarted would pass); if the record check was ok before, it is ok now; `house.json` and `secrets.env` are byte-for-byte as before; the record's HEAD before is HEAD now or an ancestor of it.

**If the walk or the restart fails, the install rolls back by itself:** `current` goes back to the old release, the brain is restarted, and the same walk runs for the old release. On a first install there is no old release, so `current` stays on the new one and the command says a person is needed. Old releases are kept; nothing is deleted.

**What each line in `install-log.jsonl` means** (each carries `at`; reasons come from a closed list, never from an error's text):

| Event | Means |
|---|---|
| `setting` | `set` changed one host fact (field, old, new, by). |
| `install_started` | An install is about to switch the links (from, to, by). If it is the last line and no install is running, the install was cut short; `status` warns. |
| `installed` | The new release passed the walk (from, to, by, and every check as ok or not checked). |
| `installed_unchecked` | Installed with `--no-restart`; nothing has proved it answers until `check` passes. |
| `install_rolled_back` | The new release failed the walk and the old one answers again (from, to, by, reason). |
| `install_failed_first` | A first install failed the walk; `current` stays on it; a person is needed. |
| `rollback_failed` | Going back failed its own walk; the line says which release `current` points to; a person is needed. |
| `rolled_back` | `rollback` swapped the links and the release it went back to passed the walk. |
| `rolled_back_unchecked` | `rollback --no-restart`; run `check` after restarting. |
| `checked` / `check_failed` | `check` walked against `current` and it passed / failed (with a reason). |

Reasons: `restart_failed`, `no_answer`, `not_authenticated`, `stopping`, `wrong_release`, `record_not_ok`, `settings_changed`, `record_went_back`, `walk_error`.

`status` also shows which release `current` and `previous` point to and the last install-log event.

**Limits** (not built, or not safe to build here):

- When `backupDir` is unset in `house.json`, the install's `backup` check stays `not checked` and does not gate the install.
- The walk always asks `127.0.0.1` on the house's port. A brain bound only to another address cannot be reached, so every install would roll back.
- After a rolled-back install, `current` and `previous` both point at the old release, so `rollback` refuses until the next install. The failed release folder stays in `releases/` for a look.
- Nothing removes old releases; remove by hand the folders neither link points at.
- Memory never goes back, so an old release must be able to read what a newer one wrote to the record. Nothing checks that.
- The source commit is trusted as it is: no tag or signature is verified.
- `engines.node` is read simply (`>=24`, `^24`, `24.x`); anything else is refused as unreadable.
- `check` has no "before": it does not compare settings or the record's HEAD and does not require the record check.
- An install requires the record check after only when a brain answered before it with the record check ok. On a first install, or with the brain down, it is not required.
- A failing install can take up to three `--wait` periods before it rolls back, and the rollback's walk as long again.
- The restart is `systemctl` or nothing; no other service manager. If the rollback's own walk fails, nothing tries a third time.
- The programs it starts get only `PATH`, `HOME`, `LANG` and four Git settings that stop Git from fetching or asking (`GIT_NO_LAZY_FETCH`, `GIT_ALLOW_PROTOCOL=file`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`); nothing else from the caller's shell reaches them. Git's own settings in the keeper's home folder (such as `safe.directory`, or a filter program named there) still apply. A checkout with objects missing is refused, not filled in. The fingerprint's `git` calls on the record get the same environment but are not routed through a test's stand-in process starter.
- **The walk sends the admin token to whatever answers on `127.0.0.1` at the house's port.** If the brain is down and another program on the same machine has taken that port, that program receives the token. Keep the port the house's own, and change the token if it ever happens. A walk that proves the brain without sending the token is not built.
- A `set` that arrives during an install waits a few seconds for the lock, then refuses and changes nothing.

### Backing up and restoring

A backup nobody has restored is a hope, not a backup. Every backup proves itself by being restored and checked on the spot before it counts. Four rules, each proved by a test in `test/house-backup.test.mjs`:

1. **A backup counts only after it was restored and checked.** The command restores what it just wrote into a scratch folder and checks it. Only then is `backup.json` written and the set marked proven.
2. **A backup holds memory, never keys.** The record, the sealed folder, the [add-ons](../docs/addons.md) and `mcp.json` go in; `secrets.env` and `keys/` never do. The keeper holds those elsewhere.
3. **A restore builds a new house and never writes over a living one.** Memory never goes back.
4. **It edits no cloud resource.** It makes no network call. The only programs it starts are `git` and `tar`, with Git told never to fetch and no hooks. Copying a set to another machine is the keeper's own tool and is not built here.

If you like, set the house's backup folder and freshness window (hours, default 26):

```bash
npm run house -- set backupDir /mnt/backups --by="keeper" --house=/srv/agent
npm run house -- set backupMaxAgeHours 26 --by="keeper" --house=/srv/agent
```

Make a restore-proven backup (`--to` overrides `backupDir`; `--keep` defaults to 14):

```bash
npm run house -- backup --house=/srv/agent [--to=/mnt/backups] [--keep=14] --by="keeper"
```

Restore a proven set into a brand-new house folder (this never starts a brain or installs code):

```bash
npm run house -- restore --from=/mnt/backups/<agentId>/<set> --house=/srv/agent-new --by="keeper"
```

See the state of the backups, and print a nightly systemd service and timer (text only; it installs nothing):

```bash
npm run house -- status --house=/srv/agent
npm run house -- unit --backup --house=/srv/agent
```

`backupDir` is refused if it points inside (or holds) the house's `record`, `sealed`, `keys`, `addons`, `releases`, `current` or `previous` folders, or lies in a checkout of this program, including through symlinks. With `backupDir` unset, `backup` requires `--to=<dir>` and the install's backup check stays `not checked`. A backup folder that is not there is made with mode `0700`; one that is already there (a disk's mount point, for one) is used as it is and its mode is never changed. The agent's own folder inside it, `<backupDir>/<agentId>/`, is made `0700`; if it is already there and open to group or others, the backup is refused and says which `chmod` to run.

**What a set holds (and does not hold).** Each proven set lives at `<backupDir>/<agentId>/<UTC time>-<first 7 of record HEAD>/` (set folders mode `0700`, files mode `0600`) and holds exactly these files:

- `record.bundle`: `git bundle create` of `HEAD` and every ref of the record (committed history only).
- `sealed.tar`: the `sealed/` folder.
- `addons.tar`, only when the house has add-ons: the `addons/` folder, code and data, as it stood at that moment.
- `mcp.json`, only when the house has one: its MCP servers and the tools allowed. What those servers keep in `mcp/` is not in a backup.
- `house.json`: a copy of the host facts.
- `backup.json` (`house-backup/1`): written last, only after the drill passed (`agentId`, `madeAt`, `provedAt`, `recordHead`, `recordBranch`, sha256 and byte sizes of the other files, sealed file count, uncommitted record path count, kit release, fixed check names/booleans, `by`). Never a word from the record, never a file path, never a secret.

Beside the sets sits `LATEST`, a small mode-`0600` text file holding the newest proven set's folder name (written whole under a temporary name and renamed, not a symlink). A set never holds `secrets.env`, `keys/`, `releases/`, or uncommitted record files.

**The drill.** Under `.house.lock`, `backup` first removes its own half-made sets left by a cut run (folders under its temporary name, `.tmp-<pid>-<random>`; nothing else in the folder is ever removed), writes into a new temporary folder, then clones `record.bundle` and unpacks `sealed.tar` and `addons.tar` into a scratch folder inside it and checks:

- the clone's HEAD equals the record's HEAD at the moment of the bundle;
- `git fsck --full` on the clone passes;
- every file in the unpacked `sealed/` matches the live `sealed/` sha256 taken both before and after packing (no missing, extra, changed or linked file; a symbolic link or a file with a second name in `sealed/` refuses the backup before anything is written, so a key or the secrets cannot ride in under another name);
- every file in the unpacked `addons/` matches the copy that was packed (a link in `addons/` refuses the backup, as in `sealed/`);
- the restored record's `agent.json` names the same agent as the living one;
- the files of the set hash the same after the drill as before it;
- `verifySpiritRecord` on the restored record and sealed folder (without keys) matches the live record check made just before (when uncommitted record paths exist, a check that failed only on the changed working tree may pass on the committed copy; the format and the list of checks must be the same, and no passing check may fail).

The scratch folder is removed, `backup.json` is written, the folder is renamed to its final name, `LATEST` is updated, `backup_proved` is logged, and proven sets beyond `--keep` (default `14`) are removed (the newest proven set is never removed, and nothing is removed when a run fails). Only a folder that is wholly a set of this agent is ever removed: its name is a set name, its `backup.json` names this agent, and it holds exactly its own files, each a plain file. One backup at a time writes to an agent's backup folder, whichever house it runs from (`.sol27-backup.lock` inside it). An agent folder whose `LATEST` this tool did not write, or that names no whole proven set of this agent, is refused and left as it is. **Memory never goes back here either:** if the newest backup is of a history the record does not hold (the record was put back to an older commit, or this is a house restored from an older set), the backup is refused; use another backup folder or move those sets aside by hand. A backup is also refused when `secrets.env` or `keys/` really sits inside `sealed/` or `addons/` through a link. Exit codes: `0` proven, `2` refused (nothing changed), `3` a person is needed (the drill failed and the half-made set was removed with `LATEST` unchanged, or the command stopped on an unexpected error via `stopped`).

**Restore.** `restore` refuses (exit `2`, nothing changed) if the target `--house` exists and holds anything, if it sits inside a house or inside the backup folder the set is in (checked on real paths, through links), if `<set dir>` has no valid `backup.json`, or if the sha256 or byte size of one of its files does not match the manifest. The new house folder is made mode `0700`, because the record inside holds private words. `house.json` is written before the record is cloned, so a `set` made on the new house meanwhile is kept. The old house's `backupDir` is not carried over: set it again for the new house, or its backups would prune the sets of the house it came from. Otherwise it runs `initHouse`, clones `record.bundle` into `record/` on its original branch, unpacks `sealed.tar` into `sealed/` and `addons.tar` into `addons/`, writes `house.json` with its path facts pointing into the new house, runs the drill checks on the result, logs `restored`, and prints what the keeper must still bring: `secrets.env` (listing missing secret names, never values), `keys/`, and `house install`.

**The install's check.** When `backupDir` is set, `house install` reads `LATEST` and its `backup.json`, re-hashes the set's files, checks that `recordHead` is the record's HEAD or an ancestor of it, and checks that `provedAt` is within `backupMaxAgeHours` (default `26`). Any failure refuses the install before anything changes and names the backup command to run.

**What each new line in `install-log.jsonl` means:**

| Event | Means |
|---|---|
| `backup_proved` | A backup passed its restore drill (`set`, `recordHead`, `sizes`, `by`). |
| `backup_failed` | A backup or its drill failed (`reason`, `by`); the half-made set was removed and `LATEST` did not move. |
| `restored` | Written into a newly restored house after its checks passed (`set`, `recordHead`, `by`). |

Backup failure reasons (closed list, never error text): `bundle_failed`, `tar_failed`, `clone_failed`, `head_mismatch`, `fsck_failed`, `untar_failed`, `sealed_hash_mismatch`, `addons_hash_mismatch`, `verify_mismatch`, `backup_error`.

**Limits** (not built, or not safe to build here):

- **Sets are not encrypted.** `record.bundle`, `addons.tar` and `house.json` are plaintext; files inside `sealed.tar` are already AES-256-GCM encrypted per person (their keys are kept outside the backup). Modes `0700`/`0600` limit only other local users on the host.
- **An off-machine copy is not built.** `backup` makes no network call and edits no cloud resource; copying proven sets to another disk or machine is the keeper's own tool.
- **A same-disk copy does not survive the disk.** When `backupDir` is on the same filesystem device (`stat.dev`) as the house or its record, `backup` and `status` warn plainly.
- **Uncommitted record files are not in the backup.** `record.bundle` carries committed Git history only; `backup.json` holds the count of uncommitted tracked paths, and the command says so when there are any (never their names or contents).
- **Sealed folder writes are not locked.** `sealPersonRecord` and `withdrawPersonRecord` write `sealed/people/*.enc` and `sealed/people/ledger.jsonl` directly without `.house.lock`. A write that lands while `tar` is running is caught by the before/after sha256 check in the drill and fails the backup cleanly, but a file already left half-written by a crashed writer before `backup` starts is copied as it sits.
- **A set is trusted as it sits.** `restore` checks the files against the hashes in the same set's `backup.json`; someone who can rewrite the set can rewrite both. Nothing is signed.
- **A busy night can fail a backup.** If the brain writes to the record or the sealed folder while the backup checks them, the drill may not match and the run ends as `backup_failed` (exit `3`). The set before it stays `LATEST`; the next run tries again.
- Each `git` or `tar` step may take up to an hour; a record too large for that fails with a closed reason.
- A restored record's Git remote `origin` points at the bundle file it was cloned from; the remotes the old record had are not carried.
- **Old sets are removed.** After a proven run, proven sets beyond `--keep` are deleted from the backup folder. Nothing that is not a proven set of this agent is ever removed.
- Git's own settings in the keeper's home folder still apply to the `git` this starts. A filter program named there would run during a clone; hooks do not.
- One agent's backups take turns through a file named `.sol27-backup.lock` in `<backupDir>/<agentId>/`. What a cut run leaves there is taken over by the next run. A file of that name written there by another program, in the same shape and naming a process that is alive, holds that agent's backups off until it is removed; no set is lost.
- **No timer is installed or enabled.** `unit --backup` prints a systemd service and timer as text only.
- **Restore brings memory, not keys, secrets or code.** The keeper must supply `secrets.env`, `keys/` and run `house install` before starting a brain.

## Known Limits

- **Nobody can be truly forgotten yet.** There is no command for it. What a person said in their room, and the notes about them, are readable in the record's Git history, on the machine, in every backup and in every copy, also after the files are deleted. `npm run spirit-record -- withdraw` destroys the key of a record that was sealed by hand, which talk never is, and deletes the files of that person's room as they stand now. It does not touch the Git history, backups, copies, another copy of the key, or works and rulings kept for that person elsewhere in the record.
- The identity-proof doors (`/.well-known/spirit-mind.json`, `/api/spirit-index/passport.json`) run the full record check on the request path, so each request hashes the whole record.
- Only files the runtime itself wrote and noted are committed after an unclean stop (at the next start). A file left in the record by hand, or left uncommitted by a version of this runtime from before the pending-write journal, is not picked up: health shows it in `git.uncommitted`, and a keeper commits it.
- A lock under `.cache/` is made with a hard link, so a record on a filesystem without hard links cannot take one.
- After a house fault the HTTP door answers 500 and does not say that the person's words were kept. A client that sends the same message again gets it written again: the first row carries the house-fault mark, the second is the turn that was answered.
- The commit queue's `failed` count is not reset while the process lives, even after later commits succeed.
- A note that another program writes with `remember` through the local MCP server, holding a room's key, counts as written in that room. It is not marked as written after outside words, so looking it up later closes nothing.
- The practice rhythm's ledger records which model spoke a run, but not a swap; the swap is in that turn's transcript row and receipt.

The practice rhythm has its own short list (see Practice Rhythm).

## Environment Variables

- `SOL27_RECORD_DIR` — path to the being's Git record (default: `./record`).
- `SOL27_BRAIN_HOST` / `SOL27_BRAIN_PORT` — bind host/port (default: `127.0.0.1:2727`).
- `SOL27_ADMIN_TOKEN` — admin bearer token (`>= 16` chars).
- `SOL27_ROOM_KEY_<ROOM>` / `SOL27_STUDIO_KEY` — per-room private access keys (`>= 8` chars).
- `SOL27_PUBLIC_RATE_LIMIT` / `SOL27_PUBLIC_GLOBAL_RATE_LIMIT` — rolling 10-minute public chat rate limits (defaults: `20` per address, `120` global).
- `SOL27_PUBLIC_DAILY_MAX_CALLS` / `SOL27_PUBLIC_DAILY_MAX_TOKENS` — UTC daily public chat call/token caps (defaults: `200` calls, `200000` tokens).
- `ANTHROPIC_API_KEY` / `GOOGLE_AI_API_KEY` / `OPENAI_API_KEY` / `SOL27_LOCAL_URL` — model provider credentials/endpoint.
- `SOL27_STOP_GRACE_SEC` — seconds a stopping brain waits for requests in flight before cutting them (default: `150`); queued record commits get at least 5 seconds more, so the worst-case stop is this value + 5 seconds.
- `SOL27_TIMEZONE` — optional time zone that dreaming is switched on with (default `UTC`).

## Deliberately Not Included

This open mind runtime keeps only the universal, single-being core. It deliberately excludes:
- Single-house legacy adapters, deployment scripts, and private evaluation harnesses.
- Commerce, and the breeding of agents.
- Live audio/video camera workers (LiveKit / WebRTC / TTS / STT) and OAuth/kiosk flows.
- Social outbox publishers (X, email webhooks, WhatsApp bridge), and LoRA export packs.
- Specialized single-house guards, voice-lab joins, and owner-bridge relays.
