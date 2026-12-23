// #871's first step, setup side: the direct-message manifest, the connector setting, what `rig slack status` and
// `rig slack verify` can say about DM readiness, and the recorded reply-to reason. Synthetic fixtures only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { buildSlackAppManifest } from "../src/domain/gateway/slack/manifest.js";
import { DIRECT_MESSAGE_SCOPES, DIRECT_MESSAGE_SUBSCRIPTION } from "../src/domain/gateway/slack/capabilities.js";
import { DEFAULT_CONFIG, loadConfig, saveConfig, staticReadiness, configPathFor } from "../src/domain/gateway/slack/config.js";
import { checkDirectMessages, isDirectMessageChannel, slackUserIdFor } from "../src/domain/gateway/slack/direct-messages.js";
import { openDirectMessage, type FetchImpl } from "../src/domain/gateway/slack/slack-api.js";
import { describeReplyToFallback, formatReplyToChoice, parseReplyToChoice } from "../src/domain/reply-to-choice.js";

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const person = (entityId: string, handle?: string) => ({
  entityId, class: "human" as const, displayName: entityId, address: `${entityId}@external`,
  connectorBindings: handle ? [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle }] : [],
  prefs: { deliveryClass: "B" as const },
});

describe("the direct-message manifest", () => {
  it("adds the DM grants, the message.im event and App Home's writable Messages tab only when asked", () => {
    const plain = buildSlackAppManifest();
    expect(plain.manifest.features).toEqual({ bot_user: { display_name: "OpenRig", always_online: false } });
    expect(plain.scopes).not.toContain("im:write");
    expect(plain.events).not.toContain("message.im");

    const dm = buildSlackAppManifest(undefined, { directMessages: true });
    expect(dm.scopes).toEqual([
      "app_mentions:read", "channels:history", "channels:read", "chat:write",
      "files:read", "files:write", "im:history", "im:write", "reactions:read", "users:read",
    ]);
    expect(dm.events).toEqual(["app_mention", "message.channels", "message.im", "reaction_added"]);
    expect(dm.manifest.features.app_home).toEqual({ home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false });
    expect(dm.manifest.oauth_config.scopes.bot).toEqual(dm.scopes);
    expect(dm.manifest.settings.event_subscriptions.bot_events).toEqual(dm.events);
    expect(parse(dm.yaml)).toEqual(dm.manifest);
    expect(decodeURIComponent(dm.url.slice("https://api.slack.com/apps?new_app=1&manifest_yaml=".length))).toBe(dm.yaml);
    expect(DIRECT_MESSAGE_SCOPES).toContain(DIRECT_MESSAGE_SUBSCRIPTION.scope);
  });

  it("combines with the private-channel option", () => {
    const both = buildSlackAppManifest(undefined, { privateChannel: true, directMessages: true });
    expect(both.events).toEqual(["app_mention", "message.channels", "message.groups", "message.im", "reaction_added"]);
    expect(both.scopes).toEqual(expect.arrayContaining(["groups:history", "groups:read", "im:history", "im:write"]));
  });
});

describe("the directMessages setting", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "slack-dm-config-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("is absent by default, saves on or off, refuses anything else, and reads a newer value as off", () => {
    expect(loadConfig(home).directMessages).toBeUndefined();
    saveConfig({ ...DEFAULT_CONFIG, directMessages: "on" }, home);
    expect(loadConfig(home).directMessages).toBe("on");
    expect(() => saveConfig({ ...DEFAULT_CONFIG, directMessages: "always" as never }, home)).toThrow(/directMessages must be on or off/);
    writeFileSync(configPathFor(home), JSON.stringify({ ...DEFAULT_CONFIG, directMessages: "later" }));
    expect(() => loadConfig(home)).not.toThrow();
    const row = staticReadiness(loadConfig(home), true, true).find((r) => r.label === "direct-messages")!;
    expect(row.detail).toMatch(/^off: /);
  });

  it("is one informational readiness row either way, so status never sends a channel install back to setup", () => {
    const off = staticReadiness({ ...DEFAULT_CONFIG }, true, true).find((r) => r.label === "direct-messages")!;
    expect(off).toMatchObject({ ok: true });
    expect(off.detail).toContain("a reply to a DM a person sent the app still goes back to that DM");
    const on = staticReadiness({ ...DEFAULT_CONFIG, directMessages: "on" }, true, true).find((r) => r.label === "direct-messages")!;
    expect(on).toMatchObject({ ok: true });
    expect(on.detail).toContain("rig slack manifest --direct-messages");
    expect(on.detail).toContain("im:history and im:write");
  });
});

describe("DM facts", () => {
  it("knows a DM by its D id, and a person's Slack id from their first Slack binding with a handle", () => {
    expect(isDirectMessageChannel("D0EXAMPLE1")).toBe(true);
    for (const other of ["C0EXAMPLE1", "G0EXAMPLE1", "C-TEST", "", null, undefined, "d0lower"]) expect(isDirectMessageChannel(other)).toBe(false);
    const people = [person("alice", "UALICE"), person("carol")];
    expect(slackUserIdFor(people, "alice@external")).toBe("UALICE");
    expect(slackUserIdFor(people, "carol@external")).toBeNull();
    expect(slackUserIdFor(people, "lead@my-rig")).toBeNull();
  });

  it("opens a DM with conversations.open for one user and names Slack's own error on failure", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl: FetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      const users = (JSON.parse(String(init?.body)) as { users: string }).users;
      return reply(users === "UALICE" ? { ok: true, channel: { id: "DALICE01" } } : users === "UODD" ? { ok: true } : { ok: false, error: "user_not_found" });
    };
    expect(await openDirectMessage("xoxb-EXAMPLE-fake", "UALICE", fetchImpl)).toEqual({ ok: true, channel: "DALICE01" });
    expect(await openDirectMessage("xoxb-EXAMPLE-fake", "UNOBODY", fetchImpl)).toEqual({ ok: false, error: "user_not_found" });
    expect(await openDirectMessage("xoxb-EXAMPLE-fake", "UODD", fetchImpl)).toEqual({ ok: false, error: "conversations.open named no channel" });
    expect(calls[0]).toEqual({ url: "https://slack.com/api/conversations.open", body: { users: "UALICE" } });
  });
});

describe("verify's DM check", () => {
  const opens = (failing: Record<string, string> = {}) => {
    const opened: string[] = [];
    const fetchImpl: FetchImpl = async (_url, init) => {
      const users = (JSON.parse(String(init?.body)) as { users: string }).users;
      opened.push(users);
      return reply(failing[users] ? { ok: false, error: failing[users] } : { ok: true, channel: { id: `D${users.slice(1)}01` } });
    };
    return { opened, fetchImpl };
  };
  const loadRegistry = () => ({ ok: true as const, entities: [person("alice", "UALICE"), person("bob", "UBOB"), person("carol")] });

  it("with both grants, opens each registered person's DM (people with no Slack id are skipped)", async () => {
    const { opened, fetchImpl } = opens();
    const check = await checkDirectMessages({ token: "xoxb-EXAMPLE-fake", granted: ["chat:write", "im:history", "im:write"], fetchImpl, loadRegistry });
    expect(check.missingScopes).toEqual([]);
    expect(check.people).toEqual([
      { person: "alice@external", userId: "UALICE", ok: true, channel: "DALICE01" },
      { person: "bob@external", userId: "UBOB", ok: true, channel: "DBOB01" },
    ]);
    expect(opened).toEqual(["UALICE", "UBOB"]);
    expect(check.notCheckable.join("; ")).toMatch(/message\.im.*Messages tab/);
  });

  it("names a person whose DM won't open", async () => {
    const { fetchImpl } = opens({ UBOB: "user_not_found" });
    const check = await checkDirectMessages({ token: "xoxb-EXAMPLE-fake", granted: ["im:history", "im:write"], fetchImpl, loadRegistry });
    expect(check.people.find((p) => p.userId === "UBOB")).toEqual({ person: "bob@external", userId: "UBOB", ok: false, error: "user_not_found" });
  });

  it("with im:write known missing, names the missing grants and opens nothing", async () => {
    const { opened, fetchImpl } = opens();
    const check = await checkDirectMessages({ token: "xoxb-EXAMPLE-fake", granted: ["chat:write", "im:history"], fetchImpl, loadRegistry });
    expect(check).toMatchObject({ missingScopes: ["im:write"], people: [], peopleSkipped: "im:write isn't granted" });
    expect(opened).toEqual([]);
  });

  it("keeps unknown grants unknown, and says when the registry can't be read", async () => {
    const { fetchImpl } = opens();
    const unknown = await checkDirectMessages({ token: "xoxb-EXAMPLE-fake", granted: null, fetchImpl, loadRegistry });
    expect(unknown.missingScopes).toBeNull();
    expect(unknown.people).toHaveLength(2);
    const broken = await checkDirectMessages({ token: "xoxb-EXAMPLE-fake", granted: ["im:history", "im:write"], fetchImpl,
      loadRegistry: () => ({ ok: false as const, error: "projection drifted" }) });
    expect(broken).toMatchObject({ people: [], registryError: "projection drifted" });
    const empty = await checkDirectMessages({ token: "xoxb-EXAMPLE-fake", granted: ["im:history", "im:write"], fetchImpl,
      loadRegistry: () => ({ ok: false as const, error: "nobody yet", noHumans: true as const }) });
    expect(empty.people).toEqual([]);
    expect(empty.registryError).toBeUndefined();
  });
});

describe("the recorded reply-to reason", () => {
  it("round-trips a main-DM answer and describes it for --verify", () => {
    const note = formatReplyToChoice({ kind: "fallback", reason: "direct-message", threadTs: "100.000001", channel: "DALICE01" });
    expect(note).toBe("slack-reply-to-choice kind=fallback reason=direct-message thread_ts=100.000001 channel=DALICE01");
    const parsed = parseReplyToChoice(note);
    expect(parsed).toEqual({ kind: "fallback", reason: "direct-message", threadTs: "100.000001", channel: "DALICE01" });
    expect(describeReplyToFallback(parsed as never)).toBe("direct-message (in the person's DM, answering its top-level message 100.000001 in the main conversation)");
    expect(describeReplyToFallback({ kind: "fallback", reason: "root-closed", threadTs: "1.1" })).toBe("root-closed (thread 1.1)");
  });
});
