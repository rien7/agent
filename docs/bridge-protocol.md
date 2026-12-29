# The bridge protocol

`@rien7/agent/bridges/protocol`: the bridge contract (`@rien7/agent/inbox/bridges`) on the wire, over HTTP and server-sent events. The design is in `bridges.md`; this is what was built. The types of everything on the wire, with what each field means, are in `wire.ts`.

- `protocolBridge({ id, url, token, … })` is a bridge that speaks it: the client.
- `serveBridge({ inbox, self, peer, … })` is a request handler that serves it over an inbox. It starts no server: `fetch(request)` answers a `Request`.

Two agents talk with one of each: A has a client to B, B serves A. Each keeps its own record. When neither can be reached, both are clients of a relay (`examples/bridge-relay`).

```ts
// B serves A over B's inbox.
const A = { id: "a", kind: "agent" }
const served = serveBridge({
  inbox,
  self: { id: "b", kind: "agent" },
  peer: (token) => (known(token) ? A : null),
  open: (from, to, { chat, title }) =>          // absent: peers start no conversations
    ({ id: `with-a-${chat}`, kind: "contact", members: [B, from], bindings: [] }),
})
createAgent({
  bridges: [served.bridge(A)],
  plugins: [contacts({ contacts: [{ name: "a", identities: [{ bridge: "a", id: "a" }], reach: { bridge: "a", peer: "a" }, … }] })],
})

// A reaches B.
const bridge = await protocolBridge({ id: "b", url, token })
createAgent({
  bridges: [bridge],
  plugins: [contacts({ contacts: [{ name: "b", identities: [{ bridge: "b", id: "b" }], reach: { bridge: "b", peer: "b" }, … }] })],
})
```

## On the wire

Every request has `Authorization: Bearer <token>`. Paths are under a base URL (`base` in the handler).

| Request | Answer |
| --- | --- |
| `GET /bridge` | who this is, `limits`, and what it can do (`can`: `edit`, `retract`, `read`, `open`, `events`; and `activity`, `asks` where it does) |
| `POST /messages` `{ chat, thread?, key, text, attachments?, actions?, replyTo? }` | `{ externalId }` |
| `PATCH /messages/<id>` `{ chat, thread?, text, attachments?, actions? }` | 204 |
| `DELETE /messages/<id>?chat=&thread=` | 204 |
| `POST /messages/<id>/read` `{ chat, thread? }` | 204: the peer read up to this message |
| `POST /messages/<id>/answer` `{ chat, thread?, key, option }` | `{ externalId }`: the peer chose an option of the ask that message is |
| `POST /chats` `{ peer, title? }` | `{ chat }` |
| `GET /events?after=<cursor>` | server-sent events: `message`, `edit`, `retract`, `read`, `status`, `activity` |

- **A message's id is the key its sender gave it.** A send that is repeated is the same message; the same key with another text is refused (409).
- **An edit says what the message says now**, so repeating one changes nothing. Taking back a message twice is once.
- **The cursor** is in each `message`, `edit` and `retract` (the event's `id:`, so a browser's `Last-Event-ID` works too). An `id:` alone moves it past what was not for this peer, or was wiped from the record (`docs/inbox.md`, decision 13). `read`, `status` and `activity` have none: how far everyone has read and what is going on are said again at each connection, and status is live.
- **Failures** are `{ error, message }`. 408, 425, 429 and 5xx may succeed later (`Retry-After` in seconds); others will not.

## The handler

- **A bearer is a member.** `peer(token)` says which. What a peer writes is written as that member, whatever it says of itself, and the inbox's `identify` is not asked: that hook is for identities a platform reports, and here the token has settled who it is already. For a kit agent, that member's id is the contact's name. The token is asked about again while an event stream is open, so one taken back ends it.
- **Membership is permission.** A peer reads and writes only streams it is a member of, through its own bindings (`Binding.bridge` is the peer's `bridge`, by default its member id). It changes only its own messages. A chat not bound goes to the inbox's `route`; without a stream for it, 404.
- **The record is the only state.** Events are read from the record in its order, after the cursor. What goes to a peer gets its id there through `inbox.sync`, over a bridge that only says yes. So nothing is kept per connection, and several connections of one peer each get everything.
- A peer gets what the inbox sends to its chat (`createInbox({ deliver })`). By default that leaves out events of the record; one that is sent arrives as a message. Entries from before the peer's chat was bound are not sent.
- Quick replies come in as `data.actions` of the entry, and go out from there unless `actions` says otherwise. An ask crosses too, where the host says so (below). No other data does.
- **What a peer says it read moves its `seen`,** forward only, in a chat it is a member of. The members of the stream hear of it as of any reader's.
- `status(stream, state)` tells the peers connected now. `bridge(peer)` is the peer as a bridge of this inbox, for an agent's `bridges` and for a host that syncs all its bridges alike.
- A host whose server ends quiet connections lets these be quiet longer than `heartbeatMs`.

## The client

- Capabilities follow `GET /bridge`: a side that cannot edit gives a bridge without `edit`. `about` skips the request.
- **What the other side says does not reach past the conversation.** The one it names as itself is `member` here (by default the bridge's id); anyone else is `<member>/<their id>`, so nobody there writes as someone here. Its messages that carry one of our ids, and its changes to our messages, are passed over. Whoever is not a person is an agent. A time later than now is now.
- **`read` tells the other side what was read here.** The host names whose reading that is: `inbox.sync(bridges, { reader })`. The other way, how far everyone there has read comes with the events.
- `connect` keeps its cursor in `port.kv`, and rejects when the stream ends or is silent for `silenceMs`; `runBridges` connects it again. A conversation the other side starts needs a stream: the kit's `contacts` makes one for a contact, otherwise the inbox's `route` does. Without one, its messages are passed over for good.

## What is going on

A peer can be told what an agent on the serving side is doing in its chats, and what became of the messages it sent there. These are the facts of `agent.activity()` (`kit.md`, "Activity") and of the reader's cursor (`inbox.md`, decision 3), nothing else.

```ts
const served = serveBridge({
  …,
  activity: (peer) => (peer.kind === "person" ? true : ["turn", "messages"]),   // default: nothing
})
const unfollow = served.follow(agent)     // the kit's Agent as it is, once there is one; served.close() unfollows too
```

```
data: {"type":"activity","chat":"c1","by":{"id":"b","kind":"agent"},
       "turn":{"state":"active","since":"2026-01-02T03:04:05.000Z"},
       "calls":[{"tool":"fetch","title":"Fetch a page","since":"2026-01-02T03:04:06.000Z"}],
       "messages":[{"id":"m1","state":"shown"},{"id":"m2","state":"steered"}]}
```

(One line on the wire.) Each event is all that `by` is doing about that chat, and takes the place of the one before. A field is there only while it is so; an event with none says that nothing is going on.

| Field | What | Part |
| --- | --- | --- |
| `turn` | `state` (`starting`, `active`, `stopping`, `ending`), `since`, and `stalled { quietMs }` once the watchdog stops it. Only a turn whose focus has this chat | `turn` |
| `calls` | that turn's tool calls in flight: `tool`, the tool's own `title`, `since`, and `asked` while a person is asked about one. Less those made in another chat's scope (below) | `calls` |
| `approvals` | what the runtime waits for a person to answer in that turn: `id`, `kind`, `since` | `approvals` |
| `held` | what is unread here starts no turn now: the rule (`by`), and `until` when time alone ends it | `held` |
| `work` | what goes on beside turns, when its result comes to this chat or it was started from it: an async tool's job, a crew's task, with `status`, `agent`, and `cancellable` or `stopping` | `work` |
| `messages` | the peer's own messages under way, by their ids: `unread`, `told`, `shown`, `steered` | `messages` |

- **An event of its own, beside `status`.** `status` is one word a host says for itself, and stays. Being whole each time, an activity needs no cursor and no order: it is said for each chat when a peer connects, also when it is nothing, and again when it changed.
- **What became of a message.** `unread`: the agent was not given it (with a `turn`, it is behind that; with `held`, that rule holds it). `told`: it was told in its turn that there is more. `shown`: the turn there is was begun with it. `steered`: it was put into the turn while it ran. After the turn, `read` says all that is left to say. Of what is unread and of what the turn was given, the newest `messages` entries (50) are looked through.
- **Steering is not in the record.** `seen` is: the agent was given it. Which way it got into a turn matters while that turn runs, and there it is told, to whoever connects meanwhile too. Kept, it would be one more position beside `seen` that nothing decides by. The run says it in its `notice` event (`read`), and the handler keeps it until the turn ends.
- **Never on the wire:** what a call was given or gave, a turn's text, what a memory holds. A tool's name and title are the `calls` part, also for the job a tool began: without that part its job has neither.
- **The calls of a turn about several chats.** A call on the kit's path has a scope, and the scope's stream is the turn's own: its chat, else the first it is about. The call is told in that chat only. It is not what the call's input names: a call that acts on another chat still shows where its turn belongs. A call the runtime reports itself names no stream, so it is told in every chat the turn is about, and so is the runtime's own record of a kit call until the kit has it. The same goes for `approvals`. A host that may not show one peer what is done for another leaves `calls` and `approvals` out for it.
- **What a peer may see is the host's.** `activity` is `true`, `false` or the parts, for all or by peer; it is asked again while a stream is open, and what is taken back is said to be over. `can.activity` is there for a peer that may see something, and where the host could not say: a client asks for it once, when it is made. One that may see nothing then and something later is told, but its client takes no activity until it is made again. Nothing is said of agents that are not followed, nor of one in a stream it is not a member of. A followed agent's workers speak for themselves, in streams they and the peer are both in.
- **Do not add a peer to a crew's task stream to show it the task.** With a third member the lead's messages there wait on nobody (`awaits`), and the worker is not woken. The task is told in the chat it was started from.
- A turn that is about no stream (the runtime's own) is told to nobody, and so is a request asked between turns. A turn about other streams that a chat's message was steered into shows at that message only.
- **It is never why a message does not come.** Activity goes its own way beside messages. When the host's `activity` throws, `onError` hears of it once, that peer is shown nothing until it answers again, and messages and `GET /bridge` go on. The same holds when an agent's snapshot or a read of the record fails. (One that never settles still holds up `GET /bridge` for that peer: give it a time limit.)

**The client.** `protocolBridge` gives `activity()`, all of it now, and `on(listener)`, each change. `by` is who their messages name here, and the ids in `messages` are those of our record (`inbox.find`). When the connection ends, everything is said to be over. None of it reaches the inbox. A client that does not know the event passes over it.

It takes none from a side without `can.activity`, and keeps no more than `bridgesDefaults.protocolClient` says: `activityChats`, `activityAgents` in each, `activityItems` in each list (of `messages` the newest). Whether a chat is bound here is not checked: a bridge's port does not tell, and a chat may be bound only once something comes in it. A host that shows activity looks a chat up by its binding anyway.

## Asks

An ask (`kit.md`, "Approvals through the inbox") reads as text, options included. A peer can have it as data as well, to show it as a card:

```ts
serveBridge({ …, asks: servedAsks(inbox) })     // servedAsks: @rien7/agent/kit
```

```json
{ "type": "message", "chat": "c1", "id": "m7", "text": "Which?\n[1] Red  [2] Blue", …,
  "ask": { "kind": "agent", "title": "Which?", "options": [{ "id": "1", "label": "Red" }, { "id": "2", "label": "Blue" }],
           "recommended": "2", "mayAnswer": true } }
```

- `ask` has `kind`, `title`, `task?` (`{ ref, title }`: the task whose worker asks, for `kind: "worker"`; the `id` of its `work` item is the end of `ref`), `options` (`lasting` on one that grants for good), `recommended?`, `text?` (free text answers it), `who?`, `mayAnswer` (whether the peer that gets it may) and `done?`. When it ends, the edit of the message has it with `done`. What the kit keeps for itself in `data.ask` (the tool, where the asker waits) stays there.
- **An ask that cannot be read costs no message.** The client takes the message without it (its text says the same) and tells `onError`. When an edit has one, the ask it had is dropped too: a card that may be over is not left open.
- `POST /messages/<id>/answer` chooses an option by its id. It becomes the peer's message in reply to the ask, with the option's label as text, as `answerAsk` writes it, so the record decides as ever. Refused: 403 when the peer may not answer (`mayAnswer`), 409 `over` when it was answered or closed, 400 for no such option. The same `key` again is the same answer.
- A plain message in reply to the ask, with the option's label, is the same answer; free text is only that.
- An option that grants for good does so when a person chooses it. From an agent the host lets answer it allows once (`kit.md`), by either way of answering.
- **An ask has to be sent at all.** An agent's own and a worker's question are messages, and are. Those of approvals are events, which by default go nowhere outside: `createInbox({ deliver })` says that they do.

  ```ts
  deliver: (d) => (d.entry.kind === "event" && askOf(d.entry.body) ? d.stream.bindings : defaultDeliver(d))
  ```
- **The title is what the person has to judge,** and for a held call the default text has its masked input. That was so in the text already; `inboxApprove({ text })` words it.
- **The client** keeps it with the entry as `data.peerAsk` (`peerAskOf`), not as `data.ask`: it is no ask of this record, and nothing here takes it for one. `bridge.answer(target, id, option, { key })` answers for a host that keeps no record. One that does replies to the entry with the option's label.

## Not in it

- What a client's own agent is doing: only the serving side tells. So a relay, whose agents are all clients, has nothing to pass on.
- A turn due by itself (`next` in the snapshot: a resend, say); a message behind it is `unread`. The runtime's background tasks and idle work, which belong to no stream.
- Cancelling: `cancellable` says that the host there can.
- Mentions: ids are each side's own.
- The bytes of attachments: an attachment is its `uri`, which the other side must be able to open.
