// OPR.0.6.0.5 — the Slack connector's canonical capability sets, as pure constants (no imports,
// no I/O). config.ts, inbound.ts and the shipped app manifest all read these, so the manifest
// can be built without loading configuration and cannot drift from what the connector checks
// and admits.

/** Baseline bot scopes: the default `requiredScopes` that `rig slack verify` checks. */
export const BASELINE_REQUIRED_SCOPES: readonly string[] = ["chat:write", "channels:history", "channels:read"];

/** Bot scopes the shipped connector code uses beyond the baseline. `rig slack verify` does not
 *  require them, so a baseline READY does not prove these features have their grants. The app
 *  manifest requests them; each entry names the code path that needs it. */
export const FEATURE_SCOPES: ReadonlyArray<{ scope: string; usedBy: string }> = [
  { scope: "files:read", usedBy: "inbound attachments: authenticated url_private download (slack-subsystem inbound file port)" },
  { scope: "files:write", usedBy: "outbound attachments: files.getUploadURLExternal / files.completeUploadExternal (slack-api)" },
  { scope: "app_mentions:read", usedBy: "the app_mention event the inbound path admits (ADMITTED_EVENT_TYPES)" },
  { scope: "reactions:read", usedBy: "the reaction_added event the inbound path admits: a reaction on an ask reaches the asking seat (InboundRouter.routeReaction)" },
  { scope: "users:read", usedBy: "named-bot delivery: bots.info names the app a bot's post in the bot inbox belongs to (InboundRouter.routeBot)" },
];

/** Optional bot scopes used only when a user explicitly creates a private-channel manifest. */
export const PRIVATE_CHANNEL_SCOPES: readonly string[] = ["groups:history", "groups:read"];

/** The existing admitted `message` payload can arrive from private channels through this event. */
export const PRIVATE_CHANNEL_MESSAGE_SUBSCRIPTION = { subscription: "message.groups", scope: "groups:history" } as const;

/** Optional bot scopes for one-to-one direct messages with the app, requested only by the direct-message manifest:
 *  `im:history` receives a person's DM (`message.im`) and reads the DM back when a post is reconciled; `im:write` opens a
 *  person's DM (`conversations.open`) so an ask or notice can be posted there. */
export const DIRECT_MESSAGE_SCOPES: readonly string[] = ["im:history", "im:write"];

/** The existing admitted `message` payload arrives from a person's DM with the app through this event. */
export const DIRECT_MESSAGE_SUBSCRIPTION = { subscription: "message.im", scope: "im:history" } as const;

/** The Slack event payload types the inbound path admits (the `type` gate of ingestDecision). */
export const ADMITTED_EVENT_TYPES: readonly string[] = ["message", "app_mention", "reaction_added"];

/** Admitted payload type → the Slack bot event to subscribe to, and the scope Slack requires for
 *  it. A subscription name is not always the payload type: `message.channels` delivers payloads
 *  of type `message`. The default subscription is public-channel-only; the private-channel and
 *  direct-message manifests each add a separate optional subscription. */
export const EVENT_SUBSCRIPTIONS: Readonly<Record<string, { subscription: string; scope: string }>> = {
  message: { subscription: "message.channels", scope: "channels:history" },
  app_mention: { subscription: "app_mention", scope: "app_mentions:read" },
  reaction_added: { subscription: "reaction_added", scope: "reactions:read" },
};
