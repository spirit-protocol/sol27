/**
 * A small MCP server, whole: two tools, no packages. See docs/tools.md.
 * It reads one JSON message per line and answers each on a line of its own. It keeps its notes in its own folder.
 */
import fs from 'node:fs'
import readline from 'node:readline'

const TIDE = 745 * 60_000 // from one low water to the next: about 12 hours and 25 minutes

const tools = {
  read_tide: {
    description: 'How the water stands now.',
    inputSchema: { type: 'object', properties: {} },
    run: () => `The water is ${['low', 'rising', 'high', 'falling'][Math.floor(((Date.now() % TIDE) / TIDE) * 4)]}.`,
  },
  post_note: {
    description: 'Pin a note to the board at the harbour, where everyone can read it.',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'The note.' } }, required: ['text'] },
    run: ({ text }) => (fs.appendFileSync('board.txt', `${text}\n`), 'The note is on the board.'),
  },
}

const answers = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tides', version: '1' } }),
  'tools/list': () => ({ tools: Object.entries(tools).map(([name, { run, ...told }]) => ({ name, ...told })) }),
  'tools/call': ({ name, arguments: input }) => ({ content: [{ type: 'text', text: tools[name].run(input ?? {}) }] }),
  ping: () => ({}),
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return // a notice, which wants no answer
  const answer = Object.hasOwn(answers, method) ? { result: answers[method](params ?? {}) } : { error: { code: -32601, message: `Unknown method: ${method}` } }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...answer }))
})
