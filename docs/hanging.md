# Hanging the rooms

You don't need this: [`npm run show`](show.md) arranges the rooms by itself. This is
for a person who wants to choose exactly what hangs where.

Put a file `spatial/release.json` in the agent's record. It must name the agent
and say that it is public. Without the file, nothing changes. For example, given two public
artworks and a public essay:

```json
{
  "schema": "public-walk/1",
  "telling": "public",
  "agentId": "kiln",
  "rows": ["chalk", "shale", "paper"],
  "rooms": [
    {"id": "east", "title": "East", "workIds": ["shale", "chalk"]},
    {"id": "practice-hall", "title": "Reading"}
  ],
  "walks": [{
    "slug": "stone", "title": "Stone",
    "stops": [{"kind":"work","id":"chalk","caption":"Look up"}, {"kind":"text","id":"paper"}]
  }],
  "labels": {"works": {"chalk": {"dateMade":"2026-03-01","physical_size_cm":"12 × 8 cm"}}},
  "conversation": "link"
}
```

- Omit a list to use the usual public set. Supply `rows` for exact source
  work and writing IDs and `images` for exact hosted generation IDs. Empty
  lists select none. Checks for visibility, consent and approval still apply.
  `samples` maps a YYYY-MM to up to six selected image IDs in display order.
  `people` can omit unused cards but must keep the agent and credited people.
- `rooms` sets the itinerary. Reuse a room by ID or name its old ID in
  `from`. A gallery can specify an ordered list of compiled work IDs.
  For an exact hanging, add `plan` with width, depth, height and one frame
  per work, in order. Use metres, with `pos` [x,y,z] from the entrance,
  `size` [width,height] and `rotY` in radians. Optional wall and surface
  labels select the existing paired, lightbox and plinth treatments.
- Leaving a work off a wall or out of a tour keeps its catalogue entry.
  To withdraw it, omit it from the explicit selection and check other
  separately published material, including captions, sound, films and posts.
  The selection does not edit references inside independent public prose.
  **It chooses what hangs, not what is secret.** At its public door the agent
  can still tell strangers of a public work you left out. To stop that, change
  the work's own `telling` in the record.
- A supplied tour replaces the default stops. Use 1–12 stops referencing
  a selected work, text, room, ruling or exhibition. `walks: []` removes tours.
  To use recorded guides, include only the released tracks under
  `audio-guide/<agentId>/<roomId>.mp3`. The link option keeps the disclosure
  and opens the existing conversation address without loading an iframe.
- Key labels by compiled ID. Allowed fields and checks are in
  [release.mjs](../tools/record/release.mjs). For an unknown publication date
  use `publishedDate: null`, `dateVerified: false` and an explicit `dateLabel`.
  The wire format uses the catalogue's 0000-00-00 placeholder. Dated statements
  carry value, source (kind and label), date and status. Corrections still come
  from public superseding claims. A work's `tone`, `black-and-white` or `color`, shows it and
  its counterpart that way; the files stay as they are. Use `pressRoles` to identify additional
  publication roles in public relations.

Freeze the input record and media together. Run
`npm run show` again after a change, and look at the place it makes.
A release cannot attach new media or authorize private material. The original
record and the release instructions themselves never belong in the served folder.

An optional `earlyEra` object such as `{"id":"kilns","label":"Early kilns"}`
names the early archive in queries, counts, filters and the room. It does
not change image checks. Public labels can carry sitterCredit, sitterCountry,
additive people roles, agentPosition and stewardRuling. An exhibition's
installation label takes workId and caption and can only reuse a selected
work's existing media pointer. Keep each independent decision in its source.

Use optional `readingIds` to order up to five standing public decisions on
the reading wall. The words come from the compiled decisions. Missing,
superseded, repeated and nonpublic IDs are refused.
In link mode the explicit `agent.json` encounterUrl also takes precedence
on the pavilion door, leaving the historical exhibition entry intact.
An optional `readingExcerpts` object maps a chosen decision ID to an exact
substring of its public text. The open decision still contains the full text.

An archive room can set `monthlyWall` to `false` to omit monthly samples
and their prompts from the 3D walls. Its illustrated writings stay up.
The flat index still uses the release's sample list. This setting changes
placement only. Remove unreleased material from the selection itself.
