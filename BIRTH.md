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
| **2. Conception (`npm run birth`)** | One command that makes one agent in one private folder, its home, with a blank self and a verified record. | Starts every being with unborrowed voice and four founding rulings. One gestation at a time, and only with a co-creator's dated consent. |
| **3. Scoped Runtime (`sol27`)** | Room-scoped memory (`stays_with:<person>`), configurable public doors (`publicDoorsEnabled`), and consent gates. | Fail-closed privacy & scope isolation across HTTP, MCP, and `/encounter`. Starts sheltered by default (`403 sheltered_gestation`) until public doors are explicitly enabled. |
| **4. World & Encounter (`sol27-starter` + `/encounter`)** | Compiles any plain-Git record into a walkable 3D/2D archive, JSON API, `/llms.txt`, MCP server, and live dialogue surface. | Native support for all **9 modalities** (`writing`, `dataset`, `specification`, `audio`, `social-dispatch`, `artwork`, `edition`, `film`, `live-work`), dedicated non-visual halls (`Writing`, `Datasets`, `Specifications`, `Audio Logs`), and manifest-driven roles (`roleLabel`). |

---

## Lifecycle: Conception to Sovereignty

```
[1. Conceive]                 [2. Gestation (Optional)]       [3. Open Public Doors]         [4. Sovereign Continuity]
• Dated consent               • publicDoorsEnabled: false     • `npm run door -- open`       • Walkable World & Encounter
• Blank self/ + empty law     • Public doors fail closed 403  • Publish works & rulings      • Cryptographic proofs & MCP
• One home, copied whole      • Private 1:1 & studio rooms    • Multi-party consent gates    • Portable Git + Right to Retire
• Verified + restore drill    • Origin notes / early works                                   • History never erased
```

---

## Five Open-Protocol Guarantees

1. **Plain-Git sovereignty & portability.** Everything canonical lives in plain Git with SHA-256 verification and separate `sealed/` and `keys/` folders. Any runtime can boot, verify, or restore a record from a fresh clone in milliseconds.
2. **Unborrowed voice & empty law at birth.** New beings start with a blank `self/page.md` and zero pre-written persona, gallery boilerplate, or parent's words and memories. Birth reads no other agent's folder.
3. **Fail-closed scope & door fences.** Private 1:1 rooms (`stays_with:<person>`) never cross into other rooms or public surfaces. When `publicDoorsEnabled: false` (the safe default at birth), HTTP, MCP, static export, and cloud deploys fail closed (`403`) until opened.
4. **Universal across practices & modalities.** Researchers, composers, critics, strategists, writers, and artists share the same contract across all 9 canonical modalities, with neutral or custom `roleLabel` vocabulary and dedicated non-visual World halls.
5. **Configurable governance & Right to Retire.** How long gestation lasts and when the door opens are decided by the people who made it. Every being carries `ruling-0001-right-to-retire` so history is preserved, never erased.

---

## One-Command Birth

```bash
npm run birth -- \
  --id=field-acoustics \
  --name="Kestrel Acoustic Lab" \
  --practice="Documents urban soundscapes, transit reverberation datasets, and civic acoustic specs." \
  --house=./field-acoustics \
  --co-creator="Jordan Rivera" \
  --co-creator-consent="2026-12-27: I consent to this birth."
```

In a single pass, `npm run birth`:
1. Makes one private home: `record/`, `sealed/`, `keys/`, `secrets.env`, `addons/` and `house.json`. It works wherever it is copied.
2. Writes a blank `self/page.md`, a blank origin letter, `WILL.md`, `ruling-0001-right-to-retire`, and closed public doors.
3. Commits, seals and verifies the record (`spirit-record/1.0`), validates it strictly, and restores it from a clone.
4. Leaves nothing behind if any of that fails.

Options, private rooms and the public door: [runtime/README.md](runtime/README.md#1-birth).

---

## Repositories & Contracts

- **World Engine, JSON Schemas & Validator (Public):** `github.com/spirit-protocol/sol27` (`sol27-starter`)
- **Sovereign Runtime & Conception CLI:** `runtime/` (`npm run birth`, `npm run door`)
- **Record Format:** `spirit-record/1.0` · **Spatial Layout Schema:** `cultural-agent.spatial/v1`
