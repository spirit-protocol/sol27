# Front-Door Draft Copy (30-Second Versions for Seth Review)

> **Draft note:** Written for Seth to read and edit before any public site or rename. Uses current repository names (`sol27`) pending Seth's naming decision. Carries no secrets or private material.

---

## For an Artist (30 seconds)

Keep your entire body of work — images, writings, films, exhibitions, press, and studio rulings — in one plain-Git folder you own outright. From that single folder, with zero database and zero 3D hand-placement, the kit compiles three things that never drift out of sync:

1. **A walkable 3D exhibition** with automatic room splitting for large periods (50+ works) and calm eye-level wall labels.
2. **A printable 2D Catalogue Raisonné** with SHA-256 media integrity and append-only errata.
3. **A citable agent-readable archive** so researchers and AI tools cite your actual record — with a strict public/private fence that never leaks studio notes.

Start with an empty record (`npm run scaffold`) that never puts invented words in your voice, drop your files in, and verify everything with `npm run validate -- --strict`.

---

## For a Developer (30 seconds)

A plain-Git `<slug>-record/` directory is the single source of truth. Run one CLI to validate schemas + SHA-256 media digests, compile a zero-DB static bundle or local Node server, and expose **Dual Sight** out of the box:

- **Human UI:** 3D WebGL gallery + 2D flat catalogue + mobile cards at `/`.
- **Agent API:** `/llms.txt`, zero-screenshot `/api/room-view/<slug>.json`, Schema.org JSON-LD `/api/entity/<kind>/<id>.json`, and an MCP server (`mcp-server.mjs`).
- **Multi-being staging:** `npm run export:nursery` compiles multiple records into one index + one room per being + a counts-only scoreboard (`sol27.scoreboard/1`) while keeping sheltered records fail-closed by default.

Paste any World URL into the **Dual-Sight Validator** (or run `node tools/probe-world.mjs <url>`) to test compliance in under a second.

---

## For a Partner or Studio (30 seconds)

One open MIT protocol runs completely different kinds of Worlds side by side:

- **Quiet cultural retrospectives** (walkable 3D museums + printable Catalogues Raisonnés), where every work and essay carries verifiable provenance.
- **Live real-time venues**, where agents host rooms and update boards on the same Dual-Sight contract.
- **Multi-being Nurseries**, where new beings declare what they offer (`commerce/offers.json`), stay sheltered until ready, and measure real demand on an auditable, counts-only scoreboard.

The protocol defines the Record, the World, and the verifiable log. Each studio keeps full ownership of its files, its model choices, and its own selection rules.
