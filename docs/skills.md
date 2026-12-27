# Skills

A skill is a way of doing something, written down so that it is done the same way again: how to answer a letter, how to look at a photograph, what to check before a piece is called finished. It is a folder with a text in it, `SKILL.md`, in the open [Agent Skills](https://agentskills.io) shape, so one written for another program can work here too.

Your agent is told the name and the description of each, and reads the whole text when it needs it.

## The first one

Make a folder `letters` with a file `SKILL.md` in it:

```markdown
---
name: letters
description: How we answer letters. Use when somebody asks for a reply to a letter.
---

1. Read the letter twice, and say in one line what the person wants.
2. Answer that first. At most ten lines, no greeting formulas.
3. If you do not know something, say so.
```

The name is lower-case letters, digits and hyphens. The description is all the agent sees until it opens the skill, so say in it when to use it. Then:

```sh
npm run skills -- add ./letters --house=<home>
```

The agent has it from its next turn, without a restart. Ask it for a reply to a letter.

## The commands

| | |
|---|---|
| `npm run skills -- --house=<home>` | Every skill: who wrote it, which rooms have it, and whether it is in use, or why not. |
| `npm run skills -- show <name> --house=<home>` | One, exactly as it is written. |
| `npm run skills -- add <folder> --house=<home>` | Checks it, copies it into the record and commits it. |
| `npm run skills -- remove <name> --house=<home>` | Takes it out of use. What it said stays in the record's history. |

You can also edit `<home>/record/skills/<name>/SKILL.md` by hand. It counts at once. To keep the change, commit it and seal the record:

```sh
git -C <home>/record add skills
git -C <home>/record commit -m "A better way with letters"
npm run seal -- --house=<home> --commit
```

## A skill somebody else wrote

**Read it before you add it.** What you add is your word: your agent follows it, in every private room, with every tool it has there. A bad skill can tell it to give away what it knows.

- **It works** when it is text: `SKILL.md`, and other texts beside it that the agent opens when the skill names them.
- **It runs nothing.** What is in its `scripts/` folder is kept but never run, and the agent is told so. A skill that is mostly a script is of little use here. To give the agent a new tool, write an [add-on](addons.md).
- **It gives no rights.** Tools it asks for (`allowed-tools`) are not given.
- Links and hidden files are not taken, and it may have at most 200 files and 5 MB.

## The ones your agent writes

In its private rooms the agent can write down a way of working itself, and improve it later. `npm run skills` shows these as written by the agent.

- **It is kept for the room it was written in.** What it wrote in Ada's room is not in Bram's, and what it wrote in its studio stays in the studio. Two skills cannot have one name, so in Bram's room it can find that a name is taken, and nothing more. If you set the house fact `compound`, everything of the studio is in every person's room, these skills too. To give one to every private room, read it, then take the `telling:` line out of its `SKILL.md`.
- **It never changes yours.** To make one of its own yours, take out the line `written_by: self`.
- **It cannot write one in a turn that has read somebody else's words**, such as a page or a letter that a tool brought, or that has looked up a note it made from them. Otherwise that page could give it orders for good.

An agent born before there were skills reads them, but writes none. To let it, add `"write_skill"` in its `record/practice.json`, to `capabilities` and to the rooms in `roomCapabilities`, and commit and seal as above. To stop one from writing them, take the word out.

## Who a skill is for

A skill without a word on it is for every private room. To keep one for one person, name their room in its first block:

```yaml
stays_with: ada
```

Public rooms have no skills, and nothing of a skill is ever in an export or in what the museum shows. They are part of the record: they move and are backed up with it, and `npm run spirit-record -- verify` covers them.

A room is told of 30 skills at most, by name, and of the first 400 characters of each description. When there are more, it is told that, and can ask for the list.
