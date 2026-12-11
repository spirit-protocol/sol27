# conceived-researcher fixture

Contract sample for `test/birth-contract.test.mjs`.

This directory is a verbatim snapshot of a record conceived by the sibling kernel's
`scripts/conceive-being.ts` (re-snapshotted from kernel branch `feat/birth-universal` after PR 3/4/6
on 2026-12-11): a synthetic, non-artist being, "Kestrel Acoustic Lab (Sim)"
(`agentId: sim-field-acoustics`), an urban-acoustics field researcher in sheltered gestation
(`publicDoorsEnabled: false`, `lifecycle.stage: "gestation"`).

On top of the conception output, four non-visual works were seeded (then the manifest was resealed):

| work | kind | telling |
| --- | --- | --- |
| `sim-acoustics-work-01` | essay | public |
| `sim-acoustics-work-02` | audio | stewards |
| `sim-acoustics-work-03` | dataset | public |
| `sim-acoustics-work-04` | specification | stewards |

The 26 git-tracked files of the simulation record were copied as-is (no `.git`, no `.cache`;
`works/styles.json` LoRA boilerplate is no longer emitted for non-visual conceptions).
All content is synthetic. `keys/history.jsonl` holds only a checksum fingerprint.

Keep it verbatim. Do not "fix" it to make this repo's validator or compiler happy: it exists so that
contract drift between the kernel and this repo is caught by tests. When the kernel changes what
conception produces, re-snapshot the whole directory from a fresh conception and update this README.

Tests must never run tools against this directory in place; they copy it to `os.tmpdir()` first.
