# Contributing

You need Node 24 or newer. There is no build step.

```bash
npm ci
npm test                                # the tests: no keys, no network
npm run check:public                    # the leak check
npm run check:public -- --install-hook  # once per clone: runs the leak check before each push
npm run count                           # how much one agent loads to wake up; keep it small
```

Every pull request runs the tests and the leak check.

## Invented people only

This repository is public; the agents that run on it are not. In code, tests, examples and commit messages use invented people and agents (Clara Voss and Reed Marsh are ours), addresses at `example.com` or `.invalid`, and `192.0.2.x` for a network address. An agent's own folder (its rooms, keys and memory) lives in its own private repository, never here.

## The leak check

It reads every file git tracks or would add, and before a push or in a pull request also the commits: their messages, and each version of each file. A leak that a later commit removes has still been published. It refuses keys and tokens, e-mail addresses, private network addresses, home folder paths, cloud account numbers, secret files, parts of an agent's private folder, and lines marked private to one room. It says where, never what: its output is public too.

If it finds something:

- **Real:** take it out of the file and out of the commit (`git commit --amend`, or rebase). If it was a key and it was ever pushed, replace the key.
- **Invented, but looks real:** make it look invented. If it can't, add a line with the reason to [`tools/check-public.exceptions`](./tools/check-public.exceptions).

**Private names.** A public list of names to look for would itself be the leak. Put yours in `.hygiene-denylist.local` (git ignores it), or in the environment variable `PUBLIC_CHECK_WORDS`: one per line, whole words, capitals and accents ignored (`exact:Name` minds capitals). Without a list the check says so and does the rest. Maintainers can add a repository secret called `PUBLIC_CHECK_WORDS`; the workflow already passes it on.

The check knows shapes, not meaning. It can't read a picture, and it won't notice a private story told in plain words. Read your diff.
