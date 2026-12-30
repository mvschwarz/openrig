// #871's first step: one Slack app, one shared rig, and each registered person in their own one-to-one DM with the app.
// This module holds the small facts the rest of the connector asks about DMs: which conversation is one, whose DM an ask
// goes to, and what `rig slack verify` can check. Where a post goes is still decided in one place, the subsystem's channel
// and thread choice (slack-subsystem.ts), over the same thread map and reply-to records channels use.
import { loadHumanRegistry, type HumanFragment } from "../human-registry.js";
import { DIRECT_MESSAGE_SCOPES } from "./capabilities.js";
import { openDirectMessage, type FetchImpl } from "./slack-api.js";

/** The failure a post for a person's DM records when the DM couldn't be opened or the person couldn't be looked up: the
 *  post stays undelivered for the retry of retained posts, never posted to a channel instead. */
export const DIRECT_MESSAGE_UNAVAILABLE_CLASS = "slack-dm-unavailable";

/** A one-to-one DM: Slack's DM ids begin with `D` (chat.postMessage: "use the DM ID (beginning with D)"); channels begin
 *  with `C`, and group DMs, which this step doesn't cover, with `G`. A person's DM event also says `channel_type: "im"`,
 *  but a recorded root keeps only its channel id, so the id is what every later post reads. */
export function isDirectMessageChannel(channel: string | null | undefined): boolean {
  return typeof channel === "string" && /^D[A-Z0-9]+$/.test(channel);
}

/** The Slack user a person's post is for: the first Slack binding of theirs with a handle, as a mention uses. Null for
 *  anyone who isn't a registered person with one (a shared channel, a seat, a person reached only on Steering). */
export function slackUserIdFor(entities: readonly HumanFragment[], destinationSession: string | null | undefined): string | null {
  const local = (destinationSession ?? "").split("@")[0] ?? "";
  if (!local) return null;
  const person = entities.find((e) => e.entityId === local);
  return person?.connectorBindings.find((b) => b.kind === "slack" && b.handle)?.handle ?? null;
}

export interface DirectMessagePersonCheck {
  person: string;
  userId: string;
  ok: boolean;
  channel?: string;
  error?: string;
}

export interface DirectMessageCheck {
  /** The DM grants Slack didn't report, or null when the grants couldn't be read (unknown, not missing). */
  missingScopes: string[] | null;
  /** Each registered person with a Slack id, and whether their DM with the app opened. */
  people: DirectMessagePersonCheck[];
  /** Why the people couldn't be listed, when the human registry couldn't be read. */
  registryError?: string;
  /** Why no DM was opened although people could be listed: `im:write` is known to be missing, so each would fail alike. */
  peopleSkipped?: string;
  /** What a bot token can't see: checked only by a person's DM reaching the app. */
  notCheckable: string[];
}

export const DIRECT_MESSAGE_NOT_CHECKABLE = [
  "the message.im event subscription",
  "App Home's Messages tab with \"Allow users to send Slash commands and messages from the messages tab\"",
];

/** `rig slack verify` with direct messages on: the DM grants from the grant header, and each registered person's DM opened
 *  with `conversations.open`, which posts nothing. A DM that opens is where that person's asks will post. */
export async function checkDirectMessages(input: {
  token: string;
  granted: readonly string[] | null;
  home?: string;
  fetchImpl?: FetchImpl;
  loadRegistry?: (home?: string) => ReturnType<typeof loadHumanRegistry>;
}): Promise<DirectMessageCheck> {
  const missingScopes = input.granted === null ? null : DIRECT_MESSAGE_SCOPES.filter((scope) => !input.granted!.includes(scope));
  const base = { missingScopes, notCheckable: [...DIRECT_MESSAGE_NOT_CHECKABLE] };
  if (missingScopes?.includes("im:write")) return { ...base, people: [], peopleSkipped: "im:write isn't granted" };
  const loaded = (input.loadRegistry ?? ((home) => loadHumanRegistry(home, { readOnly: true })))(input.home);
  if (!loaded.ok) return { ...base, people: [], ...(loaded.noHumans ? {} : { registryError: loaded.error }) };
  const people: DirectMessagePersonCheck[] = [];
  for (const entity of loaded.entities) {
    const userId = slackUserIdFor([entity], entity.address);
    if (!userId) continue;
    const opened = await openDirectMessage(input.token, userId, input.fetchImpl);
    people.push(opened.ok
      ? { person: entity.address, userId, ok: true, channel: opened.channel }
      : { person: entity.address, userId, ok: false, error: opened.error });
  }
  return { ...base, people };
}
