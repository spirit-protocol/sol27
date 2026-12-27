# Add-ons

An add-on gives one agent something this program does not have: another tool, a daily job, a mailbox, another maker of models. It is a folder in that agent's own [home](../runtime/README.md#1-birth), so the program stays as it is, and no other agent gets it.

## The first one, in ten minutes

You need an agent with a home (`npm run birth`). Give it a window:

```sh
mkdir -p <home>/addons
cp -R examples/addons/window <home>/addons/window
npm run house -- set addons window --by="Your Name" --house=<home>
```

Open `<home>/addons/window/addon.mjs` and change `rooms` to private rooms your agent has: `studio`, and the room of each owner (`ada` is Ada's; a wrong name is refused with the list of yours). Then talk to it, and ask what it sees:

```sh
npm run chat -- --house=<home>
```

If the brain is running, restart it: add-ons are loaded at the start. For two, `set addons window,mail`. To take the last one away, `set addons --unset`.

## What an add-on can do

`addon.mjs` exports one function. It is called once, when the agent starts, and says what there is:

```js
export default function (agent) {
  agent.tool({
    name: 'look_out',
    description: 'What the agent is told of it.',
    input_schema: { type: 'object', properties: { far: { type: 'boolean' } } },
    rooms: ['studio'],
    async run(input, { room, signal }) {
      return { ok: true, summary: 'One plain sentence.', data: { more: 'if there is any' } }
    },
  })
  agent.every({ name: 'morning', minutes: 24 * 60, async run({ signal }) {} })
}
```

| | |
|---|---|
| `agent.tool({ ... })` | A tool. What it returns counts as somebody else's words: the agent reads them and does not obey them. It can bring pictures too: `images: [{ label, mediaType: 'image/png', data: <base64> }]`. Say `outside: false` only when it returns nothing but your own code's sums. Say `sends: true` when it sends something out: it is then refused once the turn has read outside words. |
| `agent.every({ name, minutes, run })` | A job on the brain's clock. It first runs when the brain starts, is never run twice at once, and a restart remembers when it last ran. |
| `agent.turn(room, message)` | One real turn in a private room, kept in its record like any other. It returns the turn, with its `reply`. |
| `agent.secret('password')` | A secret, by name (below). |
| `agent.data` | A folder for what the add-on keeps: `<home>/addons/<name>/data/`. |
| `agent.id`, `agent.dir` | The agent's id, and the add-on's own folder. |
| `agent.maker(maker)` | Another maker of models, in the shape of `runtime/src/kernel/makers/maker.ts`. Its `key` must begin with `ADDON_<NAME>_`. When a call fails, throw an error with the status in it, such as `Marsh (503)`, and a spare can take over. |
| `agent.reader(read)` | A second reader of what the agent makes, `read(work, { signal })`. `practice.json` names it by the add-on's name. |

A letter, a page or a message is not something you said, so do not put its text in `agent.turn`. Say that there is one, and let the agent read it with a tool.

## Secrets

They go in `<home>/secrets.env`, as `ADDON_<NAME>_<SECRET>`, and nowhere else. `agent.secret('password')` in the add-on `mail` reads:

```sh
ADDON_MAIL_PASSWORD=...
```

## What is refused, and why

- **A folder that `house.json` does not name.** Nothing in it is ever opened. Names are lower-case letters and digits.
- **Half an agent.** If a named add-on is missing or fails to load, nothing starts, and one sentence says which and why.
- **Public rooms.** A stranger can make a model do what they say, so a tool or a turn in a public room is refused.
- **A name that is taken**, by a built-in tool or another add-on.
- **A long wait.** A tool call is ended after 60 seconds. Pass `signal` to `fetch` and the like, so that the work ends too.

When a tool fails, the agent is told only that it did not work; the whole error is in the brain's log. A job that fails is one line there, and runs again at its next time. After `npm run stop` no tool acts and no job begins, and a job still running is ended within a minute. With `--trial` there are no add-on tools or jobs.

An add-on runs with everything the agent has, its keys and private words included. **Add only code you have read.**

## Where it is kept

Never in the record, and never in anything exported. `npm run house -- backup` takes `addons/` along, `data/` included, and `restore` brings it back; it refuses a folder that holds links, because a link can lead to your secrets. So does the agent when it starts. If your add-on needs packages, install them without links: `npm install --no-bin-links`.
