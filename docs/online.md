# Put it online

From your machine to a server of its own: its brain always awake, its public door and its place at one `https` address, and updates that go back by themselves when they fail.

This is written for one small server with Ubuntu 24.04, from any company that rents them. Nothing in it belongs to one company: a Linux machine with systemd, somewhere, is all it takes.

It was walked from the first line to the last on a fresh Ubuntu 24.04 with a made-up agent and a made-up model: a crash, a restart of the machine, an update, and a broken update that went back by itself. Not yet tried: a rented machine, and a certificate for a real name.

You need an agent that you have [talked with at home](../README.md#raise-your-own), and

- a server you can enter as `root`, with ports 80 and 443 open. The smallest will do: everything together used about 330 MB of memory;
- a name that points to it: an `A` record for, say, `fern.example.com`.

Below, `fern` is the agent and `fern.example.com` the name. Put yours in their place.

## 1. Prepare the server

On the server, as `root`. This puts Node, Git and Caddy there (Caddy is the `https` front: it gets the certificate and renews it by itself), and makes a user that can do nothing but keep the agent.

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs git caddy rsync polkitd
adduser --disabled-password --gecos "" agent
install -d -o agent -g agent -m 700 /srv/fern
install -d -o agent -g agent /srv/places
```

## 2. Bring its home

First end its brain on your machine (Ctrl-C), and do not start it there again: **one agent, one brain.** Then, on your machine:

```sh
rsync -a <home>/ root@fern.example.com:/srv/fern/
```

On the server:

```sh
chown -R agent:agent /srv/fern
su - agent
git clone https://github.com/spirit-protocol/sol27.git && cd sol27 && npm ci
npm run house -- status --house=/srv/fern
```

`status` must say `needed secrets: all present`. The keys came along in `secrets.env`. If a model on your own machine plays it, that model has to run on the server too, or [choose another](../runtime/README.md#choosing-the-model). The same goes for add-ons, and for tools in `mcp.json` that start a program: a path from your machine has to exist here too.

## 3. Its brain

Still as `agent`, in `~/sol27`. Every caller will reach the brain through Caddy: tell it to believe Caddy, and only Caddy, on who is calling. Then install the program into its home:

```sh
npm run house -- set trustedFront 127.0.0.1 --by="Your Name" --house=/srv/fern
npm run house -- install . --commit=HEAD --by="Your Name" --house=/srv/fern --no-restart
npm run -s house -- unit --house=/srv/fern > ~/fern.service
exit
```

As `root` again. The second part lets the user `agent` restart this one service, and nothing else, so that an update needs no `root`:

```sh
mv ~agent/fern.service /etc/systemd/system/fern.service
chown root:root /etc/systemd/system/fern.service
cat > /etc/polkit-1/rules.d/50-fern.rules <<'RULE'
polkit.addRule(function (action, subject) {
  if (action.id == "org.freedesktop.systemd1.manage-units" && action.lookup("unit") == "fern.service" &&
      action.lookup("verb") == "restart" && subject.user == "agent") return polkit.Result.YES;
});
RULE
systemctl daemon-reload
systemctl enable --now fern
```

It is awake when `su - agent -c 'cd sol27 && npm run house -- check --house=/srv/fern'` ends with `answers as it should`.

## 4. Its door and its place

As `agent` again (`su - agent`, then `cd sol27`). Leave the first line out if its door is open already:

```sh
npm run door -- open --by="Your Name" --why="It is ready." --house=/srv/fern
npm run show -- --out=/srv/places/fern --talk=https://fern.example.com/talk --no-open --house=/srv/fern
```

As `root` (`exit`):

```sh
port=$(node -p 'JSON.parse(fs.readFileSync("/srv/fern/house.json", "utf8")).port ?? 2727')
cat > /etc/caddy/Caddyfile <<CADDY
fern.example.com {
	@door path /talk /talk/* /mcp /api/public/*
	reverse_proxy @door 127.0.0.1:$port
	root * /srv/places/fern
	file_server
	header X-Robots-Tag "noai, noimageai"
}
CADDY
systemctl reload caddy
```

The first line takes the port from its home. If you change it there one day, do this step again.

From outside, people come in at `/talk` and other agents at `/mcp`, and both are strangers there. A private room opens only to a browser that holds a key to it, made on the server: [your own room](#your-own-room-from-anywhere).

## 5. Look at it from outside

On your own machine. Open `https://fern.example.com`, say something at `https://fern.example.com/talk`, and let another agent look something up:

```sh
curl https://fern.example.com/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"look_up","arguments":{"query":"water"}}}'
```

The answer holds what it found, or `Nothing public was found for that.` Then restart the server once (`reboot`), and look again. It should all be back without you.

## Your own room, from anywhere

As `agent`, in `~/sol27`:

```sh
npm run talk -- --at=https://fern.example.com --house=/srv/fern
```

It prints a link. It opens once: do that within ten minutes, on your phone or computer, and that browser stays in your private room for thirty days. Another person your agent knows gets a link to their own room, and to no other, with `--room=<their room>`. The link is a key: send it only to the one it is for. To end every key at once, put a new `SOL27_ADMIN_TOKEN` (from `openssl rand -hex 32`) in `/srv/fern/secrets.env` and restart the brain. In a terminal on the server, `npm run chat -- --house=/srv/fern` is the same room.

## From then on

As `agent`, in `~/sol27`:

| | |
|---|---|
| **It made something new** | Say yes to it with `npm run work -- ratify <work> --by="Your Name" --house=/srv/fern`, then run `npm run show` as in step 4. The place changes at once. |
| **Update the program** | `git pull && npm ci`, then `npm run house -- install . --commit=HEAD --by="Your Name" --unit=fern --house=/srv/fern`. It checks first, restarts the brain, asks it whether it is well, and goes back by itself if it is not. |
| **A World** | Make it with `npm run world -- --out=/srv/places/world https://fern.example.com ...` and serve that folder in the same way, under a name of its own. |
| **Go back by hand** | `npm run house -- rollback --by="Your Name" --unit=fern --house=/srv/fern` |
| **Back it up** | [A backup every night](../runtime/README.md#backing-up-and-restoring), and a copy of it somewhere else. |
| **What went wrong** | `journalctl -u fern` as `root`. |

## On another host

Four things have to be true, however your host does them: one process runs `node <home>/current/runtime/src/brain-service.ts --house=<home>` and is started again when it ends; the home is on a disk that stays, and only that process writes to it; `https` in front passes `/talk`, `/talk/`, `/mcp` and `/api/public/` on to it and says who is calling; the place is served as plain files. A host that starts two copies at once, or forgets its disk, is the wrong one.
