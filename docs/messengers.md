# Messengers

`@rien7/agent/bridges/telegram`, `@rien7/agent/bridges/wechat` and `@rien7/agent/bridges/lark`: a Telegram bot, a bot in someone's personal WeChat, and the bot of a Feishu or Lark app, as bridges (`bridges.md`). Telegram and WeChat poll; Lark keeps the platform's long connection open, a WebSocket the bridge dials out. So all work behind any network that lets requests out, and need no address, no webhook and no SDK. They use `fetch`, the global `WebSocket` and Node's built-in modules only.

```ts
const telegram = telegramBridge({
  token,                    // null: none yet
  from: ["12345"],          // whose messages are taken; or "anyone"
  files: { save, open },
  onSession: (state, problem) => …,
})
const wechat = wechatBridge({ account, files: { save, open }, onSession })
const lark = larkBridge({
  account: { appId, appSecret, region: "feishu" },   // or "lark"; null: none yet
  from: ["ou_…"],           // whose messages are taken (open_ids); or "anyone"
  files: { save, open },
  onSession,
})

createAgent({
  bridges: [telegram, wechat],
  plugins: [contacts({ contacts: [{
    name: "owner", kind: "person", description: "…",
    identities: [
      { bridge: "telegram", id: "telegram:12345" },
      { bridge: "wechat", id: `wechat:${account.ownerUserId}` },
    ],
    reach: { bridge: "telegram", target: { chat: "12345" } },
  }] })],
})
```

| | Telegram | WeChat | Lark |
| --- | --- | --- | --- |
| Chat | Telegram's chat id; in a private chat the person's own id | the person's iLink user id | in a private chat the person's `open_id` (`ou_…`); a group's `chat_id` (`oc_…`) |
| Thread | a forum topic | none | a topic, by the id of its first message |
| Author | `telegram:<user id>`, with the name shown there; another bot's of kind `agent` | `wechat:<user id>` | `lark:<open_id>`, with the name where the app may read contacts |
| External id | the message id, one series for both directions | theirs: iLink's `message_id`; ours: made from the part's key | the message id (`om_…`), both directions |
| Text of a message | 4096 | 2000 (ours; iLink names none) | 6000 (ours; a post or card takes 30 KB) |
| `edit`, `retract` | yes; Telegram takes back only what is younger than 48 hours | no: iLink cannot | yes, for text and cards; as long as the tenant lets a bot take back |
| `typing` | yes, 5 s at a time | yes; it ends when something is sent, or 10 s after the last call (`typingMs`) | a reaction on their last message (`typingEmoji`), taken away when something is sent or 15 s after the last call |
| Buttons (`actions`) | no | no | yes: a card; a press is a reply with its label |
| `read`, `open` | no read: bots cannot; `open` of another bot, by its @username or id (`getChat`) | no | read receipts come in (`message_read_v1`); no `open`, but the bot can write first: `{ chat: "<open_id>" }` |
| Who can write | `from` | who scanned the code, nobody else | `from`, among whom the app is available to |

What both share is `@rien7/agent/bridges/messenger`.

## The account

- **`session`** says whether the account works: `none`, `trying`, `open`, `expired`; `onSession` hears each change.
- When the platform refuses it (Telegram 401, iLink -14), the session is `expired`, `connect` rejects once, and the bridge asks again only after `expiredPauseMs` (an hour).
- **`use(account)`** gives the bridge another account, or the same signed in anew. It takes effect at once: a poll under way is dropped, and the agent need not be restarted.
- **The connection is told apart from the account.** `runBridges(…).links()` (`agent.links()` in the kit) says `connected` once a poll was answered, `down` while none is, and `idle` without an account. Telegram's first poll of a connection does not wait for messages, so it is known at once. WeChat has no such poll: a quiet account is `connecting` until its first one returns.
- The bot token and the WeChat token are secrets, and the host's to keep. Neither goes into the bridge's `kv` or into an error's text.
- **WeChat's answers need one more, the token that came with their last message.** It goes to the port's `secrets`, where the host gives a place for them (`createAgent({ secrets })`, `runBridges({ secrets })`), and never to `kv`. Without that place it is in memory only: after a restart the bot can answer once they write again, and until then a send fails `window_closed`. A place that fails is told to `onError`, and costs no message. What an earlier version kept in `kv` moves there at the first connection, or is taken into memory, and is deleted from `kv`.
- `telegramBot(token)` says whose token it is, for a host that is given one; `telegramPeer(token, "@name")` whose chat an @username or id is (another bot's, for a contact); `larkBot(account)` the same for an app's id and secret.
- **Lark's app is one's own** (企业自建应用 in Feishu, a custom app in Lark), with: the bot turned on; for events, the long connection chosen and `im.message.receive_v1` added (`im.message.message_read_v1` for read receipts); the scopes to read and send messages as the bot (`im:message.p2p_msg:readonly`, `im:message.group_at_msg:readonly`, and `im:message.group_msg` for all that is said in its groups, a sensitive one the tenant's admin approves, and `im:chat:readonly` for groups' names; `im:message:send_as_bot`, `im:resource` for files, `im:message:update` and `im:message:recall` for edits and taking back, `im:message.reactions:write_only` for typing) and, for names, `contact:user.base:readonly`. For buttons, callbacks too go by the long connection (回调配置), with `card.action.trigger` (卡片回传交互) added; `im.message.recalled_v1` for what they take back; `im.chat.member.bot.added_v1` for the bot added to a group; `speech_to_text:speech` to write voice down. `larkNeeds` lists all of it, and `larkSetupUrl(account)` is the console's page that adds it to the app in one go (`/page/launcher`), for its owner to confirm and then publish a version; `larkSetupUrl(account, { scopes: [...] })` asks for only those. The id and secret are the host's to keep, like a token. The app's token is the bridge's, in memory, and asked for anew before it ends or when it is refused.
- The long connection is `connected` once open; it pings as often as the platform says, and is left when nothing came for two pings. An app the platform will not connect (no long connection chosen, a wrong secret) is `expired`, as a refused token is.

### Signing in to WeChat

```ts
const login = await wechatLogin({ onStatus })
login.status    // { state, qr, issuedAt, code, problem }
login.enter(n)  // the number their phone shows, when `code` is "needed" or "wrong"
login.cancel()
const account = await login.done   // null when it came to nothing
```

- `qr` is an address to draw as a QR code. How it reaches the person is the host's: `status` is plain JSON, and can be asked for or pushed.
- `state`: `waiting` → `scanned` → `confirmed`; or `expired`, `failed`, `cancelled`, with why in `problem`. A code that is too old is not renewed by itself: a new login gives a new one.
- The host keeps the account (plain JSON) and gives it to the bridge with `use`.

## In

- **The place is in `kv`,** and moves only behind what the inbox took. When `ingest` fails, `connect` rejects, `runBridges` connects again, and the message comes again. Telegram's place moves with every message, WeChat's with every batch (its cursor is for all of it); what comes twice is known by its id.
- Telegram's place is dropped once a poll has told Telegram, and not used when it is a day old: after a quiet week its update ids start anywhere, and an old offset would throw away what is new.
- WeChat's place, and what an answer needs of their last message, belong to one person on one bot. Another account does not see them.
- **Files** are handed to `files.save` as they come, with `bytes()` to fetch them, and `save` returns the attachment for the record. Its `key` is the same when the message comes again, so what is stored already need not be fetched again. Returning null declines a file. A name is what its sender chose: do not use it as a path.
- What cannot be an attachment leaves a word in the text (too large, could not be fetched, declined; a sticker; a kind that is not taken). A voice message in WeChat is what WeChat heard. All these texts are `MessengerText`, in English, replaceable with `text`.
- A quoted message is put before the text, up to 200 characters, beside the record's own link (`replyTo`) where the quoted one is known. `text: { quote: () => null }` leaves only the link.
- Edits in Telegram are edits here. The bot's own messages are passed over; another bot's are from an author of kind `agent`. Telegram hands them over only where Bot-to-Bot Communication Mode is on in @BotFather (Bot API 10.0): in a private chat both bots need it, and a send to a bot that has it off is `refused` and says so; in a group one of the two does, and then the bot gets only a command to it or an answer to it (all, when it is an admin with privacy mode off). Telegram sets no bound on two bots answering each other: that is the kit's `agentPeers`. Whom a Telegram message names without a username is in `mentions` (`telegram:<id>`); an @ of the bot, a command to it (`/go@bot`) or an answer to what it said is `mentionsSelf` (its username is asked once, `getMe`). A group's title is `chatName`. The bot added to a group (`new_chat_members`), or a group made with it, is an event from whoever added it (`added`, `MessengerText.added`). In a group with privacy mode on, Telegram gives the bot only those.
- **Lark has no place to go on from.** An event is answered once the inbox took it; one that was not, or was answered 500, the platform sends again, also to the next connection. What comes twice is known by its message id. An event in several frames is put together first.
- A Lark post is its title and paragraphs as text, links as `text (url)`, its pictures attachments; mentions read as `@name`, and who was @'d is in `mentions` (`lark:<open_id>`), the bot itself `mentionsSelf` (who it is is asked once, `/bot/v3/info`); a group's name is `chatName`, asked once an hour (`/im/v1/chats/:id`). In a topic every message answers its first one: that is the thread, not `replyTo`, and the first one is in it too (in a topic group, where it comes with a `thread_id` already), so what is said there goes back into the topic. What an answer quotes is asked of the platform (a card of ours: what it said).
- **Messages forwarded as one** (合并转发) in Lark are asked of the platform and written in, each with who wrote it and when, a forward in them too, up to `forwardMax`; their files are the entry's attachments (`MessengerText.forwarded`). In a group, reading them may take `im:message.group_msg`; without it the text says they could not be read.
- A press of a Lark card's button is a reply with its label, from who pressed it, answering the card; pressed twice it is said once. A message they take back (`im.message.recalled_v1`) is a `retract` of it, for a week. The bot added to a group (`im.chat.member.bot.added_v1`) is an event from whoever added it (`added`, `MessengerText.added`), with the group's name.
- **A Lark voice message is written down** when the host gives `transcribe`: the platform writes down only 16 kHz 16-bit mono PCM, up to a minute, and its messages are Opus, so the host decodes (for instance with ffmpeg). Otherwise it is a file like any other.
- With `from: "anyone"`, files of strangers are offered to `save` before the inbox decides about the message. Look at `InboundFile.from` there.

## Out

- **Text goes as plain text** to Telegram and WeChat. `format` turns what the record has into it; the default, `plainText`, takes Markdown's markers away and writes links as `text (url)`. It must not make text longer, as it was cut to size before.
- **Lark's goes as Markdown** (a post's `md`; `markdown: false` sends text through `format`). A link to what is not on the web is its text, a picture its link. `@name` of someone who wrote or was named in the chat mentions them, outside code. A part with `actions` is a card with a button for each, the first the main one; an edit keeps the buttons unless it says new ones, and `[]` takes them away.
- **Attachments** need `files.open`; without it `limits.attachments` is false. JPEG, PNG and WebP up to 10 MB go to Telegram as photos, other files as documents; WeChat gets images and files; Lark images up to 10 MB, files up to 30 MB, each a message of its own after the text. A short text is the caption of the first file in Telegram; otherwise text goes first. A file that cannot be read, or that the platform refuses, leaves a word instead, and the rest still goes.
- A part with several files is several messages, and one entry: its id is that of the first. Telegram's others are kept in `kv` for 48 hours, so an answer to any of them is one to the entry, and `retract` takes back all.
- `fetchPublicFile(url)` helps with `open` when the agent named the address: https only, public addresses only, over redirects too, with a limit on size.
- **A failed send says why** in the first word of its reason, which is what a delivery keeps:

  | Code | What it means | Tried again |
  | --- | --- | --- |
  | `disconnected` | the account does not work, or is another person's now | no |
  | `window_closed` | they must write first: Telegram's bots cannot begin with a person, WeChat's can answer only for a while (`windowMs`, 24 h; Tencent names no time) | no |
  | `refused` | the platform does not take this message | no |
  | `unavailable` | it cannot be reached, or asks for patience (`retry_after`) | yes |

- **Neither Telegram nor WeChat knows a key to tell a repeated message by.** Within a process a part tried again goes on at the message that failed. A message that arrived and whose answer was lost is sent again; in WeChat it has the same `client_id`. Lark does: each message carries a `uuid` made from the part's key, and the platform sends one `uuid` once an hour.

## What differs from where they come from

Both were ported from an implementation in use, one server for one owner. The wire, the timings and the rules for the account are the same. Different on purpose:

- **Failed polls end the connection** and `runBridges` waits before the next (1 s, 5 s, 30 s, 60 s), instead of a loop of the bridge's own (2 s, doubling to 60 s). So a host hears of each one in one place.
- **A chat nobody takes is passed over.** There, a message waited until an assistant existed. Here `route` answers for that: when it throws, the message comes again; when it gives no stream, it is gone.
- **Edits** in Telegram, both ways, and taking back what was sent (what they delete, Telegram does not tell a bot); forum topics are answered in the topic; answers point at what they answer; `retry_after` is kept to.
- **Every kind of file is offered** (voice, audio, video). There, only images and documents were taken.
- **What a message is, if not text, is said** also for places, polls and the like. There, such a message was dropped.
- **Pictures in the text** (`![…](https://…)`) are not sent as pictures: they become their address. A host that wants them seen makes them attachments of the entry.
- **GIFs** go to Telegram as documents, where they move. As photos they do not.
- **WeChat's window** counts from when a message was written, not from when it was fetched.
- **"Wrong number" stays** while WeChat asks for another, and a number is not lost when the request that carried it failed.
- No webhook for Telegram. A bot that has one answers polls with 409 (`unavailable`): take it away with `deleteWebhook`. The same answer means another program polls this bot.
