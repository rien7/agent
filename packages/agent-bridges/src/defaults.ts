/** Every default of @rien7/agent/bridges, in one place (docs/defaults.md lists them). */
export const bridgesDefaults = {
  /** `serveBridge` (`ServeBridgeOptions`). */
  protocolServer: {
    /** Most characters of a message's text (`limits.maxChars`). */
    maxChars: 20_000,
    /** Most attachments of a message. */
    maxAttachments: 20,
    /** A quiet event stream says it is alive this often. */
    heartbeatMs: 8_000,
    /** How often an event stream looks for entries without being told (other processes). */
    everyMs: 5_000,
    /** Entries read from the record at a time. */
    page: 100,
    /** Entries looked back through for the last one the peer knows, for a read receipt. */
    readScan: 50,
    /** Entries looked through, of what is unread and of what the turn was given, for the peer's messages in an activity. */
    messages: 50,
  },
  /** `protocolBridge` (`ProtocolBridgeOptions`). */
  protocolClient: {
    /** A request (not the event stream) taking longer fails, and may be retried. */
    timeoutMs: 30_000,
    /** An event stream silent this long is taken for dead: longer than a server's heartbeat. */
    silenceMs: 30_000,
    /** Most chats the other side's activity is kept of; of more it is not taken. */
    activityChats: 500,
    /** Most agents of the other side whose activity is kept in one chat; of more it is not taken. */
    activityAgents: 32,
    /** Most items of each list in an activity; the rest is cut (of messages, the oldest). */
    activityItems: 100,
  },
  /** What `telegramBridge`, `wechatBridge` and `larkBridge` have in common. */
  messenger: {
    /** An ordinary request taking longer fails, and may be retried. */
    timeoutMs: 15_000,
    /** The same for one that carries a file. */
    fileTimeoutMs: 60_000,
    /** A larger file that comes in is not taken. */
    maxFileBytes: 52_428_800,
    /** After the platform refused the account: asked again this much later, unless given another account before. */
    expiredPauseMs: 3_600_000,
    /** At least this long from one empty poll to the next. */
    emptyPollGapMs: 1_000,
    /** Most characters of a quoted message in `MessengerText.quote`. */
    quoteChars: 200,
  },
  /** `telegramBridge` (`TelegramBridgeOptions`). */
  telegram: {
    /** The Bot API server. */
    baseUrl: "https://api.telegram.org",
    /** Most characters of a message (Telegram's own limit). */
    maxChars: 4_096,
    /** Text up to this long goes as the caption of the first file (Telegram's own limit). */
    captionChars: 1_024,
    /** A larger image goes as a document (Telegram's own limit for photos). */
    photoBytes: 10_485_760,
    /** How long one poll waits for something to come. */
    pollSeconds: 30,
    /** How long "typing" shows after one call (Telegram's own time). */
    typingMs: 5_000,
  },
  /** `wechatBridge` (`WechatBridgeOptions`) and `wechatLogin`. */
  wechat: {
    /** The iLink bot API, before an account says otherwise. */
    baseUrl: "https://ilinkai.weixin.qq.com",
    /** Where the bytes of images and files are, encrypted. */
    cdnUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
    /** Most characters of a message: iLink names no limit, this keeps each one readable. */
    maxChars: 2_000,
    /** How long after their last message someone can still be written to. Tencent names no time; this is on the safe side. */
    windowMs: 86_400_000,
    /** A poll taking longer is given up and asked again: longer than iLink holds one (35 s). */
    pollTimeoutMs: 45_000,
    /** "Typing" goes away this long after `typing` was last called. */
    typingMs: 10_000,
    /** Between two questions about a login's QR code that brought nothing. */
    loginGapMs: 1_000,
    /** What the client calls itself to iLink (`bot_agent`). */
    botAgent: "agent",
  },
  /** `larkBridge` (`LarkBridgeOptions`) and `larkBot`. */
  lark: {
    /** The open platform of Feishu (`region: "feishu"`). */
    feishuUrl: "https://open.feishu.cn",
    /** The open platform of Lark (`region: "lark"`). */
    larkUrl: "https://open.larksuite.com",
    /** Most characters of a message: a post or a card takes 30 KB, and a character may be 4 bytes. */
    maxChars: 6_000,
    /** A larger image goes as a file (the platform's own limit for images). */
    imageBytes: 10_485_760,
    /** A larger file is not sent (the platform's own limit for files). */
    fileBytes: 31_457_280,
    /** How often the long connection is pinged, until the platform says. */
    pingMs: 120_000,
    /** The reaction on their last message that shows a reply is being written (the platform's `emoji_type`). */
    typingEmoji: "Typing",
    /** How long one `typing` shows; it is taken away after three times this unless said again. */
    typingMs: 5_000,
    /** Most messages of a forward that are written into the record; the rest are counted. */
    forwardMax: 100,
  },
} as const;
