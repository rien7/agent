/**
 * The bridge protocol: the bridge contract (`@rien7/agent/inbox/bridges`)
 * on the wire, over HTTP and server-sent events. `protocolBridge` is a
 * bridge that speaks it, `serveBridge` a request handler that serves it
 * over an inbox. `wire.ts` says what goes over the wire.
 */
export { bridgesDefaults } from "../defaults.ts";
export type {
  ActivityPart,
  ActivityShare,
  ActivitySource,
  SourceActivity,
} from "./activity.ts";
export * from "./client.ts";
export * from "./server.ts";
export type {
  WireAbout,
  WireAnswer,
  WireAsk,
  WireAuthor,
  WireDoing,
  WireEdit,
  WireEvent,
  WireMessageState,
  WireOpen,
  WireSend,
} from "./wire.ts";
