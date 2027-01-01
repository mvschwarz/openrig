// A watchdog reminder uses the queue wake's own receiver rule: a standby seat is resumed for any reminder kind, and a seat
// that isn't running (stopped, crashed while recorded running) or an address nothing can hold gets nothing typed, its cold
// start asked for as a queue wake asks, the occurrence still owed. Before, a reminder typed into tmux and failed
// session_missing, and only a park wake resumed a standby seat.
import { describe, expect, it } from "vitest";
import { makeWatchdogDeliver, remoteSeatOfTarget, type WatchdogDeliverySource } from "../src/domain/watchdog-delivery.js";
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

  // The address split: a target with this host's own suffix, or none, stays local.
  it("a target with this host's own suffix, or none, stays local", () => {
    expect(remoteSeatOfTarget("dev-impl@test@host-a", (h) => h === "host-a")).toBeNull();
    expect(remoteSeatOfTarget("dev-impl@test", () => false)).toBeNull();
    expect(remoteSeatOfTarget("dev-impl@test@host-b", (h) => h === "host-a")).toEqual({ hostId: "host-b", session: "dev-impl@test" });
  });
});
