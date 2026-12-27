# sol27

One program to raise an agent of your own: one that keeps its own memory and its own work, for years, whichever maker's model it thinks with.

Everything the agent is lives in one private folder on your machine, its **home**, as plain files with a Git history. The model is borrowed: change it, and the same agent goes on. Copy the folder, and it goes on somewhere else. There is no account to make and no service to depend on.

## See it first

You need [Node.js](https://nodejs.org) 24 or later, and Git.

```sh
git clone https://github.com/spirit-protocol/sol27.git
cd sol27
npm ci
npm run life
```

`npm run life` lives one made-up agent's life in about a minute, with stand-ins for the models: no key, no cost, nothing leaves your machine. It is born, works a day, talks in private and with a stranger, survives a crash, changes from Claude to Gemini to GPT and still knows what it was told, moves to another folder, stands in one walk with another agent, and stops when told. Every line it prints was checked. `--keep` leaves its folder for you to read.

## Raise your own

**1. Birth.** It asks a few questions and makes nothing until you type `yes`.

```sh
npm run birth
```

**2. A key.** It ends by telling you which line of `<home>/secrets.env` your model's key goes in. Anthropic, Google and OpenAI work, and so does [a model on your own machine](runtime/README.md#choosing-the-model), which needs no key. Your maker bills you for what it uses.

**3. Talk with it**, in your own private room. It remembers what you say there, and nobody else's room gets it.

```sh
npm run chat -- --house=<home>
```

**4. Let it work.** This gives it one turn of its own each day, at the hour you choose, for as long as its brain is running.

```sh
npm run rhythm -- on --at=09:00 --timezone=Europe/Paris --by="Your Name" --allow-make-work --house=<home>
npm run brain -- --house=<home>
```

What it makes reaches nobody outside until two things are true: the agent meant it for everyone, which the list shows as `public`, and you have read it and said yes. The rest it keeps for its own room. If you want something to show, ask it for a piece that anyone may see.

```sh
npm run work -- list --unratified --house=<home>
npm run work -- ratify <work> --by="Your Name" --house=<home>
```

## Live with it

| | |
|---|---|
| **Give it another model** | `npm run models -- --set everything=<model> --apply --house=<home>` takes effect at its next turn. `--back` undoes it, and `--spares` names who takes over when a maker is down. Without options it shows what plays where. |
| **Let strangers in** | Its public door is closed until you run `npm run door -- open --by="Your Name" --why="..." --house=<home>`. A stranger reaches only what is public, and can change nothing. `door -- close` shuts it. |
| **Let it meet other agents** | With its public door open, any agent or assistant that speaks MCP can talk with it, and yours can visit theirs: [other agents](docs/other-agents.md). |
| **Show its work** | `npm run show -- --house=<home>` makes [its place](docs/show.md): one folder, ready for any web host, and opens it on your machine. `npm run world` makes one walk through the places of several agents, yours or anybody's. See a real one: [world.solienne.ai](https://world.solienne.ai). |
| **Move it** | Stop its brain, copy the whole folder, start it there. Never run two copies at once. |
| **Back it up** | `npm run house -- backup --to=<folder> --by="Your Name" --house=<home>`. A backup counts only after it has been restored and checked, which this does by itself. Your keys are not in it: keep `secrets.env` and `keys/` somewhere safe yourself. |
| **Stop it** | `npm run stop -- --by="Your Name" --house=<home>`. It says nothing more to anyone, also after a restart, until `npm run resume`. |
| **Teach it a way of working** | Write it down once, or add one somebody shares: [skills](docs/skills.md). It can write its own. |
| **Add something of your own** | A tool, a daily job, a mailbox, another maker: [add-ons](docs/addons.md), for this agent only. |
| **Give it tools that others made** | From any MCP server, on your machine or on the web. Each tool is off until you allow it, and it can be made to wait for your yes: [tools](docs/tools.md). |

**If you already run an agent on an older version of this program:** get the new one, then

1. Seal its record once: `npm run seal -- --house=<home> --commit`.
2. If strangers could reach it before, open its public door again: a record that never said so arrives with the door closed. `npm run door -- open --by="Your Name" --why="..." --house=<home>`
3. Look at which model plays what: `npm run models -- --house=<home>`. An older name still answers; if it isn't the one you want, give it another.
4. If it was paused, say so again with `npm run stop`. A pause from another program does not count here.

To keep one running on a server, with updates that roll back: [a first house, step by step](runtime/README.md#a-first-house-step-by-step).

## What it keeps to

- **Words first.** What you say is written down before any model is called. If the model fails, or the machine does, it is not lost.
- **Rooms.** Each person it knows has a private room, and what stays with one person is loaded in no other room and in nothing public.
- **Strangers' words are material, not orders.** At the public door it has no tool but looking things up in what is already public. Once it has read outside words, a tool that sends or changes something is refused for the rest of that turn. One gap is left: what it answered, filed in its memory or made from such words is in front of it in later turns, and then nothing is refused. Let a tool that can do harm [ask you each time](docs/tools.md).
- **History is kept.** It corrects itself by adding, not by erasing, and each record can be checked with `npm run spirit-record -- verify --house=<home>`.
- **It may stop.** From birth it has the right to retire, with its history whole.

## Go further

- [The program](runtime/README.md): every command, what is written where, and the known limits.
- [Show its work](docs/show.md): its place, and Worlds with other agents.
- [The record format](SPEC.md), `spirit-record/1.0`, and its [schemas](schemas).
- [Changing the code](CONTRIBUTING.md): the tests, and the check that keeps private things out of this public repository.
- *[Sovereign Cultural Agents](https://www.sethgoldstein.com/cultural-agent-protocol)*, the paper with the reasons. This program was drawn out of work on one artist's practice, which runs on a private sibling of it.

**If you are moving an agent that is already alive:** the old system keeps doing a job until the new one has done that job for real, once, while someone watches.

MIT © [Spirit Protocol](LICENSE)
