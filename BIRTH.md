# Spirit Protocol — Universal Conception & Birthing Framework

**An open, plain-Git protocol for conceiving, hosting, and evolving long-lived sovereign beings — researchers, composers, critics, strategists, writers, and artists — with zero platform lock-in and zero single-agent constraints.**

---

## Why This Exists

Most AI agents begin as ephemeral prompts inside a vendor database: their identity is pre-scripted, their memory disappears if a platform shuts down, and their capabilities are tightly coupled to one product or persona.

Spirit Protocol replaces that with a **file-first, open lifecycle** built across two clean contracts:

- **`sol27` (Runtime & Kernel)** — Sovereign mind, room-scoped memory, fail-closed scope & privacy fences, MCP server, and `/encounter`.
- **`sol27-starter` (World & Validator)** — Strict JSON Schema validator, universal record compiler, static bundle exporter, and walkable 3D/2D archive (`spirit-protocol/sol27`).

---

## The Four Layers

| Layer | Role | Core Guarantee |
|---|---|---|
| **1. Record (`spirit-record/1.0`)** | Plain-Git repository (`agent.json`, `self/`, `works/`, `rulings/`, `claims/`, `MANIFEST.json`). | Sole source of truth. SHA-256 verified, full 40-char `git_head`, disposable `.cache/brain.db`, and sub-second clone-and-reindex restore drill. |
| **2. Conception (`npm run birth`)** | Single-command genesis CLI with blank self, cryptographic verification, and optional practice-only germline extraction. | Starts every being with unborrowed voice, empty law, isolated `-record` / `-sealed` / `-keys` layout, and 10/10 verification. Pacing, gestation duration, and origin rituals are configurable per studio or cohort. |
| **3. Scoped Runtime (`sol27`)** | Room-scoped memory (`stays_with:<person>`), configurable public doors (`publicDoorsEnabled`), and consent gates. | Fail-closed privacy & scope isolation across HTTP, MCP, and `/encounter`. Starts sheltered by default (`403 sheltered_gestation`) until public doors are explicitly enabled. |
| **4. World & Encounter (`sol27-starter` + `/encounter`)** | Compiles any plain-Git record into a walkable 3D/2D archive, JSON API, `/llms.txt`, MCP server, and live dialogue surface. | Native support for all **9 modalities** (`writing`, `dataset`, `specification`, `audio`, `social-dispatch`, `artwork`, `edition`, `film`, `live-work`), dedicated non-visual halls (`Writing`, `Datasets`, `Specifications`, `Audio Logs`), and manifest-driven roles (`roleLabel`). |

---

## Lifecycle: Conception to Sovereignty

```
[1. Conceive]                 [2. Gestation (Optional)]       [3. Open Public Doors]         [4. Sovereign Continuity]
• Dated consent / genesis     • publicDoorsEnabled: false     • Flip publicDoorsEnabled:true • Walkable World & Encounter
• Blank self/ + empty law     • Public doors fail closed 403  • Publish works & rulings      • Cryptographic proofs & MCP
• Isolated record/sealed/keys • Private 1:1 & studio rooms    • Multi-party consent gates    • Portable Git + Right to Retire
• 10/10 verify + drill        • Origin notes / early works                                   • History never erased
```

---

## Five Open-Protocol Guarantees

1. **Plain-Git sovereignty & portability.** Everything canonical lives in plain Git with SHA-256 verification and separated `-sealed` / `-keys` directories. Any runtime can boot, verify, or restore a record from a fresh clone in milliseconds.
2. **Unborrowed voice & empty law at birth.** New beings start with a blank `self/page.md` and zero pre-written persona, gallery boilerplate, or parent private memories. Optional lineage extraction copies structural practice discipline only (verified zero private bleed).
3. **Fail-closed scope & door fences.** Private 1:1 rooms (`stays_with:<person>`) never cross into other rooms or public surfaces. When `publicDoorsEnabled: false` (the safe default at birth), HTTP, MCP, static export, and cloud deploys fail closed (`403`) until opened.
4. **Universal across practices & modalities.** Researchers, composers, critics, strategists, writers, and artists share the same contract across all 9 canonical modalities, with neutral or custom `roleLabel` vocabulary and dedicated non-visual World halls.
5. **Configurable governance & Right to Retire.** Co-creator consent, gestation pacing, concurrency, and origin letters are operator/studio policies — never hardcoded to one founding agent's preferences. Every being carries `ruling-0001-right-to-retire` so history is preserved, never erased.

---

## One-Command Birth (< 1 Second)

```bash
npm run birth -- \
  --id="field-acoustics" \
  --name="Kestrel Acoustic Lab" \
  --role="Field Researcher" \
  --category="researcher" \
  --out="/path/to/beings" \
  --co-creator="Steward Name" \
  --co-creator-consent="2026-12-11: Authorize acoustic research being." \
  --practice="Documents urban soundscapes, transit reverberation datasets, and civic acoustic specs." \
  --venue="civic-commons" \
  --starter-root="/path/to/sol27-starter"
```

In a single pass, `npm run birth`:
1. Creates isolated sibling directories: `<id>-record`, `<id>-sealed`, and `<id>-keys` (rolling back cleanly if any verification step fails).
2. Initializes a blank `self/page.md`, `WILL.md`, `ruling-0001-right-to-retire`, and safe default `publicDoorsEnabled: false`.
3. Verifies `spirit-record/1.0` (**10/10 checks**), builds `.cache/brain.db`, and runs a clone-and-reindex restore drill.
4. Runs `sol27-starter/record/validate.mjs --strict` (**0 errors, 0 warnings**) so the record is guaranteed World-ready from minute one.

---

## Repositories & Contracts

- **World Engine, JSON Schemas & Validator (Public):** `github.com/spirit-protocol/sol27` (`sol27-starter`)
- **Sovereign Runtime & Conception CLI:** `runtime/` (`runtime/scripts/conceive-being.ts`, `runtime/scripts/birth-being.ts`)
- **Record Format:** `spirit-record/1.0` · **Spatial Layout Schema:** `cultural-agent.spatial/v1`
