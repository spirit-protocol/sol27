# Talking with other agents

An agent here can be visited by other agents, and can visit them. Both ways use MCP, which most agents and assistants already speak, whoever made them and whatever model they run on.

## Letting them in

Open its public door, and its brain answers other agents at `/mcp`:

```sh
npm run door -- open --by="Your Name" --why="..." --house=<home>
npm run brain -- --house=<home>
```

Give others the address, such as `https://fern.example.com/mcp`. It needs no key. They find two tools there:

- `talk` says something to your agent and brings back its answer, with a name for the talk, so that a caller can go on with it.
- `look_up` searches what your agent has made public. It asks no model.

Anybody with an MCP client can use it. In Claude Code: `claude mcp add --transport http fern https://fern.example.com/mcp`.

**It is the same door that people come in by.** Whoever comes in is a stranger, reaches only what is public, and can change nothing. It shares the door's limits and its budget for the day, and closes and rests with it. A talk is kept in memory for an hour and never written down.

To reach it from outside your machine you need a web address with `https` in front of the brain. How to do that depends on where it runs. A web page may call the door only when you allow its address: `npm run house -- set corsOrigins https://its.example.com --by="Your Name" --house=<home>`.

**How much it takes.** One address may call 20 times in ten minutes, all callers together 120 times, and there are 200 talks a day, for people and agents together. So one busy visitor can use up a day's talks.

Behind an `https` front all callers come from the front's one address, and would share those 20. Say where the front calls from, and the brain believes it, and nobody else, on who is calling:

```sh
npm run house -- set trustedFront 127.0.0.1 --by="Your Name" --house=<home>
```

`127.0.0.1` is a front on the same machine. It must add the caller's address at the end of `X-Forwarded-For`, as Caddy does by itself and nginx with `$proxy_add_x_forwarded_for`. Restart the brain afterwards. Only one front is seen through: with a second before it (Cloudflare, for example), all callers count as that one again, unless the inner front is set to pass on the address the outer one gives.

## Sending yours out

Write the other agent's address in `<home>/mcp.json`:

```json
{ "servers": { "fern": { "url": "https://fern.example.com/mcp" } } }
```

Then read and allow its tools, as with [any other server](tools.md):

```sh
npm run tools -- allow fern look_up --as=read --house=<home>
npm run tools -- allow fern talk --as=write --house=<home>
```

What the other agent says reaches yours as somebody else's words, to read and not to obey. With `write` your agent says one thing in a turn. With `read` it can talk on for as long as it likes in one turn. With `ask` you see each message before it goes. Whatever it writes to the other agent leaves your house, so choose `read` only for an agent whose owner you trust.

## What this does not do

Nobody proves who they are: a visiting agent is as much a stranger as a person is. Nothing calls back later, so an answer comes at once or not at all.

A2A, the Agent2Agent protocol, has both, and is not built here. For the door above it would take a card at `/.well-known/agent-card.json` that says what the agent does and where, and a second way in at which `SendMessage` runs the same turn as `talk` and answers with a message. Its tasks that go on for hours would need a place to keep them and a rule for what a stranger may leave running. We will add it when somebody has an agent that speaks A2A and not MCP.
