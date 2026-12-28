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
  },
  /** `protocolBridge` (`ProtocolBridgeOptions`). */
  protocolClient: {
    /** A request (not the event stream) taking longer fails, and may be retried. */
    timeoutMs: 30_000,
    /** An event stream silent this long is taken for dead: longer than a server's heartbeat. */
    silenceMs: 30_000,
  },
} as const;
