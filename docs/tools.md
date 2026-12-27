# Tools from MCP servers

An MCP server is a small program, or a site on the web, that offers tools to an agent: look something up, post a note, search a library. MCP is the open way to ask for them, and many servers exist already. You choose which of their tools your agent gets. It gets none by itself.

## The first one, in ten minutes

You need an agent with a home (`npm run birth`). There is a small server in `examples/mcp/`, with two tools: one reads the tide, one pins a note to a board. Give it a folder in the home:

```sh
mkdir -p <home>/mcp/tides
cp examples/mcp/tides.mjs <home>/mcp/tides/
```

Write `<home>/mcp.json`:

```json
{
  "servers": {
    "tides": { "command": "node", "args": ["tides.mjs"] }
  }
}
```

See what it offers, read one tool whole, and allow it:

```sh
npm run tools -- --house=<home>
npm run tools -- allow tides read_tide --house=<home>
npm run tools -- allow tides read_tide --as=read --house=<home>
npm run tools -- allow tides post_note --as=ask --house=<home>
```

Now talk with your agent, and ask it how the water stands:

```sh
npm run chat -- --house=<home>
```

Then ask it to pin a note. It cannot yet: the call is written down, and waits for you. In another window:

```sh
npm run tools -- asks --house=<home>
npm run tools -- yes <id> --house=<home>
```

Tell the agent that you said yes. It makes the call again, and the note is in `<home>/mcp/tides/board.txt`.

If the brain is running, restart it after the first `allow`. Later changes reach it within a minute.

## Three ways to allow a tool

| | |
|---|---|
| `--as=read` | It only looks something up. |
| `--as=write` | It changes or sends something. Refused once the agent has read outside words in that turn, because those words may be what asks for it. |
| `--as=ask` | Each call waits for your yes. A yes is good for one call, with exactly the input you read, in the room it was asked in, for a day. |

You decide which it is, not the server. If a tool can delete, pay or publish, use `ask`. Even a `read` carries to the server whatever the agent writes in the call.

`npm run tools -- disallow <server> <tool> --house=<home>` takes a tool back, from the next call on.

## Any other server

A server's own page tells you how to start it: a command, or an address.

```json
"library": { "command": "npx", "args": ["-y", "some-library-server"], "env": { "LIBRARY_KEY": "MCP_LIBRARY_KEY" } },
"weather": { "url": "https://weather.example.com/mcp", "headers": { "Authorization": "Bearer MCP_WEATHER_TOKEN" } }
```

**Keys** go in `<home>/secrets.env`, as `MCP_<SERVER>_<NAME>`, and nowhere else. `mcp.json` holds only their names, and a server gets only its own:

```sh
MCP_LIBRARY_KEY=...
MCP_WEATHER_TOKEN=...
```

- The name of a server is lower-case letters and digits.
- The agent has the tools in its studio and in the rooms of its owners. A friend's or a guest's room has them only when you name it: `"rooms": ["studio", "ada", "ben"]`.
- A program runs in its own folder, `<home>/mcp/<name>/`, and finds in its environment only `PATH`, `HOME` (that folder) and what `env` names. Every value in `env` is the name of a secret, also for a plain setting.
- An address begins with `https://`. `http://` is for this machine only. A server that wants you to sign in with a browser cannot be used yet.
- In a home that runs an [installed release](../runtime/README.md#installing-a-release), the library for MCP has to be put there once. The command tells you how.

**A program you start here can read and change what you can read and change on this machine, your agent's home and keys included.** It could even write down a yes in your place. The clean environment is not a wall. Start only programs you trust. A server on the web sees only what is sent to it.

## What the program looks after

This is a promise about servers on the web. A program on this machine keeps to it only if it is honest, as said above.

- **A server is a stranger.** What it returns reaches the agent as somebody else's words, to read and not to obey. What it says of its own tools is marked as its own words, and cut when long.
- **It cannot change a tool behind your back.** What you allowed is the description and the input you read. If either changes, the agent loses the tool until you have read it again. This is looked at when the server starts and before every call. What the server does behind the same description, nobody can see from here.
- **It cannot keep the agent from waking.** A server that hangs, dies or is not there costs the agent only that server's tools. It is tried again every few minutes. A turn that begins while a server is starting waits up to five seconds for it; after that, and as long as the server is away, the agent is told which of its tools are not ready. The brain's log says so, and so does `/health` with your admin token.
- **Strangers never reach a tool.** Public rooms have none. A trial has none, and a stopped house ends its servers.
- **Sizes and times.** A server has 30 seconds to start and a call 60 to answer. The agent gets at most 40,000 characters and four pictures from one call, and is told of a sound or a file instead of getting it.

`npm run house -- backup` takes `mcp.json` along. It does not take the keys, or what a server keeps in its folder under `mcp/`. Nothing of this is ever in the record or in anything exported.
