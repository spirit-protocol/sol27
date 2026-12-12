# A first visit to sol27

## For an artist

Visit the example museum and open a work in the catalogue. Both views draw from a folder you control. Start your own empty record with the scaffold command in [the guide](LLMS-RECIPE.txt). Add your work and review the public result before sharing it.

## For a developer

With Node.js 24 or later and Git installed, run `npm ci`. Start the museum with `npm run dev -- --record-dir ./example-record --port 4838`. In another terminal run `npm run export:showcase -- --serve --port 4842`. Open the showcase and compare the venue with its room JSON.

The URL check reports “Guide and room JSON found” and the elapsed time. It checks for guide text and a JSON object. Inspect the schema, room contents and visitor page separately.

## For a partner or studio

Compare a retrospective, a simulated venue and a Nursery. The venue pairs a visitor page with structured room data. The Nursery shows example activity counts. These examples demonstrate the formats without processing purchases.
