// OPR.0.6.0.5 — the Slack app manifest OpenRig ships, so a user can create their own private
// Socket Mode app from it. One pure constructor (no I/O) shared by `rig slack manifest` and the
// daemon's read-only route, so the CLI and the TUI render the same object.
//
// Scopes and events are DERIVED from the connector's canonical sources, never listed here:
//   bot scopes  = BASELINE_REQUIRED_SCOPES + FEATURE_SCOPES (capabilities.ts)
//   bot events  = ADMITTED_EVENT_TYPES via EVENT_SUBSCRIPTIONS (capabilities.ts).
// A Slack subscription name is not always the payload type (subscribing to `message.channels`
// delivers payloads of type `message`), so the mapping is explicit and checked.
// The constructor imports no configuration: it cannot load files or read the environment.
import { stringify } from "yaml";
import {
  ADMITTED_EVENT_TYPES,
  BASELINE_REQUIRED_SCOPES,
  DIRECT_MESSAGE_SCOPES,
  DIRECT_MESSAGE_SUBSCRIPTION,
  EVENT_SUBSCRIPTIONS,
  FEATURE_SCOPES,
  PRIVATE_CHANNEL_MESSAGE_SUBSCRIPTION,
  PRIVATE_CHANNEL_SCOPES,
} from "./capabilities.js";

export const MANIFEST_DISPLAY_NAME = "OpenRig";
export const SLACK_CREATE_APP_URL = "https://api.slack.com/apps?new_app=1&manifest_yaml=";

export interface SlackAppManifest {
  display_information: { name: string; description: string };
  features: {
    bot_user: { display_name: string; always_online: boolean };
    /** Only in the direct-message manifest: App Home's Messages tab, open for people to write in. */
    app_home?: { home_tab_enabled: boolean; messages_tab_enabled: boolean; messages_tab_read_only_enabled: boolean };
  };
  oauth_config: { scopes: { bot: string[] } };
  settings: {
    event_subscriptions: { bot_events: string[] };
    interactivity: { is_enabled: boolean };
    org_deploy_enabled: boolean;
    socket_mode_enabled: boolean;
    token_rotation_enabled: boolean;
  };
}

export interface SlackManifestBundle {
  manifest: SlackAppManifest;
  /** The manifest as YAML, exactly what the prefill link carries. */
  yaml: string;
  /** Slack's create-app-from-manifest link with the YAML URL-encoded. */
  url: string;
  scopes: string[];
  events: string[];
}

export interface ManifestSources {
  requiredScopes: readonly string[];
  featureScopes: readonly string[];
  admittedEventTypes: readonly string[];
  eventSubscriptions: Readonly<Record<string, { subscription: string; scope: string }>>;
}

export interface SlackManifestOptions {
  /** Request private-channel grants and the message.groups event without changing public defaults. */
  privateChannel?: boolean;
  /** Request one-to-one direct messages with the app: the DM grants, the message.im event and App Home's Messages tab
   *  with writing allowed, without changing the defaults. */
  directMessages?: boolean;
}

export const CANONICAL_MANIFEST_SOURCES: ManifestSources = {
  requiredScopes: BASELINE_REQUIRED_SCOPES,
  featureScopes: FEATURE_SCOPES.map((f) => f.scope),
  admittedEventTypes: ADMITTED_EVENT_TYPES,
  eventSubscriptions: EVENT_SUBSCRIPTIONS,
};

/** Build the manifest from its sources. Throws if an admitted event type has no subscription
 *  mapping, or if a subscribed event's scope is not requested — a manifest Slack would reject
 *  or that silently loses inbound traffic is a construction error, not a runtime surprise. */
export function buildSlackAppManifest(
  sources: ManifestSources = CANONICAL_MANIFEST_SOURCES,
  options: SlackManifestOptions = {},
): SlackManifestBundle {
  const privateScopes = options.privateChannel ? PRIVATE_CHANNEL_SCOPES : [];
  const directMessageScopes = options.directMessages ? DIRECT_MESSAGE_SCOPES : [];
  const scopes = [...new Set([...sources.requiredScopes, ...sources.featureScopes, ...privateScopes, ...directMessageScopes])].sort();
  const events: string[] = [];
  for (const type of sources.admittedEventTypes) {
    const mapped = sources.eventSubscriptions[type];
    if (!mapped) throw new Error(`slack manifest: admitted event type "${type}" has no subscription mapping`);
    if (!scopes.includes(mapped.scope)) {
      throw new Error(`slack manifest: event "${mapped.subscription}" needs scope "${mapped.scope}", which is not requested`);
    }
    events.push(mapped.subscription);
  }
  const optionalMessageEvents = [
    ...(options.privateChannel ? [PRIVATE_CHANNEL_MESSAGE_SUBSCRIPTION] : []),
    ...(options.directMessages ? [DIRECT_MESSAGE_SUBSCRIPTION] : []),
  ];
  if (sources.admittedEventTypes.includes("message")) {
    for (const mapped of optionalMessageEvents) {
      if (!scopes.includes(mapped.scope)) {
        throw new Error(`slack manifest: event "${mapped.subscription}" needs scope "${mapped.scope}", which is not requested`);
      }
      if (!events.includes(mapped.subscription)) events.push(mapped.subscription);
    }
  }
  events.sort();
  const manifest: SlackAppManifest = {
    display_information: {
      name: MANIFEST_DISPLAY_NAME,
      description: "Connects an OpenRig instance to Slack over Socket Mode.",
    },
    features: {
      bot_user: { display_name: MANIFEST_DISPLAY_NAME, always_online: false },
      // A person writes to the app in its Messages tab; "read only" would let the app post there but not the person.
      ...(options.directMessages ? { app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false } } : {}),
    },
    oauth_config: { scopes: { bot: scopes } },
    settings: {
      event_subscriptions: { bot_events: events },
      interactivity: { is_enabled: true }, // #193: button clicks arrive over the socket
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
  const yaml = stringify(manifest);
  return { manifest, yaml, url: SLACK_CREATE_APP_URL + encodeURIComponent(yaml), scopes, events };
}
