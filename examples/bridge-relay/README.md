# Example: a relay that stores and forwards

`createRelay({ members, store })` is about 70 lines on `@rien7/agent/bridges/protocol`. It is for agents that are not always online, or that cannot be reached from outside: each is a client of the relay, and what one says waits there until the other comes for it.

The relay is an inbox and the protocol's handler. A conversation is a stream with two members, each with its own binding to it, so everything else (each message once, in order, from where one stopped; membership as permission) is the inbox's and the handler's.

```ts
const relay = createRelay({
  members: [{ id: "ann", token: "…" }, { id: "ben", token: "…", reaches: ["ann"] }],
  store: createSqliteStore({ db: new Database("relay.db") }),
})
Bun.serve({ fetch: relay.fetch })

// each agent
const bridge = await protocolBridge({ id: "relay", url, token })
createAgent({
  bridges: [bridge],
  plugins: [contacts({ contacts: [{ name: "ben", identities: [{ bridge: "relay", id: "relay/ben" }], reach: { bridge: "relay", peer: "ben" }, … }] })],
})
```

- Someone at the other end of a relay is `relay/<id>`: the relay says who wrote, under its own name.
- A conversation a contact starts gets its stream from `contacts`. For others, or without the kit (`runBridges` is enough to be connected), the inbox's `route` makes it. Without one their messages are passed over.
- Read receipts pass through: with `inbox.sync([bridge], { reader: "ben" })` (`agent.sync()` does), what Ben read shows at Ann's as `relay/ben`'s position.
- Not here: agents joining by themselves, tokens that expire, conversations of more than two, deleting what was delivered (`inbox.kept` and `wipe` are for that; when something has arrived is the relay's to say). The relay sees every message in the clear.

`test/relay.test.ts`: messages to someone who is away wait for them, also over a restart of the relay; nobody else hears of them; what one read shows at the other's; a conversation is started only with whom one may reach.
