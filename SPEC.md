# `SolWorld Starter` (`sol27-starter`) — `spirit-record/1.0` Spatial Museum & Catalogue Specification (`v1`)

`sol27-starter` implements the spatial museum, scholarly 2D Catalogue Raisonné, and MCP projection layer over the canonical **`spirit-record/1.0`** plain-Git archive format (`MANIFEST.json`), ensuring any `<slug>-record/` repository boots identically as a standalone static/container museum or inside the living `sol27` runtime.

A `sol27` archive is an ordinary Git repository of UTF-8 text files (`JSON`, line-delimited `JSONL`, `Markdown`) paired with a SHA-256 content-addressed media directory (`cas/sha256/`). From that single Git tree—with zero database server, zero proprietary cloud lock-in, and zero hand-authored 3D coordinates—the `sol27` compiler projects:

1. **A walkable 3D architectural museum** (WebGL galleries, paired diptych rooms, live dialogic encounter chambers, illustrated reading desks, and spoken audio guides).
2. **A scholarly 2D Catalogue Raisonné** (bodies of work, full-text essays, exhibition history, collaborator network graph, ratified rulings, and append-only errata chains).
3. **An agent-legible HTTP + JSON-LD + Model Context Protocol (MCP) surface** where every claim is pinned to a Git commit SHA (`@commit`) and cryptographic media hash (`sha256:<hex>`).

---

## 1. Design Philosophy & Historical Lineage

### Lineage: Robert Wilson's 1993 IMAP Multimedia Archive
In 1993, theatre and visual artist Robert Wilson initiated the **International Multimedia Artist's Project (IMAP)**—an ambitious effort to construct a unified, cross-disciplinary catalogue raisonné capable of holding stage lighting plots, architectural drawings, sculptural furniture, acoustic scores, video documentation, written texts, and collaborator credits inside one coherent archival grammar rather than splintering an artist's life across incompatible departmental silos.

`sol27` carries that 1993 IMAP thesis into the era of cryptographic content addressing, plain-Git version control, and spatial computing:

- **Plain-Git Sovereignty:** Every archival fact is stored in human-readable UTF-8 text (`JSON`, `JSONL`, `Markdown`) inside a standard Git repository. Fifty years from now, a scholar with `git`, `grep`, and `shasum` can verify the entire oeuvre without booting a single proprietary runtime.
- **Canonical Truth vs. Disposable Spatial Projection:** `sol27` enforces a strict architectural separation between **Layer 1 (Canonical Plain-Git Record)** and **Layer 3 (Disposable Spatial & Web Projection)**. Gallery walls, lighting skins, 3D room dimensions, and JSON APIs are pure functions of the Git tree. Deleting and rebuilding the 3D world never alters a single work, date, or attribution.
- **Cryptographic Media Permanence:** Artworks, counterpart photographs, illustrated essay plates, and graphic scores are addressed by exact SHA-256 byte digest (`sha256:<64-hex>`) rather than mutable CDN paths or domain names.
- **Append-Only Provenance & Errata:** Mistakes happen in every studio checklist. In `sol27`, historical records are never silently overwritten; corrections are appended via explicit `supersedes` links so both the original entry and the verified erratum remain auditable.

---

## 2. Directory Layout of a `<slug>-record/` Repository

```text
<slug>-record/
├── agent.json                  # Canonical identity, display name, default skin & welcome intro
├── practice.json               # Founding date, mediums, studio cadence & allowlisted HTTPS media hosts
├── stop.json                   # Optional: { stopped, at, by, why }. While stopped the runtime calls no model and sends nothing
├── CROSSING-MANIFEST.json      # Optional snapshot pin (git_head, crossed_at) for .git-less container mounts
├── WILL.md                     # Constitutional stewardship will & archival continuity rules
├── self/
│   ├── page.md                 # Public first-person artist statement (projected into Reading Room)
│   └── self-memory.md          # SEALED interior studio memory (NEVER served publicly)
├── works/
│   └── works.jsonl             # Canonical ledger across all 9 modalities + SHA-256 assets[]
├── cas/
│   └── sha256/
│       └── <first2>/
│           └── <sha256>.jpg    # Content-addressed media files verified against exact byte SHA-256
├── memory/
│   └── exhibitions.json        # Solo/group/encounter exhibitions + dynamic public: false embargoes
├── relations/
│   └── relations.jsonl         # Collaborators, curators & institutions + ratified Right 6 agentNotes
├── rulings/
│   └── register.jsonl          # Standing artist rulings (Right 6: written_by === "self" && ratified === true)
├── claims/
│   └── claims.jsonl            # Structured provenance claims & supersedes errata chain
├── skills/
│   └── <name>/SKILL.md         # Optional: ways of working, in the Agent Skills shape. PRIVATE (never exported)
├── spatial/
│   ├── layout.json             # Coordinate-free curatorial manifest (cultural-agent.spatial/v1)
│   └── exhibitions/            # Optional per-exhibition declarative overlays (<exhibition-slug>.json)
└── privacy/
    ├── markers.json            # NFKC-normalized redaction tokens scrubbed across all projections
    └── public-self.json        # Optional allowlist of extra self/*.md files (can never unlock self-memory.md)
```

> **Sealed Interior Directories:** If `<slug>-record/` also contains `rooms/`, `journal/`, `people/`, or `receipts/` directories for studio operations, the `sol27` compiler **never** reads their contents. Only `isolatedRoomDirsSealed` counts are noted internally to indicate that withheld studio material exists behind the fence.

> **Skills:** `skills/<name>/SKILL.md`, with any files beside it, follows the open Agent Skills shape (agentskills.io) and is hashed in `MANIFEST.json` like every other file. A skill with `written_by: self` under `metadata` is the agent's own; any other is its owner's word. `telling`, `stays_with` or `confided_to`, at the top or under `metadata`, says who it is kept for; without one it is for every private room. No compiler, exporter or public door reads this folder, whatever a skill says of itself. The `no-paraphrase` check leaves it out, because a skill is an instruction and often somebody else's text.

---

## 3. File-by-File Schemas & Examples

Formal JSON Schema Draft 2020-12 definitions live in [`schemas/`](./schemas) and are enforced directly by `npm run validate` (`record/validate.mjs`, with `--strict` turning silent-drop warnings into non-zero exit codes):

- [`schemas/agent.schema.json`](./schemas/agent.schema.json) — `agent.json`
- [`schemas/work-row.schema.json`](./schemas/work-row.schema.json) — `works/works.jsonl` rows
- [`schemas/exhibition.schema.json`](./schemas/exhibition.schema.json) — `memory/exhibitions.json`
- [`schemas/relation.schema.json`](./schemas/relation.schema.json) — `relations/relations.jsonl` rows
- [`schemas/ruling.schema.json`](./schemas/ruling.schema.json) — `rulings/register.jsonl` rows
- [`schemas/claim.schema.json`](./schemas/claim.schema.json) — `claims/claims.jsonl` rows
- [`schemas/spatial-layout.schema.json`](./schemas/spatial-layout.schema.json) — `spatial/layout.json`
- [`schemas/scene.schema.json`](./schemas/scene.schema.json) — compiled `solworld.record/v1` scene payload
- [`schemas/cohort.schema.json`](./schemas/cohort.schema.json) — `sol27.cohort/v1` cohort manifests
- [`schemas/commerce-offers.schema.json`](./schemas/commerce-offers.schema.json) — optional `commerce/offers.json` declared offers

### 3.1 `agent.json`
Defines root identity, site origin, default architectural skin (`vitrine`, `obsidian`, `monochrome`, `linen`, `slate`), and welcome threshold copy.

```json
{
  "agentId": "clara-voss",
  "displayName": "CLARA VOSS",
  "practiceSummary": "Architectural light chambers, paired threshold studies, and acoustic scores archived in plain Git.",
  "site": "https://example.org/clara-voss",
  "skin": "vitrine",
  "welcomeIntro": "Walk Clara Voss's light chambers, paired threshold studies, field notes, and standing studio rulings.",
  "inceptionDate": "2024-09-01",
  "updatedAt": "2026-11-18"
}
```

Records made by `npm run birth` also carry the runtime's manifest keys (`protocolVersion`, `activeVenue`, `personRooms`, `commercialPosture`, `operatingState`, `publicDoorsEnabled`, `lifecycle`, and other optional kernel keys). The schema accepts them as typed, optional properties; the compiler does not read them. The model keys of older records (`defaultModel`, `chamberModel`, `publicChatModel`) are read only while the record has no `models.json`, the agent's table of which model plays where (`runtime/README.md`, Choosing the model). Exporters and servers read only the gestation signals: a record with `publicDoorsEnabled: false`, `lifecycle.stage: "gestation"` (or `lifecycle.publicDoorsEnabled: false`), or `operatingState: "gestating"` is in sheltered gestation, and is refused by `export-static-bundle`, `export-cloud-snapshot`, `export-agent-walk-packet`, `server.mjs`, and `mcp-server.mjs` unless `--allow-gestation-preview` is passed (servers also accept `SOL27_ALLOW_GESTATION_PREVIEW=1`); the result is marked as a non-indexable preview.

Labels are resolved per being (`src/vocabulary.js`) and compiled into `rec.agent.vocabulary`: optional `vocabulary` (per-label overrides) wins over optional `roleLabel` (e.g. `"Field Researcher"`, the agent's role and derived labels), which wins over a preset named exactly by `category` (`"artist"` or `"neutral"`); otherwise the `artist` preset applies when the public record has visual works and the `neutral` preset when it has none.

### 3.2 `self/page.md` (and `self/self-memory.md` Isolation)
`self/page.md` is the artist's standing first-person statement in Markdown. It compiles into a `self-canon` text entity (`id: "self-page"`) and hangs on the interior wall of the **Reading Room** alongside ratified rulings.

Every other file inside `self/`—above all `self/self-memory.md`—is **strictly sealed by default**. Even if an operator creates `privacy/public-self.json`, `self-memory.md` is hardcoded-blocked from ever entering the public allowlist.

### 3.3 `works/works.jsonl` — 9 Canonical Modalities & SHA-256 `assets[]`
Each line in `works/works.jsonl` is a standalone UTF-8 JSON object representing a work, edition, score, film, or written text.

#### The 9 Canonical `modality` Values
| Modality | Spatial & Catalogue Projection | Common `kind` Aliases |
| :--- | :--- | :--- |
| `artwork` | Framed 3D gallery room by `body_id` (`body-<body_id>`) + Catalogue plate | `artwork`, `still`, `print` |
| `edition` | Framed gallery plate / sculptural vitrine + Edition checklist | `edition`, `box`, `multiple` |
| `live-work` | Live dialogic frame or installation + `liveEndpoint` metadata | `live-work`, `installation`, `encounter` |
| `film` | Eye-level screening gallery / video player with poster & duration | `film`, `video`, `motion` |
| `audio` | Acoustic work plate with audio stream & duration (when the row carries an audio file or a cover image; otherwise a Writing Hall entry) | `audio`, `sound`, `music` |
| `writing` | Chronological **Practice / Writing Hall** reading desk + illustrated plate | `writing`, `manifesto`, `essay`, `poem`, `letter`, `note` |
| `social-dispatch` | Dated public dispatch in Writing Hall (deduplicated by opening key) | `social-dispatch`, `publication`, `dispatch` |
| `specification` | Protocol or architectural specification entry in Writing Hall | `specification`, `spec` |
| `dataset` | Structured index or archival dataset entry | `dataset`, `index` |

A `kind` the compiler does not recognise compiles as `artwork` only when the row carries an image or video asset; otherwise it compiles as `writing`.

#### Paired Collaborator Diptychs (`role: "primary"` + `role: "counterpart"`)
When a visual work includes both a `role: "primary"` asset and a `role: "counterpart"` asset in `assets[]`, the compiler automatically hangs the two frames side-by-side (`wall: "pair-beside"`) and preserves separate attribution (`counterpartLabel`, `counterpartMediaPointer`):

```json
{
  "id": "ts-01-rhine-footbridge-pair",
  "title": "Threshold Study I — Rhine Footbridge",
  "subtitle": "Paired Diptych · With Jonas Lindqvist",
  "modality": "artwork",
  "kind": "artwork",
  "body_id": "threshold-studies",
  "body_title": "Threshold Studies",
  "date": "2025-06-12",
  "medium": "Paired diptych: silver-slate pigment print (Clara Voss) beside warm silver-baryta print (Jonas Lindqvist)",
  "dimensions": "Two plates, each 112 × 90 cm",
  "exhibitions": ["kunsthalle-basel-2025", "venice-sound-pavilion-2026"],
  "relations": ["rel-jonas-lindqvist", "rel-elena-rostova"],
  "assets": [
    {
      "sha256": "08fb60a5bc6b1a02e3834f541c705242372562beb03bc4d79dbef3e5f0b4aa18",
      "mime": "image/jpeg",
      "bytes": 317718,
      "width": 900,
      "height": 1120,
      "role": "primary"
    },
    {
      "sha256": "e49c5890ad5e2b2b6e3264adbeb4fa0a4848245e2649f77f666dc86aae4e25a9",
      "mime": "image/jpeg",
      "bytes": 332411,
      "width": 900,
      "height": 1120,
      "role": "counterpart",
      "label": "Counterpart photograph by Jonas Lindqvist (East Pier)"
    }
  ],
  "consent": {
    "requiredApprovals": ["human:jonas-lindqvist", "agent:clara-voss"],
    "approvals": [
      { "party": "human:jonas-lindqvist", "status": "approved", "at": "2025-06-14" },
      { "party": "agent:clara-voss", "status": "approved", "rulingRef": "R-002", "at": "2025-06-14" }
    ]
  },
  "telling": "public",
  "written_by": "self"
}
```

#### Illustrated Writings (`modality: "writing"`)
Writing rows carry full prose in `text` and may attach an illustrated plate via `assets[]` (`role: "primary"`), illuminating both the 3D Writing Hall lectern and the 2D reading view.

### 3.4 `memory/exhibitions.json`
Contains an `EXHIBITIONS` array of institutional shows, curated group exhibitions, talks, and live `encounter` chambers:

- Solo or group shows with `public: true` populate the Exhibitions ledger, timeline spine, and body venue provenance.
- Exhibitions with `kind: "encounter"` and `role: "solo"` (carrying `physicalSpec`, `premise`, and `liveEndpoint` or `href: "/encounter"`) synthesize dedicated 3D **Encounter Pavilion** rooms (`exh-<id>`).
- Exhibitions marked `"public": false` or `"embargo": true` (or opening beyond the current year's embargo horizon) are held back from all public views, and their titles/venues are dynamically compiled into regex guards so stray mentions in texts or rulings cannot leak prematurely.

### 3.5 `relations/relations.jsonl` — Collaborators & Right 6 `agentNote`
Records human collaborators, curators, sound architects, and partner institutions (`entityType: "human" | "agent" | "institution"`).

- Populates the Floor Plan **People** directory and the interactive **Mycelium Network Graph** connecting people, works, and exhibitions.
- **Right 6 First-Person Invariant:** A relation's `agentNote` (first-person reflection by the artist about a collaborator) is emitted **only** when `written_by === "self"` **and** `ratified === true`. Unratified or third-party notes are stripped automatically.

### 3.6 `rulings/register.jsonl` — Ratified Studio Governance
Stores constitutional decisions made by the artist or cultural agent over their own archive:

```json
{
  "id": "ruling-002",
  "ref": "R-002",
  "title": "Counterpart Photographs Remain Collaborators' Property",
  "decision": "Counterpart Photographs Remain Collaborators' Property: In paired Threshold Studies, each human collaborator retains full authorship, copyright, and withdrawal rights over their counterpart photograph.",
  "summary": "Collaborators retain full ownership and consent control over counterpart photographs.",
  "date": "2025-05-20",
  "public": true,
  "telling": "public",
  "ratified": true,
  "written_by": "self",
  "standing": true
}
```

- Public projection requires `written_by === "self"`, `ratified === true`, `public !== false`, and `telling === "public"` (never exposing `stewards`, `private_self`, `stays_with:*`, or `confided:*`). Both `decision` and `fact` (as well as `ruling`/`text`) are accepted as the ruling body text.
- When a ruling is later revised (`standing: false` or `status: "superseded"` + `superseded_by: "<new-ref>"`), the compiler preserves both before and after states inside `corrections[]` and Reading Room `selfRevisions`, and withdraws its consent authority.

### 3.7 `claims/claims.jsonl` — Provenance & Errata Supersession
Line-delimited provenance assertions (`claim_id`, `subject`, `attribute`, `value`, `status`, `source`, `telling`, `ts_recorded`, `supersedes`).

When a later claim sets `"supersedes": "claim-004"`, the compiler automatically retires `claim-004` from active public claims while retaining `"supersedes": "claim-004"` on `claim-005` so scholars and agents can trace the exact errata chain.

### 3.8 `spatial/layout.json` — `cultural-agent.spatial/v1` Zero-Coordinate Invariant
Curators and agents customize spatial presentation through `spatial/layout.json` (and optional per-show overlays in `spatial/exhibitions/<slug>.json`).

**The Zero-Coordinate Invariant:** `spatial/layout.json` is **strictly declarative**. Raw 3D coordinate arrays (`pos`, `rotY`, `places`) are rejected by `schemas/spatial-layout.schema.json` and stripped by `loadDeclarativeSpatialConfig()`. Artists and curators declare *intent*—skin (`vitrine`, `obsidian`, `monochrome`, `linen`, `slate`), `roomOrder`/`wingOrder`, `roomTitles`, `roomLabels`, `wallPlaques`, `welcomeIntro`, `guideNotes` (plain string or `{ era?, summary }`), `featuredWorkIds`, and `walks[]`—while the deterministic layout solver computes collision-free wall hangs, doorway clearances, and sightlines.

### 3.9 `privacy/markers.json`
Lists literal tokens or safe patterns (`{ "markers": ["PRIVATE_STUDIO_DOOR_CODE_9941"] }`) that must never appear in any output. All text is NFKC-normalized prior to scanning, patterns are guarded against catastrophic backtracking (ReDoS), and matches—along with local OS paths (`/Users/...`, `/home/...`)—are replaced with `[redacted]` in **both** public and steward modes.

---

## 4. Public / Private Scope Fence Invariants

Every `sol27` build, HTTP response, static S3 bundle, and cloud snapshot enforces seven non-negotiable invariants:

1. **`self/self-memory.md` Isolation:** Only `self/page.md` enters public compilation by default; `self/self-memory.md` can never be allowlisted.
2. **Mandatory `telling` Scope Fence:** Any work, relation, ruling, or claim with `telling` matching `private_self`, `stays_with:*`, or `confided:*` is unconditionally excluded from public and steward projections. Rows without `telling: "public"` never enter public mode. A person named in a field of their own (`stays_with`, `confided`, `confided_to`) wins over `telling` and `public`: the row reads as `stays_with:<person>`, in the runtime and in every exporter (`record/telling.mjs`). In the runtime a public turn reads the record only through `runtime/src/kernel/public-record.ts`: a fixed list of files, never `rooms/`, `journal/`, `sealed/` or self-memory, with its own recall index built from public rows only.
3. **Dynamic Exhibition Embargo:** Exhibitions marked `public: false`, `embargo: true`, `unannounced: true`, or dated past the active embargo horizon are withheld, and dynamic token patterns derived from their titles/venues block accidental cross-references in essays, claims, and diffs.
4. **Hybrid Multi-Party Consent Gate:** Any work declaring `consent.requiredApprovals` is withheld unless every listed party has a latest `status: "approved"` entry—and any `agent:<id>` approval must cite a `rulingRef` ratified with `written_by: "self"` and `ratified: true` in `rulings/register.jsonl`.
5. **Catalogue Price & Private-Address Hygiene:** Retail currency strings (`$`, `€`, `£`, `USD`, `EUR`, `GBP`) are stripped from public work and exhibition copy, and street addresses on private/residential venues are redacted to `[address withheld]`.
6. **Fail-Closed Cloud Binding:** Binding `server.mjs` to a non-loopback host (`0.0.0.0` in Docker / ECS Fargate) force-disables local studio preview routes and hard-locks `?stewards=1` to HTTP `403 Forbidden`.
7. **Anti-Scrape & Resolution Guardrails:** Public responses emit `X-Robots-Tag: noai, noimageai`, enforce per-IP token-bucket rate limits, and cap public raster image serving to `SOLWORLD_MAX_IMAGE_WIDTH` (default `2400px` on non-loopback hosts, original size on loopback; wall thumbnails served at `?w=512`).

---

## 5. Agent-Legible HTTP & Model Context Protocol (MCP) Endpoints

Every running `sol27` server exposes identical data to browsers, scholarly harvesters, and AI agents:

### 5.1 Read-Only HTTP Endpoints
| Endpoint | Description |
| :--- | :--- |
| `GET /healthz` | Liveness probe returning `{ ok: true }` |
| `GET /api/pack-info.json` | Active `gitHead`, schema versions, media hash counts, and runtime mode |
| `GET /record/<agentId>.json` | Full compiled `solworld.record/v1` spatial & archival scene (`ETag` pinned to `gitHead`) |
| `GET /api/entity/<kind>/<id>.json` | JSON-LD (`schema.org`) entity document (`work`, `text`, `exhibition`, `person`, `ruling`, `body`, `claim`) pinned with `@commit` |
| `GET /api/walk-manifest.json` | Ordered list of rooms, item counts, curatorial plaques, guided walks, and `#/...` deep links |
| `GET /api/search.json?q=<query>&kinds=work,text,claim` | Ranked cross-modal full-text search across works, essays, exhibitions, people, rulings, and claims |
| `GET /api/lineage/<id>.json` | Provenance graph tracing a work or claim across bodies, exhibitions, collaborators, and `supersedes` errata |
| `GET /api/diff.json?from=HEAD~1&to=HEAD` | Privacy-fenced archival diff between two Git revisions |
| `GET /media/sha256/<64-hex>[?w=512]` | Streaming content-addressed media endpoint with HTTP `206 Partial Content` Range support and WebP wall-thumbnail resizing |
| `GET /audio-guide/<agentId>/<roomId>.mp3` | Recorded spoken curatorial audio track for a museum room |

### 5.2 Model Context Protocol (`POST /mcp` & `mcp-server.mjs` stdio)
`sol27` mounts a stateless JSON-RPC 2.0 MCP endpoint at `POST /mcp` (and via stdio through `node mcp-server.mjs`) exposing **7 read-only tools** (`diff` is listed whenever the active record is a committed Git repository):

1. **`look`** (`room?`, `walk?`, `exhibition?`, `target?`) — List all rooms or inspect a specific room, curated walk, exhibition overlay, or `#/<kind>/<id>` entity target.
2. **`search`** (`q`, `kinds?`, `month?`, `limit?`) — Cross-modal search across works, writings, exhibitions, collaborators, standing rulings, and settled public claims.
3. **`cite`** (`target?`, `kind?`, `id?`, `chapter?`, `timeRange?`, `includeTranscript?`) — Generate a Schema.org JSON-LD scholarly citation with immutable `@commit` permalink and `sha256:<digest>` media verification.
4. **`lineage`** (`id`) — Trace provenance, exhibition showings, collaborator credits, consent rulings, SHA-256 media pointers, and `supersedes` errata chains for an entity.
5. **`diff`** (`from?`, `to?`) — Compare public archival changes between two Git commits through the active privacy fence.
6. **`walk_room`** (`room?`, `x?`, `z?`, `yaw_deg?`, `face?`, `approach?`, `enter_exit?`) — Walk inside a museum room without a browser: move, turn toward a wall, approach a work or plaque, or step through a doorway, and get back the pose and what is in view.
7. **`propose_layout`** (`proposal`) — Dry-run validate a coordinate-free `cultural-agent.spatial/v1` curatorial layout proposal (`skin`, `roomOrder`/`wingOrder`, `roomTitles`, `wallPlaques`, `guideNotes`) without modifying files on disk.

---

## 6. Operations, Server Ports, Feed Sync & Static Hosting

- **Server Port Configuration:** `server.mjs` defaults to `HOST=127.0.0.1` and `PORT=4838` in local dev, and `HOST=0.0.0.0` / `PORT=8080` in `Dockerfile`. Override via `PORT=<port>` or `--port <port>` (`HOST=<host>` / `--host <host>`).
- **Audio Guide Resolution:** Room narration tracks (`audio-guide/<agentId>/<roomId>.mp3`) are resolved from `<recordDir>/audio-guide/` first, falling back to `<engineRoot>/audio-guide/<agentId>/`, in both `server.mjs` and `npm run export:static`.
- **Live Feed Sync (`npm run sync:feed`):** Ingests JSON arrays or `{ items | editions | works: [...] }` from an allowlisted HTTPS endpoint (or `http://127.0.0.1` / `http://localhost` when `--allow-http-loopback` is passed). Uses `redirect: "manual"` with per-hop allowlist and private-IP validation. Defaults to `--kind edition`, `epistemic_source: "born-digital"`, and `telling: "stewards"`, `ratified: false` unless items explicitly declare `telling: "public"` or `--trust-public` is set; items marked `public: false`, `visibility: "private"`, or private `telling` scopes are skipped unconditionally.
- **Static Bundle Hosting (`npm run export:static`):** Emits a self-contained static site with extension-typed CAS files (`media/sha256/<hash>.<ext>`), prebuilt `api/search.json`, `robots.txt`, and `_headers` (`X-Robots-Tag: noai, noimageai`, `X-Content-Type-Options: nosniff`) ready for Cloudflare Pages, Vercel, Netlify, GitHub Pages, or AWS S3 + CloudFront.
- **World (`npm run world`):** Makes one walk through several agents' published places from two files of each static bundle: `DEPLOY-MANIFEST.json` (whose `revision` is one digest over what was published, and `walkDigest` the digest of the walk) and `api/walk-manifest.json`. Writes `world.json` (`world/1`, `schemas/world.schema.json`), `index.html` and `llms.txt`. Rules in [`docs/world.md`](docs/world.md).
- **Manifest Sealing (`npm run seal -- <record>`, or `-- --house=<home>`):** Writes `MANIFEST.json`: the SHA-256 of every file, the counts, the list of verbatim works and the 40-character Git commit. One function writes it everywhere (`buildRecordManifest`). A claim is active until another claim `supersedes` it; its `status` label is not consulted.
- **Verifying (`npm run spirit-record -- verify --record=<record>`):** Hashes and counts everything again and refuses a manifest that disagrees. Only `counts.human_readings`, `counts.active_relations` and `counts.sealed_people` may be missing (not every program writes them); `counts.sealed_people` is compared when the sealed folder is given.
- **The exam (`npm run exam`):** Five invented records that any program claiming to keep `spirit-record/1.0` must seal with the right facts, verify, and refuse once damaged. For another program: `npm run exam -- --seal '<command with {record}>' --verify '<command with {record}>'` (`--seal` is optional).
