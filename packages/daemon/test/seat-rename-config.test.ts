import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, configPathFor, saveConfig } from "../src/domain/gateway/slack/config.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { assertSeatRenameConfigClear, seatRenameConfigConflicts } from "../src/domain/seat-rename-config.js";

describe("rename's native configuration boundary", () => {
  let home: string, settings: SettingsStore;
  const session = "dev-maker@demo";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rename-config-"));
    settings = new SettingsStore(join(home, "config.json"));
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  it("names all explicit native settings together, including a disabled connector and a live cached route", () => {
    settings.set("agents.operator_session", session);
    saveConfig({ ...DEFAULT_CONFIG, inboundDestination: session,
      channelMap: [{ match: session, channel: "C1", inbound: session }],
      botInbox: { channel: "C1", destination: session, bots: [] } }, home);
    const conflicts = seatRenameConfigConflicts(session, { home, settings, liveSlack: () => ["active Slack inbound receiver"] });
    expect(conflicts).toEqual([
      "agents.operator_session: rig config reset agents.operator_session",
      `${configPathFor(home)}: inboundDestination`, `${configPathFor(home)}: channelMap[0].match`,
      `${configPathFor(home)}: channelMap[0].inbound`, `${configPathFor(home)}: botInbox.destination`,
      "active Slack inbound receiver",
    ]);
    expect(() => assertSeatRenameConfigClear(session, conflicts)).toThrow(/After starting the renamed seat, set the bindings again with its new name/);
    settings.reset("agents.operator_session"); saveConfig(DEFAULT_CONFIG, home);
    expect(seatRenameConfigConflicts(session, { home, settings })).toEqual([]);
  });

  it("names the launch environment override rather than teaching a config reset that would not remove it", () => {
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", session);
    expect(seatRenameConfigConflicts(session, { home, settings })).toEqual([
      "OPENRIG_AGENTS_OPERATOR_SESSION: remove this environment override from the daemon launch",
    ]);
  });

  it("also refuses a saved reference hidden under another receiver's environment override", () => {
    settings.set("agents.operator_session", session);
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", "dev-peer@demo");
    expect(seatRenameConfigConflicts(session, { home, settings })).toEqual([
      "agents.operator_session: rig config reset agents.operator_session",
    ]);
  });

  it.each(["agents.advisor_session", "workspace.operator_seat_name", "acp.to", "stream.intake", "policies.idle_gate_qitem.opt_in_sessions"] as const)(
    "names the explicit host reference %s without rewriting it", key => {
      const value = key === "policies.idle_gate_qitem.opt_in_sessions" ? `dev-peer@demo, ${session}, dev-maker@demo-extra` : session;
      settings.set(key, value);
      const conflicts = seatRenameConfigConflicts(session, { home, settings });
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toContain(key);
      expect(settings.resolveOne(key).value).toBe(value);
    });

  it("does not confuse another idle-gate seat's prefix with this seat", () => {
    settings.set("policies.idle_gate_qitem.opt_in_sessions", "dev-maker@demo-extra, dev-peer@demo");
    expect(seatRenameConfigConflicts(session, { home, settings })).toEqual([]);
  });

  it("names an idle-gate environment override even above a different saved list", () => {
    settings.set("policies.idle_gate_qitem.opt_in_sessions", "dev-peer@demo");
    vi.stubEnv("OPENRIG_POLICIES_IDLE_GATE_QITEM_OPT_IN_SESSIONS", `dev-peer@demo, ${session}`);
    expect(seatRenameConfigConflicts(session, { home, settings })).toEqual([
      "OPENRIG_POLICIES_IDLE_GATE_QITEM_OPT_IN_SESSIONS: remove this seat from the environment override in the daemon launch",
    ]);
  });

  it("requires moving the default advisor chat target before renaming its fixed-name seat", () => {
    expect(seatRenameConfigConflicts("advisor-lead@kernel", { home, settings })).toEqual([
      "agents.advisor_session: rig config set agents.advisor_session <another-seat> before renaming",
    ]);
  });

  it("refuses the stream's default kernel logical selector when renaming that seat", () => {
    expect(seatRenameConfigConflicts("queue-worker@kernel", { home, settings })).toEqual([
      "stream.intake: rig config set stream.intake <another-seat> (or off) before renaming",
    ]);
  });

  it("leaves other seats, rig-wide maps and authored labels alone", () => {
    settings.set("agents.operator_session", "dev-peer@demo");
    saveConfig({ ...DEFAULT_CONFIG, sourceLabel: session, channelMap: [{ match: "demo", channel: "C1" }] }, home);
    expect(seatRenameConfigConflicts(session, { home, settings })).toEqual([]);
  });

  it("requires choosing another host receiver before renaming the implicit kernel operator", () => {
    expect(seatRenameConfigConflicts("operator-agent@kernel", { home, settings })).toEqual([
      "built-in kernel receiving agent: rig config set agents.operator_session <another-seat> before renaming",
    ]);
    settings.set("agents.operator_session", "dev-peer@demo");
    expect(seatRenameConfigConflicts("operator-agent@kernel", { home, settings })).toEqual([]);
  });

  it("refuses unreadable configuration instead of treating malformed Slack JSON as no binding", () => {
    writeFileSync(configPathFor(home), "{broken");
    expect(() => seatRenameConfigConflicts(session, { home, settings })).toThrow(/Cannot inspect Slack settings/);
  });
});
