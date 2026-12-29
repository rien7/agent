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
| `GET /bridge` | who this is, `limits`, and what it can do (`can`: `edit`, `retract`, `read`, `open`, `events`) |
| `POST /messages` `{ chat, thread?, key, text, attachments?, actions?, replyTo? }` | `{ externalId }` |
| `PATCH /messages/<id>` `{ chat, thread?, text, attachments?, actions? }` | 204 |
| `DELETE /messages/<id>?chat=&thread=` | 204 |
| `POST /messages/<id>/read` `{ chat, thread? }` | 204: the peer read up to this message |
| `POST /chats` `{ peer, title? }` | `{ chat }` |
| `GET /events?after=<cursor>` | server-sent events: `message`, `edit`, `retract`, `read`, `status` |

- **A message's id is the key its sender gave it.** A send that is repeated is the same message; the same key with another text is refused (409).
- **An edit says what the message says now**, so repeating one changes nothing. Taking back a message twice is once.
- **The cursor** is in each `message`, `edit` and `retract` (the event's `id:`, so a browser's `Last-Event-ID` works too). An `id:` alone moves it past what was not for this peer, or was wiped from the record (`docs/inbox.md`, decision 13). `read` and `status` have none: how far everyone has read is said again at each connection, and status is live.
- **Failures** are `{ error, message }`. 408, 425, 429 and 5xx may succeed later (`Retry-After` in seconds); others will not.

## The handler

- **A bearer is a member.** `peer(token)` says which. What a peer writes is written as that member, whatever it says of itself, and the inbox's `identify` is not asked: that hook is for identities a platform reports, and here the token has settled who it is already. For a kit agent, that member's id is the contact's name. The token is asked about again while an event stream is open, so one taken back ends it.
- **Membership is permission.** A peer reads and writes only streams it is a member of, through its own bindings (`Binding.bridge` is the peer's `bridge`, by default its member id). It changes only its own messages. A chat not bound goes to the inbox's `route`; without a stream for it, 404.
- **The record is the only state.** Events are read from the record in its order, after the cursor. What goes to a peer gets its id there through `inbox.sync`, over a bridge that only says yes. So nothing is kept per connection, and several connections of one peer each get everything.
- A peer gets what the inbox sends to its chat (`createInbox({ deliver })`). By default that leaves out events of the record; one that is sent arrives as a message. Entries from before the peer's chat was bound are not sent.
- Quick replies come in as `data.actions` of the entry, and go out from there unless `actions` says otherwise. No other data crosses.
- **What a peer says it read moves its `seen`,** forward only, in a chat it is a member of. The members of the stream hear of it as of any reader's.
- `status(stream, state)` tells the peers connected now. `bridge(peer)` is the peer as a bridge of this inbox, for an agent's `bridges` and for a host that syncs all its bridges alike.
- A host whose server ends quiet connections lets these be quiet longer than `heartbeatMs`.

## The client

- Capabilities follow `GET /bridge`: a side that cannot edit gives a bridge without `edit`. `about` skips the request.
- **What the other side says does not reach past the conversation.** The one it names as itself is `member` here (by default the bridge's id); anyone else is `<member>/<their id>`, so nobody there writes as someone here. Its messages that carry one of our ids, and its changes to our messages, are passed over. Whoever is not a person is an agent. A time later than now is now.
- **`read` tells the other side what was read here.** The host names whose reading that is: `inbox.sync(bridges, { reader })`. The other way, how far everyone there has read comes with the events.
- `connect` keeps its cursor in `port.kv`, and rejects when the stream ends or is silent for `silenceMs`; `runBridges` connects it again. A conversation the other side starts needs a stream: the kit's `contacts` makes one for a contact, otherwise the inbox's `route` does. Without one, its messages are passed over for good.

## Not in it

- Mentions: ids are each side's own.
- The bytes of attachments: an attachment is its `uri`, which the other side must be able to open.
