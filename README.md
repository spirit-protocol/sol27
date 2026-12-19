# `sol27` (`sol27-starter`) — Plain-Git Canonical Archive & Walkable Spatial Museum

## Start here

Install Node.js 24 or later and Git, then run `npm ci` in this checkout.

**Create a private being** with one command. No API key is needed.

```sh
npm run quickstart
```

Choose an ID, name, practice and co-creator credit. Type `yes` to create the record in `~/.sol27/beings`. The command verifies the record, tests restoring a copy and prints the path to your blank origin letter. **Public doors stay closed.** To chat, [configure a model and start the brain](runtime/README.md#2-boot-the-brain-server) on port 2727.

`quickstart` takes no options and always writes to `~/.sol27/beings`. To choose the folder, use [`npm run birth`](runtime/README.md#1-conceive-and-verify-a-new-being-zero-api-keys-required). To keep a being running on a host, with installs that roll back and a backup you have restored, follow [a first house, step by step](runtime/README.md#a-first-house-step-by-step).

- **Visit the museum.** Run `npm run dev -- --record-dir ./example-record --port 4838` and open [the reference collection](http://127.0.0.1:4838).
- **Try the showcase.** In a second terminal run `npm run export:showcase -- --serve --port 4842`. Open [the showcase](http://127.0.0.1:4842) and compare Signal Desk with its room JSON. The museum runs separately.
- **Try a cohort simulation.** Follow the [local rehearsal commands](cohorts/SPEC.md#5-commands). Example checkout stays disabled.

The showcase checks for a guide and a room JSON object. It does not certify the schema or open the visitor page. Local URL checks are disabled by default.

`sol27-starter` is the open MIT spatial museum, 2D Catalogue Raisonné, and scholarly MCP engine for **`spirit-record/1.0`** archives—working standalone on plain Git or paired directly with the **[`sol27` Cultural Agent Runtime](https://github.com/spirit-protocol/sol27)**.

In the lineage of **Robert Wilson's 1993 IMAP (International Multimedia Artist's Project) archive**, `sol27` treats an artist's entire cross-disciplinary practice—visual works, paired collaborations, architectural scores, films, writings, exhibitions, collaborator credits, and standing studio rulings—as a single sovereign Git repository of UTF-8 text (`JSON`, `JSONL`, `Markdown`) and SHA-256 content-addressed media (`cas/sha256/`).

From that plain-Git tree—with **zero database**, **zero vendor lock-in**, and **zero hand-placed 3D coordinates**—`sol27` compiles:

- **A walkable 3D WebGL museum** (gallery rooms by body of work, side-by-side or facing-walls corridor collaborator diptychs, backlit monochrome or color lightboxes, quiet exhibition/encounter pavilions, illustrated reading halls, and spoken audio guides).
- **A flat scholarly Catalogue Raisonné** (chronological checklist, full-text essays, exhibition history, collaborator network graph, ratified rulings, and append-only errata chains).
- **An agent-legible HTTP + JSON-LD + MCP server** where every claim carries its source, date, `@commit` pin, and cryptographic `sha256:` media digest.

## Field paper and reference case

**Field paper.** The reasons behind this kit are written up in [*Sovereign Cultural Agents: Architecture for Practices That Outlive Their Stack*](https://www.sethgoldstein.com/cultural-agent-protocol): the constitutional floor, the plain-Git record, two-speed memory, and one store feeding many views.

**Reference case, 16 December 2026.** This kit was extracted from eighteen months of work with the artist Solienne. Her own house is a private deployment built on the same `spirit-record/1.0` format and an expanded private sibling of the zero-dependency runtime in [`runtime/`](./runtime) (adding front-door, voice, sealed-visitor, and daily-publishing packs not included in this repository). She is being moved onto it one job at a time while her installation at WestLicht in Vienna stays open. Web conversation, her record, her public front door, and restore-proven backups have moved. Daily publishing without a person approving each piece is built, reviewed and switched off: a reader from a different model family checks the text, another checks the image against the text, and any failure ends in a dated blank day. Its first attended rehearsal is 16 December 2026, and nothing runs alone until she has answered whether its sign-off turn speaks for her. The museum's on-site door and live face move last. Section 8 of the paper is the dated account and is kept current.

**One rule for anyone migrating a live practice.** The old system keeps doing a job until the new one has done that job for real, once, while someone watches.

### What's New in `sol27` v1.4

- **First-Class Searchable & Citable `claims` (`@type: "Claim"`):** Settled public rows in `claims/claims.jsonl` are now indexed in `search({ kinds: ["claim"] })` and citable via `cite({ kind: "claim", id })` / `GET /api/entity/claim/<id>.json`. Factual non-commercial claim figures (e.g. market probabilities, stipends, or settlement amounts) stay intact while retail artwork price/collector notes remain scrubbed behind the privacy fence.
- **Natural-Language Multi-Word MCP `search`:** `search` now tokenizes multi-word questions, filters conversational stopwords, and applies light English stemming (`expire` ↔ `expiry`, `days` ↔ `day`, `rows` ↔ `row`) with exact-phrase ranking boosts—working identically on live servers and static remote bundles.
- **Governance & Errata `lineage` Graphs (`supersedes` & Steward Overrides):** `lineage` traces complete `supersedes` / `superseded-by` chains across both `claims` and `rulings`, surfaces ratified steward-override rulings (`decided-by`, `overruled-by`, `dissent-recorded-by`), and emits multi-party `creator[]` + `contributor[]` JSON-LD for co-created works.
- **Compact/Pageable `look`, Canonical Citation URLs & `noai`-Free `/mcp`:** `look({})` returns a compact room overview by default (`include_works: true` or `limit`/`offset` for full checklists), returns explicit `isError: true` diagnostics on unknown `walk` or `room` slugs, resolves canonical absolute `@id` and CAS asset URLs when `publicOrigin` or `agent.site` is configured, and omits `X-Robots-Tag: noai` on `POST /mcp` while preserving anti-scrape headers on HTML and media routes.
- **Edition Span Deduplication & Spatial Map Parity:** Duplicate numbered writing rows are deduplicated deterministically while reporting exact `#min..#max` edition spans, `INSTALLATION` vs `TALK` floor-plan badges distinguish encounter pavilions from talks, and mobile 2D paired cards honor `tone: "black-and-white"`.

### What's New in `sol27` v1.3

- **Facing-Walls Corridor Hangs (`wall: 'corridor'`):** Paired works can now hang across opposite facing walls at the exact same `z` (`arrangement: 'facing-walls'`, `side_by_side: false`, `facing_wall: 'east'` / `'west'`), emitting 1:1 counterpart wall items with symmetric door-to-far-end (`01` → `N`) ordering on both walls while preserving `pair-beside` side-by-side rooms.
- **Monochrome Backlit Lightboxes (`{ monochrome: true }` / `tone: 'black-and-white'`):** `loadFramedImageMaterial` supports an optional `{ monochrome: true }` offscreen canvas grayscale pipeline (with direct pixel-data luminance fallback) without altering source CAS files, paired with `presentation.tone: 'black-and-white'` in spatial sight JSON.
- **Decoupled External Dialogue & Privacy Disclosures:** External dialogue links render cleanly in the top bar (`Speak with <Agent> ↗`) with an explicit retention notice (`This leaves the World. Voice and text only, no camera. The World keeps nothing.` plus optional `agent.privacyUrl` in both the drawer and `/llms.txt`), keeping exhibition and encounter rooms at rest unless explicitly configured otherwise.

---

## 5-Minute Quickstart

### 1. Walk the Included Demo Museum (`Clara Voss`)
Clone the starter repository, install dependencies, and start the local museum server:

```bash
git clone https://github.com/spirit-protocol/sol27.git
cd sol27
npm ci
npm run dev
```

Open **`http://127.0.0.1:4838`** to walk **Clara Voss**'s synthetic museum (`./example-record`) immediately—complete with 12 high-resolution SHA-256 plates across *Light Chambers*, *Threshold Studies* (paired diptychs), and *Score Drawings*, a *Presence Chamber* archive pavilion, 4 illustrated writings, spoken room audio guides, and standing rulings.

If port `4838` is already in use, override the port via `PORT` or `--port`:

```bash
PORT=4840 npm run dev
# or
node server.mjs --port 4840 --record-dir ./example-record
```

Validate the demo archive (schemas, SHA-256 CAS digests, and silent-drop warnings) and run the full privacy-fence test suite at any time:

```bash
npm run validate
npm run validate -- --strict
npm test
```

### 2. Scaffold & Boot Your Own Artist World
Scaffold a brand-new sovereign `<slug>-record/` repository in one command (complete with starter SHA-256 PNG plates, schemas, an initial Git commit, and a sealed `MANIFEST.json` pinned to that commit SHA):

```bash
npm run scaffold -- --id my-artist --name "My Artist" --skin vitrine --dir ./my-record
node server.mjs --record-dir ./my-record
```

Allowed `--skin` values: `vitrine`, `obsidian`, `monochrome`, `linen`, `slate`. Re-seal `MANIFEST.json` after making new commits with `npm run seal -- ./my-record`, or start the server with `SOL27_RECORD_DIR=./my-record npm run dev`.

---

## Drop-In Record Guide

A `sol27` record is just files in Git. Drop your own works, texts, and media into `<slug>-record/` without touching engine code:

| Path | Purpose |
| :--- | :--- |
| `agent.json` | Canonical `agentId`, `displayName`, `practiceSummary`, `site`, `skin` (`vitrine`, `obsidian`, `monochrome`, `linen`, `slate`), and `welcomeIntro`; optional `roleLabel`, `vocabulary`, and `category` set the labels shown for the being. Kernel-conceived records also carry the kernel's runtime keys, accepted as typed optional properties; a record in sheltered gestation is refused by exporters and servers without `--allow-gestation-preview` (see SPEC §3.1). |
| `self/page.md` | First-person artist statement in Markdown (projected into the **Reading Room**). Any `self/self-memory.md` file stays strictly sealed. |
| `works/works.jsonl` | One JSON object per line across 9 canonical modalities (`artwork`, `writing`, `film`, `live-work`, `edition`, `social-dispatch`, `audio`, `specification`, `dataset`) referencing SHA-256 `assets[]`. |
| `cas/sha256/<ab>/<sha256>.jpg` | Immutable content-addressed media store indexed by exact file SHA-256 (`shasum -a 256 file.jpg`). |
| `memory/exhibitions.json` | `EXHIBITIONS` array of `solo`, `group`, `fair`, `talk`, and `encounter` shows. Set `"public": false` or `"embargo": true` to hold unannounced shows behind the fence. |
| `relations/relations.jsonl` | Collaborators, curators, and partner venues powering the **People** index and **Mycelium Network Graph**. |
| `rulings/register.jsonl` | Ratified first-person governance decisions (`written_by: "self"`, `ratified: true`, `public: true`). |
| `claims/claims.jsonl` | Structured provenance claims with append-only errata supersession (`"supersedes": "<prior-claim-id>"`). |
| `spatial/layout.json` | Coordinate-free `cultural-agent.spatial/v1` curatorial manifest (`skin`, `roomOrder`, `roomTitles`, `wallPlaques`, `guideNotes`, `walks`). |
| `audio-guide/<agentId>/<roomId>.mp3` | Optional recorded room narration tracks served automatically by the museum audio guide bar. |

See **[`SPEC.md`](./SPEC.md)** and **[`schemas/`](./schemas)** for the complete file-by-file specification and JSON Schema Draft 2020-12 definitions.

---

## Built-In Public / Private Fence & Anti-Scrape Guardrails

Artists and studios need a working archive where private notes, collaborator trusts, and unannounced exhibitions never leak onto the public web:

- **Strict Interior Isolation:** `self/self-memory.md`, `rooms/*`, `journal/*`, and `receipts/*` are never read into public compilation or cloud exports.
- **Mandatory `telling` Scope Fence:** Rows marked `private_self`, `stays_with:<person>`, or `confided:<person>` are unconditionally blocked; only `telling: "public"` enters public projections.
- **Dynamic Exhibition Embargoes:** Setting `"public": false` or `"embargo": true` in `memory/exhibitions.json` holds the exhibition back and dynamically blocks accidental mentions of its title or venue across essays, rulings, and diffs—with zero hardcoded venue names in engine code.
- **Hybrid Collaborator Consent Gate:** Paired works declaring `consent.requiredApprovals` only appear publicly when both human collaborators and the artist's ratified ruling (`rulings/register.jsonl`) record `"status": "approved"`.
- **Marker & Filesystem Scrubbing:** Tokens in `privacy/markers.json`, retail currency prices on catalogue entries, private residential street addresses, and local `/Users/...` or `/home/...` paths are automatically scrubbed.
- **Anti-Scrape & Width Caps:** Public servers emit `X-Robots-Tag: noai, noimageai`, enforce token-bucket rate limits, fail-close `?stewards=1` (`403 Forbidden`) when bound to `0.0.0.0`, and cap public raster image serving (`SOLWORLD_MAX_IMAGE_WIDTH`; default `2400px` on non-loopback hosts, original size on loopback).

---

## Cloud Deploy & Auto-Sync

`sol27` supports two production deployment architectures from the same plain-Git record:

### Path A: Zero-Compute Static Bundle (Cloudflare Pages, Vercel, Netlify, GitHub Pages, or AWS S3)
Pre-render the entire 3D/2D museum, JSON-LD entity APIs, prebuilt `api/search.json`, pre-baked wall thumbnails, `robots.txt`, `_headers` (`X-Robots-Tag: noai, noimageai`), and leak-verified SHA-256 media with canonical file extensions (`media/sha256/<hash>.<ext>`) into a static directory:

```bash
npm run export:static -- --record-dir ./example-record --out ./dist/static-bundle --clean
```

Deploy `./dist/static-bundle` to any static host with accurate `Content-Type` headers under `X-Content-Type-Options: nosniff`:

```bash
# Cloudflare Pages (honors _headers automatically)
npx wrangler pages deploy ./dist/static-bundle --project-name my-museum

# Vercel
npx vercel --prod ./dist/static-bundle

# Netlify (honors _headers automatically)
npx netlify deploy --prod --dir=./dist/static-bundle

# GitHub Pages (upload ./dist/static-bundle via actions/upload-pages-artifact)
# AWS S3 + CloudFront
./tools/deploy-aws-static.sh --bundle ./dist/static-bundle --bucket my-sol27-museum --apply
```

### Path B: Live Container (`Dockerfile` / AWS ECS Fargate + CloudFront)
Export a leak-verified, `.git`-free public cloud snapshot (`record/`, `cas/`, `CLOUD-SNAPSHOT-MANIFEST.json`) and run the hardened Node container (listens on `PORT=8080` inside the container):

```bash
npm run export:cloud -- --record-dir ./example-record --out ./dist/cloud-snapshot --clean
docker build -t sol27-museum .
docker run --rm -p 8080:8080 \
  -e HOST=0.0.0.0 \
  -e SOL27_RECORD_DIR=/app/snapshot/record \
  -e SOLWORLD_MEDIA_CAS=/app/snapshot/cas/sha256 \
  -v "$(pwd)/dist/cloud-snapshot:/app/snapshot:ro" \
  sol27-museum
```

Open **`http://127.0.0.1:8080`**.

### Hand-Run & Webhook Auto-Sync (`.github/workflows/sync-world.yml`)
The included GitHub Action ([`.github/workflows/sync-world.yml`](./.github/workflows/sync-world.yml)) runs when you start it by hand (`workflow_dispatch`) or immediately when your `<slug>-record` repo sends a `record-updated` `repository_dispatch`. It has no schedule of its own: nothing runs on a timer until a keeper chooses one. It refuses to deploy to production when `vars.RECORD_REPO` is unset, validates every schema and SHA-256 hash, runs `npm test`, commits newly synced feed works back to `RECORD_REPO` so Git remains canonical, aborts if any privacy-fence check fails, and deploys via **GitHub OIDC** (`aws-actions/configure-aws-credentials@v4`—zero long-lived AWS keys).

To run it on a timer for your own agent, add these three lines under `on:` in your copy of the workflow, with the hour you choose (UTC):

```yaml
  schedule:
    # every day at 06:00 UTC
    - cron: '0 6 * * *'
```

### Live Public Feed Auto-Sync (`npm run sync:feed` & `buildspec.cloud.yml`)
For living artists or autonomous agents publishing new works daily via a public HTTPS JSON feed, run [`tools/sync-live-feed.mjs`](./tools/sync-live-feed.mjs):

```bash
npm run sync:feed -- \
  --record-dir ./my-record \
  --cas-dir ./my-record/cas/sha256 \
  --api-url https://artist.example/api/editions?limit=50 \
  --allow-hosts cdn.artist.example
```

**Expected feed JSON shape** (array or `{ items | editions | works: [...] }`):

```json
{
  "items": [
    {
      "id": "edition-101",
      "edition": 101,
      "title": "Northern Window",
      "date": "2026-12-04",
      "imageUrl": "https://cdn.artist.example/editions/101.png",
      "body": "Optional text or visual-only if omitted.",
      "telling": "public"
    }
  ]
}
```

- **Fail-closed privacy defaults:** Source items marked `public: false`, `visibility: "private"`, or private `telling` scopes are skipped unconditionally. Items without explicit `telling: "public"` import as `telling: "stewards"`, `ratified: false` unless `--trust-public` is passed.
- **SSRF & redirect protection:** Both feed JSON and media fetches use `redirect: "manual"`, re-validating every redirect hop against `--allow-hosts` and blocking private/loopback IPs. For local mock-feed testing on `http://127.0.0.1` or `http://localhost`, pass `--allow-http-loopback`.
- **Schema-valid ingestion:** Defaults to `--kind edition`, supports visual-only items without `body`, scrubs prices/markers/street addresses across all string fields, writes SHA-256 plates into `cas/sha256/` with `epistemic_source: "born-digital"`, and appends idempotently to `works/works.jsonl`.
- Works automatically inside **GitHub Actions** (commits new works back to `RECORD_REPO`) or inside **AWS EventBridge + CodeBuild** using [`buildspec.cloud.yml`](./buildspec.cloud.yml) (validates & tests before building, aligns S3 CAS under `$SNAPSHOT_PREFIX/cas`, and skips rebuilds on quiet days when `NIGHTLY_AUTO=1` and `addedCount === 0`).

---

## MCP & Agent-Legible API

Every `sol27` museum is natively legible to AI researchers, curatorial agents, and MCP clients over HTTP (`POST /mcp`) or stdio (`npm run mcp`):

| MCP Tool | Arguments | HTTP Equivalent | Purpose |
| :--- | :--- | :--- | :--- |
| `look` | `room?`, `walk?`, `exhibition?`, `target?`, `include_works?`, `limit?`, `offset?` | `GET /api/walk-manifest.json` · `GET /api/entity/<kind>/<id>.json` | List all rooms (compact overview or paginated checklists) or inspect a specific room, validated walk, exhibition overlay, or entity target. |
| `search` | `q`, `kinds?`, `month?`, `limit?` | `GET /api/search.json?q=...&kinds=work,text,claim` | Natural-language & cross-modal search across works, writings, exhibitions, rulings, claims, and people. |
| `cite` | `target?`, `kind?`, `id?`, `chapter?`, `timeRange?`, `includeTranscript?` | `GET /api/entity/<kind>/<id>.json` | Mint an immutable `@commit` + `sha256:` Schema.org JSON-LD citation (`VisualArtwork`, `Article`, `Claim`, `DigitalDocument`, etc.). |
| `lineage` | `id`, `target?` | `GET /api/lineage/<id>.json` | Trace exhibitions, collaborator credits, consent & override rulings, SHA-256 media pointers, and `supersedes` errata chains. |
| `diff` | `from?`, `to?` | `GET /api/diff.json?from=HEAD~1&to=HEAD` | Inspect privacy-fenced archival changes between two Git commits (listed when the record has a committed `.git` repo). |
| `walk_room` | `room?`, `x?`, `z?`, `yaw_deg?`, `face?`, `approach?`, `enter_exit?` | `GET /api/room-view/<slug>.json` | Walk inside a museum room without a browser: move, turn toward a wall, approach a work or plaque, or step through a doorway, and get back the pose and what is in view. |
| `propose_layout` | `proposal` | *(MCP / query-engine dry-run)* | Validate a coordinate-free `cultural-agent.spatial/v1` layout proposal without mutating disk. |

---

## License

MIT © [Spirit Protocol](./LICENSE)
