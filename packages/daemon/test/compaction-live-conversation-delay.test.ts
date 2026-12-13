// #4839: an opt-in maximum delay for a new automatic preparation while the seat is in a live conversation with a person
// or the operator agent. One fixed delay, counted from when compaction first became due; a later message doesn't renew
// it. At expiry the preparation and its input checks run as always. Manual compaction and work already under way are
// unchanged.

import { describe, it, expect, afterEach, vi } from "vitest";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { ClaudeCompactionPolicy, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

const MINUTE = 60_000;
const SEAT = { sessionName: "claude-seat@rig", runtime: "claude-code", sessionId: "conversation-A" };

function policy(liveConversationMaxDelayMinutes?: number): ClaudeCompactionPolicy {
  return {
    enabled: true,
    thresholdPercent: 80,
    preCompactInstruction: "Write the restore map.",
    compactInstruction: "",
    messageInline: "",
    messageFilePath: "",
    postRestoreAuditInstruction: "Audit the restore.",
    ...(liveConversationMaxDelayMinutes === undefined ? {} : { liveConversationMaxDelayMinutes }),
  };
}

/** A seat that completes its map when asked, reads idle, and a clock the test moves. `restart()` replaces the enforcer with
 *  a new daemon's, on the same instance home, clock and seat. */
function harness(opts: { maxDelayMinutes?: number; lastMessageAt?: () => number | null }) {
  let t = 1_700_000_000_000;
  let occupant: string | null = "fixture-generation";
  let restarts = 0;
  const home = mkdtempSync(join(tmpdir(), "compaction-live-conversation-")); homes.push(home);
  const texts: string[] = [];
  const send = vi.fn(async (_session: string, text: string) => {
    texts.push(text);
    const marker = text.match(/<!-- openrig-compaction-complete .*? -->/)?.[0];
    const target = text.match(/Write this attempt's complete restore map to ("(?:[^"\\]|\\.)*")/);
    if (marker && target) {
      const file = JSON.parse(target[1]!); mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "# Completed fixture map\n" + marker + "\n");
    }
    return { ok: true };
  });
  const transport = {
    send,
    waitUntilIdle: async () => ({ ok: true, activity: { state: "idle", reason: "fixture", evidenceSource: "fixture" }, waitedMs: 0, attempts: 1 }),
  } as unknown as SessionTransport;
  const settings = { resolveClaudeCompactionPolicy: vi.fn(() => policy(opts.maxDelayMinutes)) } as unknown as SettingsStore;
  // A person's message: its time as the test gives it.
  const lastMessageAt = vi.fn((_session: string, _sinceMs: number, _occupant: string | null) => {
    const at = opts.lastMessageAt ? opts.lastMessageAt() : null;
    return at === null ? null : { at, sender: "alice@external", route: "outbox_delivery" as const };
  });
  const create = () => new ClaudeCompactionEnforcer(settings, transport, {
    openrigHome: home, manualPrepWaitMs: 50, now: () => t, sleep: async () => {},
    resolveOccupantGeneration: () => occupant, daemonInstance: `fixture-daemon-${restarts}`,
    lastConversationMessageAt: lastMessageAt,
  });
  let enforcer = create();
  return {
    get enforcer() { return enforcer; },
    send, texts, lastMessageAt, home,
    now: () => t,
    advance: (ms: number) => { t += ms; },
    restart: () => { restarts++; enforcer = create(); },
    replaceOccupant: (generation: string | null) => { occupant = generation; },
    recover: () => enforcer.recoverSeat({ sessionName: SEAT.sessionName, runtime: SEAT.runtime }),
    poll: (usedPercentage: number) => enforcer.maybeAutoCompact({ ...SEAT, usedPercentage }),
    preparations: () => texts.filter(text => text.includes("openrig-compaction-complete")).length,
    compacts: () => texts.filter(text => text.startsWith("/compact")).length,
  };
}

describe("live-conversation delay for a new automatic preparation (#4839)", () => {
  it.each([undefined, 0])("off (%s): a message a second ago doesn't hold the preparation, and nobody asks who wrote", async maxDelayMinutes => {
    let at = 0;
    const h = harness({ maxDelayMinutes, lastMessageAt: () => at });
    at = h.now() - 1_000;
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.preparations()).toBe(1);
    expect(h.lastMessageAt).not.toHaveBeenCalled();
  });

  it("on: a recent message from a person or the operator agent holds a new preparation", async () => {
    let at = 0;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    at = h.now() - 30_000;
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
    expect(h.send).not.toHaveBeenCalled();
    // It asks only for messages inside the recent window (5 minutes).
    expect(h.lastMessageAt).toHaveBeenCalledWith(SEAT.sessionName, h.now() - 5 * MINUTE, "fixture-generation");
  });

  it("on: with no recent message (none, or an old one) the preparation starts as always", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    expect(await h.poll(90)).toEqual({ triggered: true });
    const old = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    at = old.now() - 6 * MINUTE;
    expect(await old.poll(90)).toEqual({ triggered: true });
    expect(h.preparations() + old.preparations()).toBe(2);
  });

  it("the conversation going quiet ends the delay before the maximum", async () => {
    let at = 0;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    at = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(5 * MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.preparations()).toBe(1);
  });

  it("messages that keep coming don't renew the delay: the preparation starts at the fixed maximum from when it first became due", async () => {
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => h.now() - 1_000 });
    for (let minute = 0; minute < 20; minute++) {
      expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
      h.advance(MINUTE - 1);
    }
    // 19 min 59.98 s after it first became due: still held.
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(20);
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.preparations()).toBe(1);
  });

  it("at expiry the preparation's own input checks still apply", async () => {
    const h = harness({ maxDelayMinutes: 1, lastMessageAt: () => h.now() });
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    h.send.mockResolvedValueOnce({ ok: false, reason: "draft_input_busy" } as never);
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "send_failed" });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("a drop below the threshold ends the episode; the next time it becomes due counts from then", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() });
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(8 * MINUTE);
    expect(await h.poll(50)).toEqual({ triggered: false, reason: "below_threshold" });
    h.advance(MINUTE);
    // 9 minutes after the first time: a fresh episode, held for its own 10 minutes.
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(9 * MINUTE);
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: true });
  });

  it("an attempt already under way is not held: its /compact follows a recent message", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    expect(await h.poll(90)).toEqual({ triggered: true });
    at = h.now();
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.compacts()).toBe(1);
  });

  it("an owed restore step is not held by a recent message", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    await h.poll(90);
    await h.poll(90);
    expect(h.compacts()).toBe(1);
    at = h.now();
    const before = h.send.mock.calls.length;
    await h.enforcer.drainPendingPostCompactStage({ ...SEAT });
    expect(h.send.mock.calls.length).toBe(before + 1);
  });

  it("an owed restore step is not held when a high usage sample drains it during a recent conversation", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    await h.poll(90);
    await h.poll(90);
    expect(h.compacts()).toBe(1);
    at = h.now();
    const before = h.send.mock.calls.length;
    // The turn boundary, then the restore request, each from a sample still above the threshold.
    expect(await h.poll(95)).toEqual({ triggered: true });
    expect(await h.poll(95)).toEqual({ triggered: true });
    const delivered = h.texts.slice(before);
    expect(delivered.at(-1)).toContain("restoring this Claude session after compaction");
    expect(delivered.some(text => text.includes("openrig-compaction-complete") || text.startsWith("/compact"))).toBe(false);
  });

  it("manual compaction is not held by a recent message", async () => {
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => h.now() });
    const outcome = await h.enforcer.triggerManualCompact({ ...SEAT, usedPercentage: 90 }, { operatorInitiated: true });
    expect(outcome).toEqual({ triggered: true, stage: "compact-sent" });
    expect(h.compacts()).toBe(1);
  });

  it("an unreadable message record doesn't hold the preparation", async () => {
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => { throw new Error("unreadable"); } });
    expect(await h.poll(90)).toEqual({ triggered: true });
  });

  it.each([-1, 1.5, Number.NaN, 61])("an out-of-contract maximum (%s) reads as off", async maxDelayMinutes => {
    const h = harness({ maxDelayMinutes, lastMessageAt: () => h.now() });
    expect(await h.poll(90)).toEqual({ triggered: true });
  });
  it("asks only for the current occupant's messages", async () => {
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => h.now() });
    h.replaceOccupant("occupant-2");
    expect((await h.poll(90)).triggered).toBe(false);
    expect(h.lastMessageAt).toHaveBeenLastCalledWith(SEAT.sessionName, h.now() - 5 * MINUTE, "occupant-2");
  });

  it("a daemon restart keeps the original deadline, through repeated restarts", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() - 1_000 });
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
    for (let restart = 0; restart < 3; restart++) {
      h.advance(3 * MINUTE);
      h.restart();
      expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
    }
    // 9 minutes after it first became due, across three restarts: one minute left.
    h.advance(MINUTE - 1);
    h.restart();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(1);
    h.restart();
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.preparations()).toBe(1);
  });

  it("a message replayed after a restart doesn't extend the original deadline", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => at });
    at = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(9 * MINUTE);
    h.restart();
    // The restarted daemon delivers the message again: it's as recent as can be.
    at = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    at = h.now();
    expect(await h.poll(90)).toEqual({ triggered: true });
  });

  it("after a restart a new occupant at the seat starts its own episode; the old one's time is dropped", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() });
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(9 * MINUTE);
    h.replaceOccupant("occupant-2");
    h.restart();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(9 * MINUTE);
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: true });
  });

  it("after a restart the existing new-episode rules still apply: a drop below the threshold starts the clock again", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() });
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(8 * MINUTE);
    h.restart();
    expect(await h.poll(50)).toEqual({ triggered: false, reason: "below_threshold" });
    h.advance(MINUTE);
    h.restart();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(9 * MINUTE);
    expect((await h.poll(90)).triggered).toBe(false);
  });

  it("the compaction state shows why the preparation waits, the qualifying message and the original deadline", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() - 1_000 });
    const due = h.now();
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toBeNull();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    expect((await h.poll(90)).triggered).toBe(false);
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toEqual({
      reason: "live_conversation_delayed", occupantGeneration: "fixture-generation",
      dueSince: new Date(due).toISOString(), deadlineAt: new Date(due + 10 * MINUTE).toISOString(),
      activity: { route: "outbox_delivery", sender: "alice@external", at: new Date(h.now() - 1_000).toISOString() },
    });
  });

  it("the compaction state shows the expiry, with the same deadline, while the preparation goes ahead", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() - 1_000 });
    const due = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(10 * MINUTE);
    h.restart();
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toEqual({
      reason: "live_conversation_delay_expired", occupantGeneration: "fixture-generation",
      dueSince: new Date(due).toISOString(), deadlineAt: new Date(due + 10 * MINUTE).toISOString(),
      activity: { route: "outbox_delivery", sender: "alice@external", at: new Date(h.now() - 1_000).toISOString() },
    });
    expect(h.enforcer.getPreparationState(SEAT.sessionName)).not.toBeNull();
  });

  it("an occupant that can't be read is neither held nor a new episode: the original deadline stays", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() - 1_000 });
    const due = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(4 * MINUTE);
    h.replaceOccupant(null);
    expect(await h.poll(90)).not.toEqual({ triggered: false, reason: "live_conversation_delayed" });
    h.replaceOccupant("fixture-generation");
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)?.dueSince).toBe(new Date(due).toISOString());
  });

  it("a restart while the occupant can't be read still keeps the original deadline once it can", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => h.now() });
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(8 * MINUTE);
    h.replaceOccupant(null);
    h.restart();
    h.recover();
    h.replaceOccupant("fixture-generation");
    h.advance(MINUTE);
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: true });
  });

  it("after a restart the state shows the delay before any poll, and the expiry keeps a message no longer heard", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => at });
    const due = h.now();
    at = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(9 * MINUTE);
    at = h.now();
    expect((await h.poll(90)).triggered).toBe(false);
    const heard = new Date(at).toISOString();
    h.advance(30_000);
    // A written send is heard in memory only: the restarted daemon doesn't know it.
    at = null;
    h.restart();
    h.recover();
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toEqual({
      reason: "live_conversation_delayed", occupantGeneration: "fixture-generation",
      dueSince: new Date(due).toISOString(), deadlineAt: new Date(due + 10 * MINUTE).toISOString(),
      activity: { route: "outbox_delivery", sender: "alice@external", at: heard },
    });
    h.advance(30_000);
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toMatchObject({
      reason: "live_conversation_delay_expired", deadlineAt: new Date(due + 10 * MINUTE).toISOString(),
      activity: { route: "outbox_delivery", sender: "alice@external", at: heard },
    });
  });

  it("after a restart a message no longer heard still holds the preparation while it is recent, then the delay ends", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    at = h.now();
    const heard = at;
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    // A written send is heard in memory only: the restarted daemon doesn't know it.
    at = null;
    h.restart();
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)?.activity?.at).toBe(new Date(heard).toISOString());
    h.advance(4 * MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.preparations()).toBe(1);
  });

  it("after a restart an older message still heard doesn't replace the newer one the delay was held for", async () => {
    let at: number | null = null;
    const h = harness({ maxDelayMinutes: 20, lastMessageAt: () => at });
    const older = h.now();
    at = older;
    expect((await h.poll(90)).triggered).toBe(false);
    h.advance(MINUTE);
    const newer = h.now();
    at = newer;
    expect((await h.poll(90)).triggered).toBe(false);
    // The restarted daemon hears only the older message (a delivered outbox row), not the newer written send.
    at = older;
    h.restart();
    h.advance(3 * MINUTE + 30_000);
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
    h.advance(MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "live_conversation_delayed" });
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)?.activity?.at).toBe(new Date(newer).toISOString());
    h.advance(30_000);
    expect(await h.poll(90)).toEqual({ triggered: true });
  });

  it("a seat with no qualifying message never reads as delayed or expired", async () => {
    const h = harness({ maxDelayMinutes: 10, lastMessageAt: () => null });
    // The first preparation is never written (its retries included), so it stops and compaction stays due.
    for (let i = 0; i < 3; i++) h.send.mockResolvedValueOnce({ ok: false, sent: false, reason: "session_missing" } as never);
    for (let i = 0; i < 3; i++) expect(await h.poll(90)).toEqual({ triggered: false, reason: "send_failed" });
    expect(await h.poll(90)).toEqual({ triggered: false, reason: "preparation_stopped" });
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toBeNull();
    // At the deadline, past the retry cooldown, a new preparation asks the delay again and goes ahead.
    h.advance(10 * MINUTE);
    expect(await h.poll(90)).toEqual({ triggered: true });
    expect(h.lastMessageAt).toHaveBeenCalledTimes(2);
    expect(h.enforcer.getLiveConversationDelay(SEAT.sessionName)).toBeNull();
  });
});
