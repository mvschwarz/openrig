// #99: a lead reading rig ps or seat status sees that a seat is held at its usage limit and when it resets, from the limit
// the activity oracle already holds, and a held seat is never shown as busy: not by a hook gone stale, an idle prompt or a
// redraw lifted by terminal motion. The raw terminal facts stay as they are.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { attachTerminalActivityAndWork, getNodeInventory } from "../src/domain/node-inventory.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { heldUsageLimitOf, activityUnderUsageLimit } from "../src/domain/held-usage-limit.js";
import type { AgentActivity } from "../src/domain/types.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";

const NOW = new Date("2026-12-30T18:00:00.000Z");
const LIMIT = { rung: "lifecycle-hooks", observedAt: "2026-12-30T17:00:00.000Z", resetsAt: "2026-12-30T19:00:00.000Z" };

function seatWith(db: Database.Database, rig: string, usageLimit: typeof LIMIT | null, active = true) {
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rig, rig);
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, 'dev', 'claude-code')").run(`n-${rig}`, rig);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)")
    .run(`s-${rig}`, `n-${rig}`, `dev@${rig}`, "2026-12-30 16:00:00");
  return {
    getSeatActivity: () => ({ paneId: "%1", isActiveWithinWindow: active, silenceWindowSeconds: 3,
      lastObservedAt: NOW.toISOString(), lastActivityAt: NOW.toISOString() }),
    getSeatStateBySession: () => ({ activity: "unknown", needsInput: { count: 0, reason: null }, decidedBy: usageLimit ? "lifecycle-hooks" : null,
      seq: 3, lastSwap: null, ...(usageLimit ? { usageLimit } : {}) }),
  };
}
const motion: AgentActivity = { state: "running", reason: "window_activity_motion", evidenceSource: "terminal_activity",
  sampledAt: NOW.toISOString(), evidence: NOW.toISOString(), runtime: "claude-code" };

describe("a seat held at its usage limit (#99)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("the reader says where the stated reset stands: ahead, passed (recovery unconfirmed), or not stated", () => {
    expect(heldUsageLimitOf({ usageLimit: LIMIT }, NOW)).toEqual({ ...LIMIT, reset: "pending" });
    expect(heldUsageLimitOf({ usageLimit: LIMIT }, new Date("2026-12-30T19:00:01Z"))!.reset).toBe("passed");
    expect(heldUsageLimitOf({ usageLimit: { ...LIMIT, resetsAt: null } }, NOW)!.reset).toBe("unknown");
    expect(heldUsageLimitOf({ usageLimit: { ...LIMIT, resetsAt: "next Tuesday" } }, NOW)!.reset).toBe("unknown");
    expect(heldUsageLimitOf({}, NOW)).toBeNull();
    expect(heldUsageLimitOf(null, NOW)).toBeNull();
  });

  it("the inventory serves the limit and its reset, and a redraw lifted to running gives way to it; the raw terminal facts stay", () => {
    const seat = seatWith(db, "r1", LIMIT);
    const [entry] = attachTerminalActivityAndWork(getNodeInventory(db, "r1").map((e) => ({ ...e, agentActivity: motion })),
      { db, seatActivity: seat as never, now: NOW });
    expect(entry!.activityState!.usageLimit).toEqual({ ...LIMIT, reset: "pending" });
    expect(entry!.agentActivity).toMatchObject({ state: "unknown", reason: "usage_limit", evidenceSource: "runtime_hook",
      rawEvent: "StopFailure", rawSubtype: "rate_limit", resetsAt: LIMIT.resetsAt, sampledAt: LIMIT.observedAt, stale: false });
    expect(entry!.terminalActive).toBe(true);
    expect(entry!.lastActivityAt).toBe(NOW.toISOString());
    expect(entry!.needsAttention).toBe(false);
  });

  it.each([
    ["a hook gone stale after five minutes", { state: "unknown", reason: "stale_runtime_hook", evidenceSource: "runtime_hook", stale: true }],
    ["the pane's idle prompt", { state: "idle", reason: "idle_prompt", evidenceSource: "pane_heuristic" }],
    ["no reading at all", null],
  ] as const)("%s reads as the held limit, not at rest or unknown without a reason", (_name, reading) => {
    const seat = seatWith(db, "r2", LIMIT, false);
    const served = reading ? { sampledAt: NOW.toISOString(), evidence: null, ...reading } as AgentActivity : null;
    const [entry] = attachTerminalActivityAndWork(getNodeInventory(db, "r2").map((e) => ({ ...e, agentActivity: served })),
      { db, seatActivity: seat as never, now: NOW });
    expect(entry!.agentActivity).toMatchObject({ state: "unknown", reason: "usage_limit", resetsAt: LIMIT.resetsAt });
  });

  it("a pending question the oracle counts stays shown over the limit; a seat with no held limit is served as before", () => {
    const question: AgentActivity = { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook",
      sampledAt: NOW.toISOString(), evidence: null };
    const held = heldUsageLimitOf({ usageLimit: LIMIT }, NOW)!;
    expect(activityUnderUsageLimit(question, held, "claude-code", true)).toBe(question);
    expect(activityUnderUsageLimit(undefined, held)).toBeUndefined();
    const seat = seatWith(db, "r3", null);
    const [entry] = attachTerminalActivityAndWork(getNodeInventory(db, "r3").map((e) => ({ ...e, agentActivity: motion })),
      { db, seatActivity: seat as never, now: NOW });
    expect(entry!.agentActivity).toBe(motion);
    expect(entry!.activityState!.usageLimit).toBeUndefined();
  });

  // Seen natively after a daemon restart: Claude's own limit menu ("What do you want to do? 1. Stop and wait…") reads from
  // the pane as a selection prompt. The oracle, holding the limit, counts no question there, so the menu is the limit's,
  // not a person's: the seat reads as the limit and needs no one. A question the oracle does count stays shown.
  it("the limit's own menu, read from the pane as a selection prompt, is the limit, not a question for a person", () => {
    const seat = seatWith(db, "r7", LIMIT, false);
    const menu = { state: "needs_input", reason: "selection_prompt", evidenceSource: "pane_heuristic", sampledAt: NOW.toISOString(), evidence: null } as AgentActivity;
    const [entry] = attachTerminalActivityAndWork(getNodeInventory(db, "r7").map((e) => ({ ...e, agentActivity: menu })),
      { db, seatActivity: seat as never, now: NOW });
    expect(entry!.agentActivity).toMatchObject({ state: "unknown", reason: "usage_limit" });
    expect(entry!.needsAttention).toBe(false);
  });

  it("a stated reset that passed with no newer turn reads passed, never working", () => {
    const seat = seatWith(db, "r4", LIMIT);
    const later = new Date("2026-12-30T20:00:00Z");
    const [entry] = attachTerminalActivityAndWork(getNodeInventory(db, "r4").map((e) => ({ ...e, agentActivity: motion })),
      { db, seatActivity: seat as never, now: later });
    expect(entry!.activityState!.usageLimit!.reset).toBe("passed");
    expect(entry!.agentActivity!.state).toBe("unknown");
  });

  it("rig ps keeps activeCount as terminal output and says how many of those seats are held at their limit", () => {
    const seat = seatWith(db, "r5", LIMIT, true);
    const [rig] = new PsProjectionService({ db, seatActivity: seat as never }).getEntries();
    expect(rig).toMatchObject({ activeCount: 1, usageLimitCount: 1, activeAtUsageLimitCount: 1 });
    const db2 = createFullTestDb();
    try {
      const free = seatWith(db2, "r6", null, true);
      expect(new PsProjectionService({ db: db2, seatActivity: free as never }).getEntries()[0])
        .toMatchObject({ activeCount: 1, usageLimitCount: 0, activeAtUsageLimitCount: 0 });
    } finally { db2.close(); }
  });

  // The rig's attention total reads the same: the limit's own menu, which the pane shows as a selection prompt, isn't a
  // person's question while the oracle holds the limit and counts none. One the oracle counts is.
  it.each([[0, 0], [1, 1]] as const)("rig ps counts no attention for the limit's own menu (oracle questions: %i, attention: %i)", (questions, expected) => {
    const base = seatWith(db, `r8-${questions}`, LIMIT, false);
    const seatActivity = { ...base, getSeatStateBySession: () => ({ ...base.getSeatStateBySession(),
      needsInput: { count: questions, reason: questions ? "permission_prompt" : null } }) };
    const structuralActivity = { getStructuralActivity: () => ({ state: "attention", reason: "selection_prompt",
      evidence: "❯ 1. Stop and wait for limit to reset", observedAt: NOW.toISOString() }) };
    const agentActivity = { getLatestForNode: () => null };
    const [rig] = new PsProjectionService({ db, seatActivity: seatActivity as never, structuralActivity: structuralActivity as never,
      agentActivity: agentActivity as never }).getEntries();
    expect(rig!.attentionCount).toBe(expected);
  });

  // A sign-in or billing failure newer than the held limit is the seat's state: the rig total counts its attention, as the
  // row does. The limit's own reset won't fix it.
  it("rig ps counts a sign-in failure newer than the held limit as attention", () => {
    const base = seatWith(db, "r9", LIMIT, false);
    const failure = { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: "2026-12-30T17:30:00.000Z",
      eventAt: "2026-12-30T17:30:00.000Z", evidence: "authentication_failed", rawEvent: "StopFailure", rawSubtype: "authentication_failed",
      runtime: "claude-code", stale: false, fallback: false };
    const agentActivity = { getLatestForNode: () => failure };
    const [rig] = new PsProjectionService({ db, seatActivity: base as never, agentActivity: agentActivity as never,
      structuralActivity: { getStructuralActivity: () => null } as never }).getEntries();
    expect(rig!.attentionCount).toBe(1);
  });

  // A confirmed-stopped executor (its pane exited) gets no held-limit attention: the limit's retained sign-in failure isn't
  // reattached to it. Its rig total is what the same stopped seat counts with no limit held; nothing else is suppressed.
  it("rig ps doesn't reattach a held limit's sign-in failure to a confirmed-stopped executor", () => {
    const failure = { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: "2026-12-30T17:30:00.000Z",
      eventAt: "2026-12-30T17:30:00.000Z", evidence: "authentication_failed", rawEvent: "StopFailure", rawSubtype: "authentication_failed",
      runtime: "claude-code", stale: false, fallback: false };
    const attention = (rig: string, limit: typeof LIMIT | null) => {
      const base = seatWith(db, rig, limit, false);
      db.prepare("UPDATE sessions SET status = 'stopped' WHERE id = ?").run(`s-${rig}`);
      new SeatIdentityStore(db).upsert({ nodeId: `n-${rig}`, sessionName: `dev@${rig}`, verdict: "mismatch", reason: "session_missing",
        evidenceSource: "tmux_session", evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null },
        observedAt: "2026-12-30T17:40:00.000Z" } as never);
      const rows = new PsProjectionService({ db, seatActivity: base as never,
        agentActivity: { getLatestForNode: () => failure, latestUnsupersededProviderFailure: () => failure } as never,
        structuralActivity: { getStructuralActivity: () => null } as never }).getEntries();
      return rows.find((r) => r.name === rig)!.attentionCount;
    };
    // A quietly stopped seat (its session stopped and confirmed missing) needs no attention with no limit held, and none with one.
    expect(attention("r12", null)).toBe(0);
    expect(attention("r11", LIMIT)).toBe(0);
  });

  // An agent that exited to its shell isn't at its limit any more: the row shows no limit for it, and the rig totals agree.
  it("rig ps doesn't count an agent that exited to its shell as held at its limit", () => {
    const base = seatWith(db, "r10", LIMIT, true);
    new SeatIdentityStore(db).upsert({ nodeId: "n-r10", sessionName: "dev@r10", verdict: "mismatch", reason: "agent_exited_to_shell",
      evidenceSource: "tmux_session", evidence: { registeredPane: null, observedPid: null, observedCommand: "zsh", matchedLayer: null },
      observedAt: "2026-12-30T17:30:00.000Z" } as never);
    const inventory = getNodeInventory(db, "r10");
    const exited = inventory[0]!.agentLiveness?.state === "exited";
    const [rig] = new PsProjectionService({ db, seatActivity: base as never }).getEntries();
    if (exited) expect(rig).toMatchObject({ usageLimitCount: 0, activeAtUsageLimitCount: 0 });
    expect(exited).toBe(true);
  });
});
