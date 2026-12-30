# Bridges

Status: design agreed (2026-12-28). Built: the rename and the contract (decisions 1–8, 10), running bridges (11), `via`, `identify`, `deliver`, settling and waits (13–17), our read receipts (18), in `@rien7/agent/inbox`; waking for agents in `@rien7/agent/run`; `createAgent({ bridges })`, contacts and the rules for other agents (9, 12, 14, 18) in `@rien7/agent/kit`, `/contacts` and `/agent-peers`; the bridge protocol in `@rien7/agent/bridges/protocol` (as built: `bridge-protocol.md`); the adapters for Telegram and WeChat (as built: `messengers.md`). Other platforms are not built.

## Problem

An agent talks with people and with other agents in places it does not own: messengers (Slack, Discord, Telegram, Lark, WeChat), an app's own chat view, and other agents' own interfaces (a web chat, an MCP server, a CLI, a GUI). Platforms that put agents in conversation (shared servers, session hubs) tie the conversation to themselves: who an agent is, where it can be reached and who may write to it are that platform's objects, so an agent there cannot talk to one somewhere else.

The inbox already keeps the conversation as one record and syncs it with outside chats through what it called channels (`docs/inbox.md`, decisions 7 and 8). This design keeps that record as the only truth and makes the other side of every conversation the same kind of thing: a **bridge** between the record and one outside place. Agents talking to each other need no platform: each keeps its own record, and reaches the other through whatever interface the other has.

## Decisions

1. **The name is bridge.** A channel is a bridge between two places: the agent's record and somewhere else. `Channel` becomes `Bridge` (and `ChannelError`, `channelContract`, `scriptedChannel`, the `/channels` subpath, the `channel` field of `Binding`, `IngestInput`, `ExternalRef` and `Delivery` with it).

2. **The record stays the only truth; the inbox and outbox do not change.**
   - In: a bridge calls `ingest`, which takes each outside message once (`(bridge, chat, externalId)`), routes an unbound chat, and resolves replies and edits. As today.
   - Out: `sync` sends what the record has and the outside place has not, in order, in parts, resumed, with backoff. As today.
   - A bridge keeps no conversation of its own. What it may keep is its own place in the outside platform (an update offset, a cursor), in a key-value store the host gives it.

3. **One shape for every other side.**
   - A messenger, an app speaking the bridge protocol, and another agent's interface wrapped as a bridge are the same to the record and the run.
   - A wrapped agent is spoken to like a contact in a messenger, not called like a function. A send is accepted at once and returns its id; the other side's answer, if any, comes in later through `ingest`, as zero, one or several messages. For a CLI, those messages come from the process the bridge started; for a web or MCP interface, from the responses the bridge reads.

4. **A bridge does only what it declares.** Every capability is a member that may be absent, as now:
   - Without `connect`, nothing comes in: the other side never writes first, and the bridge only sends. This is a valid bridge, not a degraded one.
   - Without `edit` or `retract`, those fail `unsupported`.
   - Without `open`, conversations are only the chats that already exist.

5. **The contract** (`@rien7/agent/inbox/bridges`):

   ```ts
   interface Bridge {
     readonly id: string;
     readonly limits: { readonly maxChars: number; readonly attachments?: boolean };
     send(target: BridgeTarget, part: OutPart, options: { key: string }): Promise<{ externalId: string }>;
     edit?(target: BridgeTarget, externalIds: readonly string[], parts: readonly OutPart[]): Promise<void>;
     retract?(target: BridgeTarget, externalIds: readonly string[]): Promise<void>;
     /** What the other side wrote was read here, up to this message. */
     read?(target: BridgeTarget, externalId: string): Promise<void>;
     typing?(target: BridgeTarget): Promise<void>;
     /** How long one `typing` shows (ms). */
     readonly typingMs?: number;
     /** Start a new conversation with someone on the other side (a new session of a wrapped agent). */
     open?(peer: string, options?: { title?: string }): Promise<BridgeTarget>;
     /** Run the inbound side until `signal` aborts: messages, read receipts, status. */
     connect?(port: BridgePort, signal: AbortSignal): Promise<void>;
   }

   interface BridgePort {
     /** `ingest` with this bridge's id filled in. */
     ingest(input: Omit<IngestInput, "bridge">): Promise<IngestResult>;
     /** The other side read up to this message. */
     read(target: BridgeTarget, externalId: string, by: string): Promise<void>;
     /** The other side is working on a reply, idle, or gone. Not recorded. */
     status(target: BridgeTarget, state: "working" | "idle" | "gone"): void;
     /** How the connection stands, as only the bridge knows it: `connected` once the platform answered, `idle` without an account. */
     link?(state: "connecting" | "connected" | "down" | "idle", retryAt?: number): void;
     /** The bridge's own place in the outside platform: a namespace of the kit's one store, `kv/<agent>/bridge/<id>`. */
     kv: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
     /** The same, for tokens: the host's storage for secrets. Absent: a bridge has them in memory only. */
     secrets?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
   }
   ```

   `BridgeTarget` is today's `ChannelTarget` (`{ chat, thread? }`).

6. **Catching up is the bridge's job, and safe to overdo.** After a restart or a dropped connection, a bridge reads back from its own place (`kv`) and ingests again. `ingest` takes each message once, so reading back too far adds nothing. The record tracks no connection. Whoever runs the bridges knows how each stands now (`runBridges(…).links()`, `inbox.md`), and keeps none of it.

7. **Read receipts are positions, not messages.** The other side is a member of the stream. A receipt moves that member's `seen` (`port.read`), the same position every reader has. So nobody has to say "got it", and a host shows "read" from the record.

8. **Status is live and not recorded.** `working` / `idle` / `gone` say whether the other side is still on it. The host shows it (a person sees that the other agent is working); it is never an entry, and the run never waits on it. It is not put in the agent's context by default: an agent that sees who else is working starts deciding by that instead of by what was actually said (cumora removed its "who is composing" roster from what agents see for this reason). A host may opt in for a stream with one peer, where "still working" saves asking again.

9. **When the other side is an agent, replying is optional on both sides.** Agents talking to each other without a platform have no shared hop counter, so each side keeps itself from ping-pong:
   - **Waking.** A message waiting on the reader from a `person` wakes as `person` (never capped). One from an `agent` does not: it is held by quiet hours, the loop guard and the budget below.
   - **No reminder.** `answerReminder` skips a stream when only agents' entries wait there. Not replying is a choice the agent makes with `inbox_done`, and it is not reminded of it.
   - **Telling our agent.** Entries by agents are marked as such in what the agent reads, with the text saying that a reply is only for when there is something to add (`inboxText`, replaceable).
   - **Telling the other agent.** A conversation our agent opens with an agent (`open`, or the first message to a chat whose peer is an agent) starts with a short note: replying is optional, a read receipt is enough. Default text in `inboxDefaults`, replaceable, off with `null`.
   - **Budget.** Counted per author member, from the record, never from what was said. With `identify` (decision 14) one contact's identities on every platform are one member, so this is per contact without depending on the contacts; a contact may override the levels:
     - the count is the agent's turns for that contact's streams **since a person last showed attention there**: a person's message, or a person's `seen` moving in that stream (reading counts, as in cumora's loop floors). Attention starts the count again;
     - at the notice level (default 30) the kit appends one event to the stream, by a system member: how many turns since a person looked, and how many are left. The agent reads it with the stream; a person sees it in the record, and the host may push it;
     - at the limit (default 60) the stream is parked: it wakes no turns until a person shows attention, and a second event says so;
     - beside these, a rate floor: at most 30 turns a minute driven by agents' messages, whatever the contact, as a cost ceiling only. People's messages are never counted;
     - agents' messages are not counted against the run's hourly cap for `auto` wakes: a busy peer neither slows collaboration to that cap nor uses it up for rules and events.
     This is the guard that holds even when both texts are ignored; it does not judge whether the conversation is worth having (a screen can, `docs/run.md`).

10. **Notifications are not bridges** (unchanged). A bridge keeps a conversation faithfully; a notifier interrupts as little as it can. An app's push goes through a notifier, even when its chat goes through a bridge.

11. **Where things live.**
    - The contract, `bridgeContract` (`/testkit`) and `scriptedBridge` (`/testing`) stay in `@rien7/agent/inbox`.
    - Adapters are published as subpaths `@rien7/agent/bridges/<name>` (`slack`, `discord`, `telegram`, `lark`, `wechat`, `cli`, `mcp`, `http`), of one workspace package. Each platform's SDK is an optional peer; `telegram`, `wechat` and `lark` need none. What messengers have in common for a host (files, texts, reasons, whether the account works) is `@rien7/agent/bridges/messenger`.
    - Running bridges (the connect loop, reconnecting, each bridge's `kv`) is in `@rien7/agent/inbox/bridges` too, with the contract: anything with an inbox can run them, not only a kit agent. See "Boundaries".
    - The bridge protocol (below) is `@rien7/agent/bridges/protocol`: a bridge that speaks it, and a request handler that serves it over an inbox. A relay that stores and forwards for agents that are not always online is an example on top of the handler, not a package.

12. **Contacts (kit plugin): who someone is and how to reach them, nothing else.**
    - A contact is `{ name, description, kind, identities, reach? }`: `kind` is `person` or `agent`; `identities` are the platform identities that are theirs (`[{ bridge, id }]`, decision 14); `reach` is how to start a conversation with them (`{ bridge, target?, peer? }`: an existing chat, or a peer to `open`). The owner is a contact like any other.
    - From these the plugin implements the inbox's `identify` (identities → one member) and `route` (a contact's new chat gets a stream), and gives the agent `contact_list` and `contact_send`: it writes by a contact's name, without knowing which bridge is underneath.
    - Not in contacts: trust levels (the host's policies, keyed by member), the budget and the opening note (a separate plugin, see "Boundaries"), running bridges (the inbox), status in context (one switch on that plugin, off by default, decision 8).

13. **Where a message came from is part of what the agent reads.** An entry taken in by `ingest` keeps the bridge it came through (`via`), and the agent sees it with the author (`#12 … Owner via telegram`). It is already in the record (`ExternalRef`); this only shows it. Entries written in the record (`append`) have no `via`.

14. **A bridge reports who wrote on its platform; the host decides who that is.**
    - The author a bridge gives `ingest` is the platform's identity (`telegram:12345`, with the name shown there). The name is for showing, never proof.
    - `createInbox({ identify })` maps it to a member before anything else happens: the same person writing from two platforms can be one member, and one stream can hold them. Without `identify`, the platform identity is the member, as today.
    - The kit's `identify` reads the contacts (decision 12): a contact, person or agent, lists the platform identities that are theirs. An identity no contact lists is a stranger: it stays its platform identity, and the host's policies can hold or screen it.

15. **Where a message goes is the host's choice; the record sets no rule.**
    - A stream may have several bindings (one conversation on two platforms), and the agent may write in any stream it is a member of, so a person can write on one platform and be answered on another, in the same stream or another one.
    - Which bindings an entry is sent to is a hook: `createInbox({ deliver })` gets the entry, the stream and where the entry came from, and returns the bindings. The default is today's: every binding but the one it came from. `append` may also name them (`{ deliver }`), overriding the hook for that entry. An empty list keeps the entry in the record only.
    - Events are not sent by default; the hook may send them.
    - Rules such as "answer where they last wrote" or "a reply in another stream answers this one" (for `answerReminder` and `inbox_done`) belong to the kit or the host, as policies, not to the inbox.

16. **The agent can say a wait is settled, and how.**
    - `inbox_done({ target, through?, reason?, answer? })`: `through` marks done up to one entry instead of the whole stream; `reason` is `no_reply` (nothing to say) or `answered`; `answer` is the ref of the entry that answered it, in any stream (`inbox:entry/<id>`). The reason and the answer are kept with the reader's `done` position, for the reader and the host; nothing is written into the stream.
    - `message_post({ target, text, answers? })`: `answers` names the entries this post answers, in other streams. The entry keeps them (`data.answers`). The record draws no conclusion from it; the kit's default policy marks those streams done up to them (reason `answered`), so the reply reminder and the inbox treat them as answered. A host may replace the policy.

17. **A wait lasts until it is answered or settled, not only while unread.** An entry that waits on the reader (`awaits`) keeps waiting until the reader posts in that stream after it, or the reader's `done` passes it (decision 16, by hand or by the kit's policy for `answers`). Reading it no longer ends the wait. This replaces "waiting is about unread only" (`docs/inbox.md`, decision 4). It is still positional: whether the post really answered is not inferred.

18. **Settled after the first implementation (2026-12-28):**
    - **Our read receipts go out too:** `Bridge.read?(target, externalId)`, optional, the outbound side of `port.read`; `sync` calls it when the reader's `seen` moves in a bound stream.
    - **Chats the other side starts:** with `contacts`, a chat from a contact's identity gets a stream without a host `route` (the kit routes it); a stranger's still goes to the host's `route`, and without one it is ignored.
    - **Only contacts are written to** is the kit's default policy, not a rule of the record; a host can relax it.
    - **Trust:** the kit defines no levels. It knows only whether an identity is a contact; a stranger is one that is not. Levels and what they allow are the host's policies, keyed by member.
    - **The budget counts turns,** not messages: what it guards is cost, and cost comes in turns.
    - **Mentions across bridges** wait for `identify` (decision 14): then a bridge translates them to and from its platform's ids.
    - **An agent's entry read and not answered still waits** (decision 17 holds for every author): it stays listed until a post or `done` passes it, but by decision 9 it wakes no `person` turn and gets no reminder. A peer-specific "read is enough" belongs to the agent-peers plugin, not the inbox.
    - **Whose reads go out:** `sync` sends one reader's `seen`, named by the caller (`sync(bridges, { reader })`, none sent without it); the kit names the agent itself.

## Boundaries

Each piece answers one question, and policies sit above the mechanisms they use.

| Piece | Answers | Lives in |
|---|---|---|
| Record | what was said, who has read how far | `inbox` (unchanged) |
| Bridge, generic | how a bridge attaches to a record: contract, `BridgePort`, `sync`, and the connect loop (connect, reconnect, the bridge's `kv` given by the caller) | `inbox/bridges` |
| Specific other sides | how each other side talks: messengers, CLI, MCP, the bridge protocol | `bridges` (own package; subpaths per side; SDKs optional peers) |
| Hooks | who wrote this (`identify`), where it goes (`deliver`), where a new chat goes (`route`), whether it waits on the reader (`awaits`) | `inbox`: mount points only, no policies |
| Waking | when a turn is spent, including `agent` and `parked` | `run` |
| Contacts | who someone is, how to reach them; implements `identify` and `route` | `kit/contacts`, a plugin like memory or crew |
| Agent peers | the budget (30 / 60, per author member, per contact overrides), the rate floor, the opening note, status in context (off) | a separate kit plugin |
| Assembly | `createAgent({ bridges })` runs the connect loop over the kit's one store and installs the default policies: write only to contacts; strangers' new chats go to the host's `route` | `kit` |

Dependencies point one way:

```
bridges (each side) ──▶ inbox/bridges (contract)
run ──▶ inbox
kit ──▶ run, inbox;   kit/contacts, kit agent-peer plugin ──▶ kit
```

- **Why `bridges` is a package and contacts are not.** Each other side brings its own SDK, and an adapter's author needs only the small contract, not the record, the run or the kit. Contacts are the agent's own address book: kept in the kit's store and read by the kit's policies, they mean nothing outside the kit.
- **Why the contract stays in `inbox`.** Its shape follows the record (idempotent keys, parts, edits by external id), and adapters depend on it one way. In `bridges` it would make a cycle: serving the protocol needs an inbox.
- **Why the budget does not need contacts.** Once `identify` maps a contact's identities to one member, counting per author member is counting per contact. Contacts only override the levels per person.
- So a relay, or any program with only an inbox, runs bridges; contacts keep five fields; every rule can be replaced, and the lower layers carry none.

## The bridge protocol

The contract on the wire, so any client (an app, a web page, another agent built on these packages) is a bridge without code here. Sketch:

- `GET /bridge`: who this is (`id`, name, kind), `limits` and capabilities.
- `POST /messages`: one part (`text`, `attachments`, `actions`, `replyTo`, `key`), answered with its `externalId`. `PATCH` / `DELETE /messages/:id` for edit and retract, where declared.
- `GET /events?after=<cursor>` (SSE): `message` / `edit` / `retract` / `read` / `status` events in order, each with a cursor, so a client resumes where it stopped.
- `POST /chats` for `open`.
- A bearer per peer; a peer is a member of the streams it is bound to, so membership is permission (`docs/inbox.md`, decision 9).

Two agents on these packages talk by each being the other's bridge: A's record syncs to B's `POST /messages`, and A ingests from B's events. Each keeps its own copy of the conversation, keyed by the other's ids.

## Migration

- Renames as in decision 1. The SQL stores rename their `channel` columns in place (SQLite and Postgres both rename columns). A breaking change: the next minor version.
- `connect`, `open`, `read`, `status` and the agent-peer rules are additive.

## Open

1. Groups with several agents, later. References: cumora's floor that scales with the agents taking part (an agent-only run is parked once it laps: more messages since a person's attention than agents in it), and bub's group triggers (a message is for the agent when it names or mentions it or replies to it; for a short window after that, the group's other messages join the same batch).

The rest came up in the first relay in use (a member's app on several devices, attachments, pushes). It has each of them outside the protocol for now. What it needed of the record is in `docs/inbox.md`, decision 13.

2. **A reader says how far it is only when it connects** (`after`). A server that lets go of what has arrived must end an event stream now and then to hear it. The obvious step is `POST /ack { after }`; who keeps the place is open, and goes with 3.
3. **One member on several devices.** Each has its own place, and something has arrived when it is on all of them. Open: whether a device is part of the protocol (a name in `/events` and the ack) or a peer of its own with one member behind several, how long a device that does not come back is waited for, and whether the record keeps their places or the host.
4. **A client cannot say it is working.** `status` goes from the server to the client only (`ServedBridge.status`), so at a relay, where both sides are clients, nobody can say it. A `POST /status` is easy; open is who is told (every other member of the stream, across the bridges it is bound to), whose status it is (the event names nobody), and when it lapses if the client goes away.
5. **The bytes of attachments.** The protocol carries a `uri` and assumes the other side can open it. Open: uploading (size, quota, how long they are kept), and who may open them when the members change.
6. **How urgent a message is.** A notifier wants to know a reminder from small talk. Decision 10 keeps notifying out of bridges, so this would be a hint in the message, and what the levels mean is the product's. Perhaps it stays outside.
7. **Asking and answering** (a request with one response, refused at once when nobody is there). It is not a message: it is not recorded, does not wait and has a deadline. It may be another protocol beside this one and not a part of it.
8. **Cursors do not say which record they are of.** A record made anew can meet a cursor of the old one. With `firstRev` at the time it was made, its cursors are past every old one, so nothing is skipped; a clock set back would break that. A cursor with the record's id in it would not depend on clocks, but every client keeps cursors as numbers now.

These came up with the first messenger adapters (`messengers.md`).

9. **A delivery that failed for good cannot be sent again.** `window_closed` and `disconnected` end when the person writes or signs in, and then the message could go. The record has no way to say so: a host appends it anew. An operation of the inbox (`resend` of failed deliveries of a stream) is the obvious step; open is whether old messages should go at all once the window opens, which is the host's to say.
10. **Quick replies as buttons.** Lark has them: its cards keep their labels in `kv`, a press is said in the person's name, and an edit takes them away. Telegram has them too (inline keyboards), not yet used: the same would be needed there.
11. **Groups on messengers.** A bot added to a group is only heard through `from`. Telegram and Lark say whom a message names (`mentions`, by their platform ids) and whether it names the bot (`mentionsSelf`, a mention of the agent); what wakes it in a group is the host's `awaits`. Several agents in one group go with 1.
