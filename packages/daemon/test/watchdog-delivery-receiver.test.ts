// A watchdog reminder uses the queue wake's own receiver rule: a standby seat is resumed for any reminder kind, and a seat
// that isn't running (stopped, crashed while recorded running) or an address nothing can hold gets nothing typed, its cold
// start asked for as a queue wake asks, the occurrence still owed. Before, a reminder typed into tmux and failed
// session_missing, and only a park wake resumed a standby seat.
import { describe, expect, it } from "vitest";
import { makeWatchdogDeliver, remoteSeatOfTarget, type RemoteReminderRow, type WatchdogDeliverySource } from "../src/domain/watchdog-delivery.js";
import type { SendResult } from "../src/domain/session-transport.js";

const seat = "dev-impl@test";
const delivered: SendResult = { ok: true, sessionName: seat, sent: true };

describe("a watchdog reminder's receiver", () => {
  it.each(["parked-owner-consumer", "idle-gate-qitem", "periodic-reminder"])("a %s reminder resumes a standby seat, then types", async (policy) => {
    const typed: string[] = [];
    const owedAtResume: boolean[] = [];
    const deliver = makeWatchdogDeliver({
      sessionTransport: { send: async (session: string) => { typed.push(session); return delivered; } },
      wakeStandby: (_target: string, owed: () => boolean) => { owedAtResume.push(owed()); return Promise.resolve(true); },
      // A park wake is owed while its rows are parked.
      resolveParkedRows: () => ["q-1"],
      wakeReceiverFor: () => null,
    } as never);
    const source: WatchdogDeliverySource = { jobId: "j", policy, occurrenceId: "o" };
    const result = await deliver({ targetSession: seat, message: "check your work" }, source);
    expect(owedAtResume).toEqual([true]);
    expect(result).toMatchObject({ status: "ok" });
    expect(typed).toEqual([seat]);
  });

  // An ordinary periodic reminder (no park armed it) is owed as itself: a standby seat is resumed for it with no parked row.
  // A park's timer whose rows have left the park is owed nothing, so it doesn't resume the seat.
  it.each([
    ["an ordinary periodic reminder, with no parked row", false, true],
    ["a park timer whose rows left the park", true, false],
  ] as const)("%s: resumes a standby seat only when owed", async (_what, parkTimer, resumes) => {
    const typed: string[] = [];
    const owedAtResume: boolean[] = [];
    const deliver = makeWatchdogDeliver({
      sessionTransport: { send: async (session: string) => { typed.push(session); return delivered; } },
      // As the real cold starter: no standby resume unless the work is still owed.
      wakeStandby: (_target: string, owed: () => boolean) => { const isOwed = owed(); owedAtResume.push(isOwed); return isOwed ? Promise.resolve(true) : undefined; },
      resolveParkedRows: () => [],
      isParkWakeJob: () => parkTimer,
      wakeReceiverFor: () => null,
    } as never);
    const result = await deliver({ targetSession: seat, message: "check your work" }, { jobId: "j", policy: "periodic-reminder", occurrenceId: "o" });
    expect(owedAtResume).toEqual([resumes]);
    if (resumes) {
      expect(result).toMatchObject({ status: "ok" });
      expect(typed).toEqual([seat]);
    }
  });

  it.each([
    ["stopped", "The seat isn't running, so nothing was typed."],
    ["unroutable", "Nothing can hear this address now, so nothing was typed"],
  ] as const)("a seat whose receiver is %s gets nothing typed, and says why", async (missing, words) => {
    const typed: string[] = [];
    const asked: string[] = [];
    const deliver = makeWatchdogDeliver({
      sessionTransport: { send: async (session: string) => { typed.push(session); return delivered; } },
      wakeReceiverFor: (target: string) => { asked.push(target); return missing; },
    } as never);
    const result = await deliver({ targetSession: seat, message: "check your work" }, { jobId: "j", policy: "periodic-reminder", occurrenceId: "o" });
    expect(asked).toEqual([seat]);
    expect(result).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
    expect((result as { error: string }).error).toContain(words);
    expect(typed).toEqual([]);
  });

  it("a seat with a receiver is typed to as before", async () => {
    const typed: string[] = [];
    const deliver = makeWatchdogDeliver({
      sessionTransport: { send: async (session: string) => { typed.push(session); return delivered; } },
      wakeReceiverFor: () => null,
    } as never);
    expect(await deliver({ targetSession: seat, message: "check" }, { jobId: "j", policy: "periodic-reminder", occurrenceId: "o" })).toMatchObject({ status: "ok" });
    expect(typed).toEqual([seat]);
  });

  // A seat on another installation: the reminder becomes an ordinary row on its host, which wakes the seat with its own
  // receiver; nothing is typed here. The occurrence's id makes a retry the same row there.
  describe("for a seat on another installation", () => {
    const remoteSeat = "dev-impl@test@host-b";
    const setup = (answers: Array<{ ok: true; payload: unknown } | { ok: false; failure: { failureClass: string; outcome?: "indeterminate"; detail: string } }>) => {
      const typed: string[] = [];
      const sent: Array<{ hostId: string; row: RemoteReminderRow }> = [];
      const recorded: unknown[] = [];
      const deliver = makeWatchdogDeliver({
        sessionTransport: { send: async (session: string) => { typed.push(session); return delivered; } },
        wakeReceiverFor: () => "unroutable",
        remoteSeatOf: (target: string) => remoteSeatOfTarget(target, (hostId) => hostId === "host-a"),
        forwardReminderRow: async (hostId: string, row: RemoteReminderRow) => { sent.push({ hostId, row }); return answers.shift()!; },
      } as never);
      const run = (target = remoteSeat) => deliver({ targetSession: target, message: "Check the release notes.", recordQueueDelivery: (d: unknown) => recorded.push(d) } as never,
        { jobId: "job-1", policy: "periodic-reminder", occurrenceId: "occ-1" });
      return { typed, sent, recorded, run };
    };

    it("queues one row with its wake on the seat's host, and types nothing here", async () => {
      const f = setup([{ ok: true, payload: { qitemId: "qitem-there", state: "pending" } }]);
      const result = await f.run();
      expect(f.typed).toEqual([]);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]!.hostId).toBe("host-b");
      expect(f.sent[0]!.row).toMatchObject({ destinationSession: "dev-impl@test", nudge: true, wakeTrigger: "openrig",
        summary: "Watchdog (periodic-reminder): Check the release notes.", tags: ["watchdog", "watchdog-job:job-1", "policy:periodic-reminder"] });
      expect(result).toMatchObject({ status: "ok", code: "queued_as_row", queuedQitemId: "qitem-there" });
      expect(f.recorded).toEqual([{ code: "queued_as_row", targetSession: "dev-impl@test", queuedQitemId: "qitem-there" }]);
    });

    it("a write whose outcome isn't known says so, and the retry is the same row id", async () => {
      const f = setup([
        { ok: false, failure: { failureClass: "unreachable", outcome: "indeterminate", detail: "timed out" } },
        { ok: true, payload: { qitemId: "qitem-there", state: "pending" } },
      ]);
      const first = await f.run();
      expect(first).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
      expect((first as { error: string }).error).toContain("may have been created");
      expect(await f.run()).toMatchObject({ status: "ok" });
      expect(f.sent[1]!.row.qitemId).toBe(f.sent[0]!.row.qitemId);
      expect(f.typed).toEqual([]);
    });

    it("a refused write says why; a closed row there takes the next id", async () => {
      const refused = setup([{ ok: false, failure: { failureClass: "auth-failed", detail: "HTTP 401" } }]);
      expect((await refused.run() as { error: string }).error).toContain("couldn't be queued on host-b (auth-failed: HTTP 401)");
      const closed = setup([{ ok: true, payload: { qitemId: "x", state: "done" } }, { ok: true, payload: { qitemId: "y", state: "pending" } }]);
      expect(await closed.run()).toMatchObject({ status: "ok", queuedQitemId: "y" });
      expect(closed.sent[1]!.row.qitemId).toBe(`${closed.sent[0]!.row.qitemId}-2`);
    });

    it("a target with this host's own suffix, or none, stays local", async () => {
      expect(remoteSeatOfTarget("dev-impl@test@host-a", (h) => h === "host-a")).toBeNull();
      expect(remoteSeatOfTarget("dev-impl@test", () => false)).toBeNull();
      expect(remoteSeatOfTarget("dev-impl@test@host-b", (h) => h === "host-a")).toEqual({ hostId: "host-b", session: "dev-impl@test" });
    });
  });
});
