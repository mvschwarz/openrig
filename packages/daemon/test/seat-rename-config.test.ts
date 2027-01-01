import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, configPathFor, loadConfig, saveConfig } from "../src/domain/gateway/slack/config.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { previewSeatRenameConfiguration, applySeatRenameConfigMove, readSeatRenameConfigMove } from "../src/domain/seat-rename-config.js";

describe("rename's native configuration moves", () => {
  let home: string, settings: SettingsStore;
  const session = "dev-maker@demo", next = "build-maker@demo";
  const preview = (from = session) => previewSeatRenameConfiguration(from, next, { home, settings });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rename-config-"));
    settings = new SettingsStore(join(home, "config.json"));
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  it.each(["agents.operator_session", "agents.advisor_session", "workspace.operator_seat_name", "acp.to", "stream.intake",
    "policies.idle_gate_qitem.opt_in_sessions"] as const)("carries %s without touching neighboring seats", key => {
    const list = key === "policies.idle_gate_qitem.opt_in_sessions";
    const before = list ? `dev-peer@demo, ${session}, dev-maker@demo-extra` : session;
    const after = list ? `dev-peer@demo, ${next}, dev-maker@demo-extra` : next;
    settings.set(key, before);
    const plan = preview();
    expect(plan.blocked).toEqual([]);
    expect(plan.moves).toEqual([{ kind: "setting", key, from: before, to: after, file: settings.configPath, source: "file" }]);
    expect(settings.resolveOne(key).value).toBe(before);
    for (const move of plan.moves) { applySeatRenameConfigMove(move,session,next); applySeatRenameConfigMove(move,session,next); }
    expect(settings.resolveOne(key).value).toBe(after);
  });

  it("lists the launch override and its repair without rewriting the environment", () => {
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", session);
    const plan = preview();
    expect(plan.moves).toEqual([]);
    expect(plan.blocked).toEqual([expect.stringMatching(/OPENRIG_AGENTS_OPERATOR_SESSION.*build-maker@demo.*cannot rewrite/)]);
    expect(process.env.OPENRIG_AGENTS_OPERATOR_SESSION).toBe(session);
  });

  it("carries a saved reference hidden by an unrelated environment override", () => {
    settings.set("agents.operator_session", session);
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", "dev-peer@demo");
    const plan = preview();
    expect(plan.blocked).toEqual([]);
    expect(plan.moves).toHaveLength(1);
    plan.moves.forEach(move => applySeatRenameConfigMove(move,session,next));
    expect(settings.explicitValues("agents.operator_session").find(v => v.source === "file")?.value).toBe(next);
    expect(settings.resolveOne("agents.operator_session").value).toBe("dev-peer@demo");
  });

  it.each([["advisor-lead@kernel", "agents.advisor_session"], ["queue-worker@kernel", "stream.intake"],
    ["operator-agent@kernel", "agents.operator_session"]] as const)("carries the built-in receiver %s as an explicit setting", (from, key) => {
    const plan = preview(from);
    expect(plan.blocked).toEqual([]);
    expect(plan.moves).toEqual([expect.objectContaining({ kind: "setting", key, source: "default", to: next })]);
    plan.moves.forEach(move => applySeatRenameConfigMove(move,from,next));
    expect(settings.resolveOne(key).value).toBe(next);
  });

  it("moves only the named Slack fields and preserves authored labels and rig-wide maps", () => {
    saveConfig({ ...DEFAULT_CONFIG, inboundDestination: session, sourceLabel: session,
      channelMap: [{ match: session, channel: "C1", inbound: session }, { match: "demo", channel: "C2" }],
      botInbox: { channel: "C1", destination: session, bots: [] }, outboundDestinations: [session, "dev-peer@demo"] }, home);
    const before = loadConfig(home), plan = preview();
    expect(plan.moves.map(m => m.key)).toEqual(["inboundDestination", "channelMap[0].match", "channelMap[0].inbound", "botInbox.destination", "outboundDestinations[0]"]);
    expect(loadConfig(home)).toEqual(before);
    for (const move of plan.moves) { applySeatRenameConfigMove(move,session,next); applySeatRenameConfigMove(move,session,next); }
    expect(loadConfig(home)).toMatchObject({ inboundDestination: next, sourceLabel: session,
      channelMap: [{ match: next, channel: "C1", inbound: next }, { match: "demo", channel: "C2" }],
      botInbox: { destination: next }, outboundDestinations: [next, "dev-peer@demo"] });
  });

  it.each(["setting", "slack"])("leaves a later %s edit untouched while finishing that move", kind => {
    settings.set("agents.operator_session", session);
    saveConfig({ ...DEFAULT_CONFIG, inboundDestination: session }, home);
    const move = preview().moves.find(move => move.kind === kind)!;
    if (kind === "setting") settings.set("agents.operator_session", "another@demo");
    else saveConfig({ ...DEFAULT_CONFIG, inboundDestination: "another@demo" }, home);
    expect(() => applySeatRenameConfigMove(move,session,next)).not.toThrow();
    expect(kind === "setting" ? settings.resolveOne("agents.operator_session").value : loadConfig(home).inboundDestination).toBe("another@demo");
  });

  it("lists an idle-gate environment override without mistaking a seat prefix for a match", () => {
    settings.set("policies.idle_gate_qitem.opt_in_sessions", "dev-maker@demo-extra");
    vi.stubEnv("OPENRIG_POLICIES_IDLE_GATE_QITEM_OPT_IN_SESSIONS", `dev-peer@demo, ${session}`);
    expect(preview().moves).toEqual([]);
    expect(preview().blocked).toEqual([expect.stringContaining("OPENRIG_POLICIES_IDLE_GATE_QITEM_OPT_IN_SESSIONS")]);
  });

  it("resets an explicit setting when the carried name is its default, and retries that reset", () => {
    const key="agents.advisor_session";
    settings.set(key,session);
    const plan=previewSeatRenameConfiguration(session,"advisor-lead@kernel",{home,settings});
    plan.moves.forEach(move=>{applySeatRenameConfigMove(move,session,"advisor-lead@kernel");applySeatRenameConfigMove(move,session,"advisor-lead@kernel");});
    expect(settings.resolveOne(key)).toMatchObject({source:"default",value:"advisor-lead@kernel"});
    expect(settings.explicitValues(key)).toEqual([]);
  });

  it.each([["operator-agent@kernel", "agents.operator_session"], ["advisor-lead@kernel", "agents.advisor_session"],
    ["queue-worker@kernel", "stream.intake"]] as const)("keeps a reset to the renamed default working: %s", (from, key) => {
    settings.set(key, from);
    const plan = preview(from);
    settings.reset(key);
    plan.moves.forEach(move => applySeatRenameConfigMove(move, from, next));
    expect(settings.resolveOne(key).value).toBe(next);
  });

  it("rejects unreadable native config and unrecognized recorded moves", () => {
    writeFileSync(configPathFor(home), "{broken");
    expect(() => preview()).toThrow(/Slack config file at .* is malformed/);
    expect(() => readSeatRenameConfigMove({ kind: "setting", key: "host.name", from: session, to: next, source: "file", file: settings.configPath })).toThrow(/unreadable/);
    expect(() => readSeatRenameConfigMove({ kind: "slack", key: "__proto__", from: session, to: next, file: configPathFor(home) })).toThrow(/unreadable/);
  });
});
