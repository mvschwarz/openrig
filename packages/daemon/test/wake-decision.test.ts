import { describe, expect, it } from "vitest";
import {
  decideWake,
  wakeAttemptKey,
  type ActiveProviderHold,
  type PriorAttempt,
  type WakeDecisionReader,
  type WakeRequest,
} from "../src/domain/wake-decision.js";

const now = new Date("2026-05-16T10:00:00.000Z");

function request(over: Partial<WakeRequest> = {}): WakeRequest {
  return {
    seat: { nodeId: "node-1", generation: "gen-1", sessionName: "seat-a@stub" },
    decider: "watchdog:parked-owner-consumer",
    kind: "reminder",
    subject: "job-1",
    evidenceKey: "rows:abc",
    now,
    ...over,
  };
}

function reader(over: { drain?: boolean; hold?: ActiveProviderHold | null;
  prior?: (Omit<PriorAttempt, "enforced"> & { enforced?: boolean }) | null } = {}): WakeDecisionReader {
  return {
    drainHolds: () => over.drain ?? false,
    activeProviderHold: () => over.hold ?? null,
    latestAttempt: () => (over.prior ? { enforced: false, ...over.prior } : null),
  };
}

const hold: ActiveProviderHold = { holdId: "hold-1", kind: "usage_limit", holdUntil: "2026-05-16T15:00:30.000Z" };

describe("decideWake", () => {
  it("delivers an ordinary wake, keyed by decider, subject and evidence", () => {
    const decision = decideWake(request(), reader());
    expect(decision.verdict).toEqual({ verdict: "deliver", reason: "ordinary" });
    expect(decision.attemptKey).toBe(wakeAttemptKey("watchdog:parked-owner-consumer", "node-1", "job-1", "rows:abc"));
    expect(wakeAttemptKey("a", "n", "b", "c")).not.toBe(wakeAttemptKey("a", "n", "b", "d"));
    // The recipient is part of the key: the same wake to another seat is another wake.
    expect(wakeAttemptKey("a", "node-1", "b", "c")).not.toBe(wakeAttemptKey("a", "node-2", "b", "c"));
  });

  it("defers during a rig delivery drain, before anything else", () => {
    expect(decideWake(request(), reader({ drain: true, hold })).verdict).toEqual({ verdict: "defer", reason: "rig-delivery-drain" });
  });

  it("passes a drain for an explicit send, as the routes' drain exemption does (S4)", () => {
    expect(decideWake(request({ explicit: true }), reader({ drain: true })).verdict)
      .toEqual({ verdict: "deliver", reason: "ordinary" });
    expect(decideWake(request({ explicit: true }), reader({ drain: true, hold })).verdict)
      .toEqual({ verdict: "deliver", reason: "explicit-while-held", holdId: "hold-1" });
  });

  it("holds a wake until a dated provider hold ends", () => {
    expect(decideWake(request(), reader({ hold })).verdict)
      .toEqual({ verdict: "hold", reason: "usage_limit", holdId: "hold-1", until: "2026-05-16T15:00:30.000Z" });
  });

  it("never holds an explicit send: it goes, and names the hold", () => {
    expect(decideWake(request({ explicit: true }), reader({ hold })).verdict)
      .toEqual({ verdict: "deliver", reason: "explicit-while-held", holdId: "hold-1" });
  });

  it("delivers on unknown activity, and says so", () => {
    expect(decideWake(request({ activity: "unknown" }), reader()).verdict)
      .toEqual({ verdict: "deliver", reason: "unknown-activity-fail-open" });
  });

  it("doesn't repeat a wake that may have reached the seat on the same evidence", () => {
    for (const fact of ["accepted", "failed-effect-unknown", "unknown", null] as const) {
      const verdict = decideWake(request(), reader({ prior: { attemptId: "a-1", verdict: "deliver", fact } })).verdict;
      expect(verdict, String(fact)).toEqual({ verdict: "skip", reason: "already-delivered-on-this-evidence", priorAttemptId: "a-1" });
    }
  });

  it("considers a wake again only after a positive not-delivered, or a guard that held it and wrote nothing", () => {
    for (const fact of ["not-delivered", "held"] as const) {
      expect(decideWake(request(), reader({ prior: { attemptId: "a-1", verdict: "deliver", fact } })).verdict, fact)
        .toEqual({ verdict: "deliver", reason: "retry-after-not-delivered" });
    }
  });

  it("reads what really happened: a skipped verdict whose path sent anyway still counts as sent", () => {
    expect(decideWake(request(), reader({ prior: { attemptId: "a-1", verdict: "skip", fact: "accepted" } })).verdict.verdict).toBe("skip");
  });

  it("delivers after an enforced hold, deferral or skip, which reached nothing", () => {
    for (const verdict of ["hold", "defer", "skip"] as const) {
      expect(decideWake(request(), reader({ prior: { attemptId: "a-1", verdict, fact: null, enforced: true } })).verdict.verdict).toBe("deliver");
    }
  });

  it("while only recorded, any verdict with no receipt is a send in flight or never learned, so it isn't repeated", () => {
    for (const verdict of ["hold", "defer", "skip"] as const) {
      expect(decideWake(request(), reader({ prior: { attemptId: "a-1", verdict, fact: null, enforced: false } })).verdict.verdict).toBe("skip");
    }
  });

  it("new evidence is a new wake", () => {
    const r = reader({ prior: { attemptId: "a-1", verdict: "deliver", fact: "accepted" } });
    const seen: string[] = [];
    const recording: WakeDecisionReader = { ...r, latestAttempt: (key) => { seen.push(key); return key === wakeAttemptKey("watchdog:parked-owner-consumer", "node-1", "job-1", "rows:abc") ? r.latestAttempt(key) : null; } };
    expect(decideWake(request({ evidenceKey: "rows:def" }), recording).verdict.verdict).toBe("deliver");
    expect(decideWake(request(), recording).verdict.verdict).toBe("skip");
  });
});
