/**
 * What the messenger adapters (`@rien7/agent/bridges/telegram`, `/wechat`)
 * share with their hosts: files, the texts that stand for what is not text,
 * why a send failed, whether the account still works; and two helpers a
 * host may use: `plainText` and `fetchPublicFile`.
 */
export { bridgesDefaults } from "../defaults.ts";
export { MessengerError, type MessengerErrorCode } from "./error.ts";
export {
  type FetchPublicFileOptions,
  type FileKind,
  fetchPublicFile,
  type InboundFile,
  type MessengerFiles,
  type OpenedFile,
  privateAddress,
  sniffImage,
  TooLarge,
} from "./files.ts";
export type { Fetch, SessionState } from "./session.ts";
export {
  type ForwardedMessage,
  type MessengerText,
  messengerText,
  plainText,
} from "./text.ts";
