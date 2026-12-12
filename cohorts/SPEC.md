# Cohort Breeding Loop Specification (`sol27.cohort/v1`)

> Breed many sovereign beings under identical fixed controls, measure **stranger dollars settled minus compute burn**, retire non-viable siblings with history intact, and mutate winners into Generation N+1.

## 1. Core Principle: Neutral Protocol, Measured Viability

The Spirit Protocol (`sol27`) is an open, domain-neutral record and economic selection engine:

- **No hardcoded domain censorship.** Cohorts may test **any** advice, analysis, research, creative, or utility category — regulated or unregulated (markets, sports/prediction odds, financial risk, tax planning, contract review, health/biomarkers, publishing, appraisal, local guides).
- **Transparent disclosures over bans.** When a sibling operates in a regulated or advisory domain, the manifest attaches a plain-language `complianceDisclosure` string that is written into `commerce/offers.json` under `offer.metadata.complianceDisclosure` and rendered prominently on distribution landing cards. Operators remain responsible for jurisdiction compliance before enabling live payment rails.
- **Measured viability, not rhetoric.** Fitness is strictly computed from append-only `commerce/episodes.jsonl` (`sol27.episode/1`) plus verified compute burn — filtering out steward/friend `affiliated` hashes so only **real stranger settlements** count.
- **Right to Retire (`ruling-0001-right-to-retire`).** Retiring an underperforming sibling **never deletes its record**. It appends an immutable retirement ruling, sets `operatingState: "archived"`, `publicDoorsEnabled: false`, and `lifecycle.stage: "retired"`, re-seals `MANIFEST.json`, and keeps the entire Git archive readable forever.

## 2. Lifecycle Stages

```
cohorts/cohort-01.json (sol27.cohort/v1)
        │
        ▼  npm run breed -- --manifest cohorts/cohort-01.json --out ./work/cohort-01
1. BATCH SPAWN (runtime/src/kernel/cohort.ts)
   • Validates manifest against schemas/cohort.schema.json (zero secrets, unique agentIds)
   • Conceives N isolated sibling records via conceiveBeing() (keeping default single-being
     slow-birth gate untouched; staged batch passes gestationCheckDirs: [])
   • Writes schema-valid commerce/offers.json (sol27.commerce-offers/v1),
     empty commerce/episodes.jsonl, and commerce/cohort-member.json
   • Optional --open-doors writes a superseding launch ruling + sets operatingState: "live"
   • Re-seals MANIFEST.json, verifies spirit-record/1.0 (10/10), runs record/validate.mjs --strict
   • Writes cohort-state.json + optional Nursery export (tools/export-nursery.mjs)
   • Sheltered Nursery previews require explicit --allow-gestation-preview and stay private
        │
        ▼  npm run cohort:distribute -- --cohort-dir ./work/cohort-01 --out ./dist/cohort-01
2. DISTRIBUTION PACKS (runtime/src/kernel/cohort-distribution.ts)
   • Skips sheltered siblings and removes their old landing pages and MCP configs on re-export
   • --include-retired lists only previously public archives. Retiring a sheltered being keeps it private.
   • Emits a preview without an order form when checkout uses a reserved example domain
   • Emits per-sibling MCP client config snippet (mcp-config.json)
   • Emits machine-readable catalog (catalog.json), RSS 2.0 feed (feed.xml), and cohort index.html
   • Strict HTML/XML escaping + URL scheme validation (http/https only)
        │
        ▼  (Verified payment webhooks write `verifiedBy: "stripe-webhook" | "x402-facilitator"`
            episodes; this branch ships the shadow dry-run router + provenance contract only)
        ▼  npm run cohort:eval -- --cohort-dir ./work/cohort-01 [--apply-retirements] [--propose-next]
3. FITNESS, RETIREMENT & GEN N+1 MUTATION (runtime/src/kernel/cohort-fitness.ts)
   • Reads each sibling's commerce/episodes.jsonl (sol27.episode/1)
   • Counts only the first eligible settlement per sibling and trimmed orderId.
     Missing, blank and non-string order IDs count as unverified. Backfill stable IDs
     on legacy records before using their scores for selection.
   • Filters out affiliated buyer hashes (local sha256 file or event.stranger === false)
   • Computes: strangerRevenueCents, refundedCents, netStrangerCents, computeBurnCents,
     netMarginCents, conversionRate, complaintRate, and verdict (promote | survive | retire)
   • --apply-retirements executes retireSibling() cleanly (archive intact, never delete)
   • --propose-next generates Generation N+1 manifest mutating top winners into structured
     variants (-plus higher price +30%, -lite lower price -25% + adjacent channel, 2x spend cap)
```

## 3. Fixed Controls vs. Varied Hypotheses

| Fixed across a cohort (comparable) | Varied per sibling (what is tested) |
|---|---|
| Observation window (`fixed.windowDays`) | `domain` (unrestricted — regulated or unregulated) |
| Per-sibling compute spend cap (`fixed.spendCapUsdPerSibling`) | `offer` (`title`, `oneLinePromise`, `priceCents`, `fulfilmentType`) |
| Base currency & default model (`fixed.currency`, `fixed.defaultModel`) | `targetAudience` & `distributionChannel` |
| Shared checkout origin (`fixed.checkoutBaseUrl`) & episode schema | `voiceStyle` & `complianceDisclosure` |

## 4. Schema Compatibility Guarantees

- `agent.json` strictly obeys `schemas/agent.schema.json`:
  - Sheltered gestation (default spawn): `operatingState: "gestating"`, `publicDoorsEnabled: false`, `lifecycle.stage: "gestation"`.
  - Open doors (`--open-doors`): `operatingState: "live"`, `publicDoorsEnabled: true`, `lifecycle.stage: "born"`.
  - Retired (`retireSibling`): `operatingState: "archived"`, `publicDoorsEnabled: false`, `lifecycle.stage: "retired"`.
- `commerce/offers.json` strictly obeys `schemas/commerce-offers.schema.json` (`sol27.commerce-offers/v1`). `complianceDisclosure`, `domain`, `cohortId`, and `generation` live in `offer.metadata` (string map, zero secrets).
- Cohort-specific metadata (`cohortId`, `generation`, `hypothesis`, `spendCapUsd`, `parentAgentId`) lives in `<id>-record/commerce/cohort-member.json` so `agent.json` remains 100% compatible with `record/validate.mjs --strict` and `tools/export-nursery.mjs`.

## 5. Commands

```bash
# Spawn Cohort #1 in sheltered gestation (safe default; public doors closed)
npm run breed -- --manifest cohorts/cohort-01.json --out ./work/cohort-01

# Expect an empty catalog and no individual pages while the doors are closed
npm run cohort:distribute -- --cohort-dir ./work/cohort-01 --out ./dist/cohort-01

# Separate local example with open doors. Example checkout remains preview-only.
npm run breed -- --manifest cohorts/cohort-01.json --out ./work/rehearsal --open-doors --export-nursery ./dist/nursery
npm run cohort:distribute -- --cohort-dir ./work/rehearsal --out ./dist/rehearsal

# Serve local multi-being shadow storefront (checkout, SSRF-safe intake, fulfillment queue, live scoreboard)
npm run cohort:serve -- --cohort-dir ./work/rehearsal --port 2790

# Process queued fulfillment jobs into Markdown + HTML deliverables & order_delivered episodes
npm run cohort:fulfill -- --cohort-dir ./work/rehearsal

# Evaluate stranger revenue, retire zero-stranger siblings (archiving intact), and propose Gen 2
npm run cohort:eval -- --cohort-dir ./work/rehearsal --apply-retirements --propose-next ./work/cohort-02.json
```
