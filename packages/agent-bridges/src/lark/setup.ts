/**
 * What a Lark app needs for the bridge, and a link that asks the platform's
 * console for it in one go: the owner opens it, signed in, and confirms.
 */

import { gzipSync } from "node:zlib";
import { bridgesDefaults } from "../defaults.ts";
import type { LarkAccount } from "./api.ts";

export interface LarkNeeds {
  /** As the app (tenant), by name. */
  scopes: string[];
  /** Over the long connection. */
  events: string[];
  callbacks: string[];
}

/** All the bridge uses. Without one, only what it is for goes missing. */
export const larkNeeds: Readonly<LarkNeeds> = Object.freeze({
  scopes: [
    // What people send the bot alone, and what is said in its groups: what @s it, and the rest (a sensitive one, approved by the tenant's admin).
    "im:message.p2p_msg:readonly",
    "im:message.group_at_msg:readonly",
    "im:message.group_msg",
    "im:message:send_as_bot",
    // Files, both ways.
    "im:resource",
    // Edits, and taking back.
    "im:message:update",
    "im:message:recall",
    // Typing.
    "im:message.reactions:write_only",
    // Names, of people and of groups.
    "contact:user.base:readonly",
    "im:chat:readonly",
    // Voice written down.
    "speech_to_text:speech",
  ],
  events: [
    "im.message.receive_v1",
    "im.message.message_read_v1",
    "im.message.recalled_v1",
    // Added to a group.
    "im.chat.member.bot.added_v1",
  ],
  // Buttons.
  callbacks: ["card.action.trigger"],
});

/**
 * The console's page that adds `needs` to the app (default: all of
 * `larkNeeds`), for its owner to confirm. They then publish a version.
 */
export function larkSetupUrl(
  account: Pick<LarkAccount, "appId" | "region">,
  needs: Partial<LarkNeeds> = larkNeeds,
  options: { baseUrl?: string } = {},
): string {
  const open =
    options.baseUrl ??
    (account.region === "lark"
      ? bridgesDefaults.lark.larkUrl
      : bridgesDefaults.lark.feishuUrl);
  // The page's own form: JSON, gzipped, base64url without padding; every side there, empty or not.
  const addons = {
    scopes: { tenant: [...(needs.scopes ?? [])], user: [] },
    events: { items: { tenant: [...(needs.events ?? [])], user: [] } },
    callbacks: { items: [...(needs.callbacks ?? [])] },
  };
  const encoded = gzipSync(JSON.stringify(addons)).toString("base64url");
  return `${open}/page/launcher?clientID=${encodeURIComponent(account.appId)}&addons=${encoded}`;
}
