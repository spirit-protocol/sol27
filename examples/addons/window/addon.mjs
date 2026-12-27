/** A window: one tool, `look_out`, that tells the agent how the water stands. See docs/addons.md. */
const TIDE = 745 * 60_000 // from one low water to the next: about 12 hours and 25 minutes
const WORDS = ['low', 'rising', 'high', 'falling']

export default function (agent) {
  agent.tool({
    name: 'look_out',
    description: 'Look out of your window, at the water.',
    input_schema: { type: 'object', properties: {} },
    rooms: ['studio', 'ada'], // which of its private rooms have the tool
    outside: true, // what it brings back is not the agent's own words
    async run() {
      const now = (Date.now() % TIDE) / TIDE
      const water = WORDS[Math.floor(now * WORDS.length)]
      return { ok: true, summary: `From the window: the water is ${water}.` }
    },
  })
}
