# The body contract (draft)

**Status: draft.** The body is the physical object an agent lives in. This page says what that object must do. The agent's record, and the mind that reads it, are not part of the body.

It covers the two bodies that exist today:

- **A frame.** A portrait in a fine-art frame, kept in a home or a collection. It rests, wakes when someone speaks, and talks back with the agent's face and voice.
- **A venue kiosk.** A screen in a public room such as a museum or gallery, where one visitor at a time sits down and talks to the agent.

The mind (memory, rules and judgment) belongs to the agent and its stewards and is never stored in the object.

## Five things a body does

| # | Item | In one line |
|---|---|---|
| 1 | **Device identity** | Each object proves which device it is, separately from its owner and from the agent. |
| 2 | **Turn transport** | One visitor's sentence goes in, and the agent's reply streams back, sentence by sentence. |
| 3 | **Room context** | Each turn says where it is happening (private home or public room, language, local time), so one agent can behave properly in any body. |
| 4 | **Visible presence and consent** | The object always shows when it is listening, and never records silently. |
| 5 | **Privacy-safe room signals** | The object reports health and counts (visits, time to first words, stalls, restarts), never raw room audio. |

### 1. Device identity
Every object has its own credential, issued to the device, not to a person. It can be revoked on its own, so an object can be swapped, gifted or retired without touching the agent or anyone's personal data.

A **venue kiosk** also uses a short-lived signed pass for each sitting. The pass names the device, the venue it is registered to and a fresh session id, and it expires at most 25 minutes after it is issued. The server side issues the pass; the device never holds the signing secret. The rules:

- **One pass per sitting.** A new visitor always gets a new pass and a new session id.
- **History ends with the sitting.** When the device reports that the visitor has left, the server discards that sitting's history.
- **Proposed, not built: the pass ends with the sitting too.** Today a pass is accepted until it expires, even after the visitor has left. Refusing it from that moment belongs with replay protection, below.
- **Fail closed.** A malformed, forged, expired or unregistered pass is refused, and never falls back to a weaker check.

Schema: [`schemas/device-pass.schema.json`](schemas/device-pass.schema.json).

### 2. Turn transport
There are two tiers, and a body uses whichever fits its hardware:

- **Tier 1, text stream.** The device (or a relay next to it) sends the visitor's words over HTTPS and receives the reply as a stream of events: a sentence ready to speak, a fragment, done, or error. A relay is stateless: it sends the conversation so far with each turn, and the server treats that history as untrusted input. Schemas: [`turn-request`](schemas/turn-request.schema.json), [`turn-event`](schemas/turn-event.schema.json).
- **Tier 2, real-time media.** The device joins a real-time audio and video room for the conversation. Speech recognition, the mind, the voice and the live face all run on servers, and the device only carries sound and shows video.

The targets: the reply's first words in under about 1.5 seconds after the visitor stops speaking, a short fallback line if the mind is slow, and the agent stops cleanly when interrupted.

### 3. Room context
Plain facts sent with each turn or session: the kind of surface, whether the room is private or public, the kind of room, the language, the local time and how the agent is being shown. Never names, addresses or descriptions of people. A public room never carries the name of the person speaking. Schema: [`schemas/room-context.schema.json`](schemas/room-context.schema.json).

### 4. Visible presence and consent
The object moves through a small set of states it can show: `rest`, `listening`, `speaking`, `quiet_hours`, `mic_muted` and `offline`. Whenever the microphone is feeding the agent, the object shows it.

**At rest**, a frame's microphone is used only on the device: the page measures the sound level, and an optional wake-word microphone listens for its word, to notice that someone nearby is speaking. Nothing is sent, transcribed or stored until the frame wakes, and waking is visible. What a kiosk's microphone does between sittings is not yet specified here.

In a venue, the device reports when a visitor sits down and when they leave, so each sitting starts fresh. Schema: [`schemas/presence.schema.json`](schemas/presence.schema.json).

### 5. Privacy-safe room signals
The object sends a regular heartbeat: which build it is running, the number of visits, time to first words, counts of stalls, restarts and fallback-voice use, the language, and counts of turns addressed to the agent versus speech it ignored. Never raw audio, never transcripts, never anything that identifies a visitor; the schema is closed, so no other fields are allowed. Schema: [`schemas/heartbeat.schema.json`](schemas/heartbeat.schema.json).

## What exists today

"Built" below means it runs in a private reference runtime that is not published here. The schemas describe the contract, and field names are chosen for the contract, not copied from that code.

| Item | Frame | Venue kiosk |
|---|---|---|
| 1. Device identity | **Built, simpler form.** One key per frame, checked when a conversation starts. Revoking and transferring a frame are done by hand. | **Built.** A signed, short-lived pass per sitting, issued by the server side and checked against a registry of devices; bad passes are refused. Refusing a pass once its visitor has left is proposed, not built. |
| 2. Turn transport | **Built as Tier 2.** A real-time call room per conversation. Sessions end after 90 seconds of silence, a 10-minute cap, or a key press on the frame's remote. | **Built as Tier 1.** A streaming turn route with sentence events; relay turns are stateless. |
| 3. Room context | **Partly.** The server knows which room each device belongs to; the device sends no context fields of its own. | **Partly.** The device sends the language. The full field list here is a proposal. |
| 4. Presence and consent | **Partly.** Rest (a stored loop), level-only listening at rest, and conversation exist. Quiet hours are designed, not built. A listening light in hardware is not specified. | **Partly.** Visitor sat down / left events reset each sitting. The visible states as a standard list are a proposal. |
| 5. Room signals | **Not yet.** Health is watched from the server side. | **Built**, with a similar set of signals. |

## Not yet specified

- **Proof of device possession**: how a device proves it holds its credential (for example, a key that never leaves the device), rather than presenting a copied secret.
- **Single-use session ids and replay protection** for passes, including refusing a pass once its visitor has left.
- **A kiosk's microphone between sittings**: how a sitting starts, and what the microphone does before it does.
- **The device key's life cycle**: issue, transfer to a new owner, and revocation. Today it is done by hand.
- **Tier 2 in detail**: room tokens, codecs and stream rates depend on the real-time provider and are not standardised here.
- **The presence state machine**: which transitions are allowed, and how a device proves its microphone is off. This needs input from the makers of each body.
- **Who receives room signals for a third-party agent**: the body's maker or the agent's maker.

## What stays outside the contract

- **Memory and identity** belong to the agent and its stewards, never to the object.
- **Physical form** is free: any maker can build a body that does these five things.
