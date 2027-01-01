import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { decideWake, type WakeRequest } from "../src/domain/wake-decision.js";
import { ProviderHoldsStore, WakeAttemptsStore, wakeDecisionReader } from "../src/domain/wake-records.js";

const t = (iso: string) => new Date(iso);
const seat = { nodeId: "node-1", generation: "gen-1", sessionName: "seat-a@stub" };

function request(over: Partial<WakeRequest> = {}): WakeRequest {
  return { seat, decider: "queue", kind: "work-wake", subject: "q-1", evidenceKey: "created", now: t("2026-05-16T10:00:00Z"), ...over };
}

describe("wake records", () => {
  let db: Database.Database;
  let attempts: WakeAttemptsStore;
  let holds: ProviderHoldsStore;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    attempts = new WakeAttemptsStore(db);
    holds = new ProviderHoldsStore(db);
  });
  afterEach(() => db.close());

  const reader = () => wakeDecisionReader({ drainHolds: () => false, holds, attempts });

  it("records a decision, then its receipt once, and the decision reads it back as the prior attempt", () => {
    const first = decideWake(request(), reader());
    const id = attempts.record({ request: request(), decision: first, enforced: false, route: "typed" });
    expect(attempts.latest(first.attemptKey)).toEqual({ attemptId: id, verdict: "deliver", fact: null, enforced: false });
    attempts.complete(id, { fact: "accepted", reporter: "openrig-observed", renderVerified: true, outboxId: "ob-1" }, t("2026-05-16T10:00:01Z"));
    attempts.complete(id, { fact: "not-delivered", reporter: "openrig-observed" }, t("2026-05-16T10:00:02Z"));
    const row = db.prepare("SELECT fact, render_verified, outbox_id, policy_version, enforced FROM wake_attempts WHERE attempt_id = ?").get(id);
    expect(row).toEqual({ fact: "accepted", render_verified: 1, outbox_id: "ob-1", policy_version: "wake-decision.v1", enforced: 0 });
    expect(decideWake(request({ now: t("2026-05-16T10:05:00Z") }), reader()).verdict.verdict).toBe("skip");
  });

  it("holds a seat until its dated provider hold, for that occupant only, and clears on positive evidence", () => {
    const holdId = holds.hold({ seat, kind: "usage_limit", source: "claude-hook", observedAt: t("2026-05-16T09:59:00Z"),
      holdUntil: t("2026-05-16T15:00:30Z"), resetStated: true }, t("2026-05-16T09:59:01Z"));
    expect(decideWake(request(), reader()).verdict).toEqual({ verdict: "hold", reason: "usage_limit", holdId, until: "2026-05-16T15:00:30.000Z" });
    expect(holds.active({ ...seat, generation: "gen-2" }, t("2026-05-16T10:00:00Z"))).toBeNull();
    expect(holds.active(seat, t("2026-05-16T15:00:31Z"))).toBeNull();
    expect(holds.clear("node-1", "working-again", t("2026-05-16T11:00:00Z"))).toBe(1);
    expect(decideWake(request(), reader()).verdict.verdict).toBe("deliver");
  });

  it("shows the network the hold in force, the one the decision reads: its kind, date, since when, and whether the provider stated the date", () => {
    expect(holds.shown(seat, t("2026-05-16T10:00:00Z"))).toBeNull();
    holds.hold({ seat, kind: "signed_out", source: "codex-banner", observedAt: t("2026-05-16T09:58:00Z"),
      holdUntil: t("2026-05-16T10:30:00Z"), resetStated: false }, t("2026-05-16T09:58:01Z"));
    holds.hold({ seat, kind: "usage_limit", source: "claude-hook", observedAt: t("2026-05-16T09:59:00Z"),
      holdUntil: t("2026-05-16T15:00:30Z"), resetStated: true }, t("2026-05-16T09:59:01Z"));
    // Two kinds open: the one that lasts longest, as active() picks.
    expect(holds.shown(seat, t("2026-05-16T10:00:00Z"))).toEqual({ kind: "usage_limit", until: "2026-05-16T15:00:30.000Z",
      since: "2026-05-16T09:59:01.000Z", resetStated: true });
    // Another occupant, or past its date: no hold shown.
    expect(holds.shown({ ...seat, generation: "gen-2" }, t("2026-05-16T10:00:00Z"))).toBeNull();
    expect(holds.shown(seat, t("2026-05-16T15:00:31Z"))).toBeNull();
  });

  it("re-dates a hold only on newer evidence; an older observation never extends it", () => {
    const evidence = { seat, kind: "provider_error" as const, source: "claude-hook", resetStated: false };
    const id = holds.hold({ ...evidence, observedAt: t("2026-05-16T10:00:00Z"), holdUntil: t("2026-05-16T10:05:00Z") }, t("2026-05-16T10:00:00Z"));
    expect(holds.hold({ ...evidence, observedAt: t("2026-05-16T09:00:00Z"), holdUntil: t("2026-05-16T12:00:00Z") }, t("2026-05-16T10:01:00Z"))).toBeNull();
    expect(holds.hold({ ...evidence, observedAt: t("2026-05-16T10:06:00Z"), holdUntil: t("2026-05-16T10:16:00Z") }, t("2026-05-16T10:06:00Z"))).toBe(id);
    expect(holds.open(seat)).toMatchObject([{ holdId: id, holdUntil: "2026-05-16T10:16:00.000Z", checks: 1 }]);
  });

  it("replaces a hold left by an earlier occupant", () => {
    const evidence = { kind: "signed_out" as const, source: "claude-hook", resetStated: false };
    const old = holds.hold({ ...evidence, seat, observedAt: t("2026-05-16T10:00:00Z"), holdUntil: t("2026-05-16T10:15:00Z") }, t("2026-05-16T10:00:00Z"));
    const next = holds.hold({ ...evidence, seat: { ...seat, generation: "gen-2" }, observedAt: t("2026-05-16T10:01:00Z"),
      holdUntil: t("2026-05-16T10:16:00Z") }, t("2026-05-16T10:01:00Z"));
    expect(next).not.toBe(old);
    expect(db.prepare("SELECT cleared_by FROM seat_provider_holds WHERE hold_id = ?").get(old)).toEqual({ cleared_by: "occupant-changed" });
  });

  it("prunes old attempts and cleared holds, never an open hold", () => {
    attempts.record({ request: request({ now: t("2026-04-01T00:00:00Z") }), decision: decideWake(request(), reader()), enforced: false });
    holds.hold({ seat, kind: "billing", source: "claude-hook", observedAt: t("2026-04-01T00:00:00Z"), holdUntil: t("2026-04-01T01:00:00Z"),
      resetStated: false }, t("2026-04-01T00:00:00Z"));
    expect(holds.prune("2026-05-01T00:00:00Z", 100)).toBe(0);
    // The only attempt at that wake has no receipt: it stays, so the wake isn't resent blindly once it's gone.
    expect(attempts.prune("2026-05-01T00:00:00Z", 100)).toBe(0);
    const later = attempts.record({ request: request({ now: t("2026-04-02T00:00:00Z") }), decision: decideWake(request(), reader()), enforced: false });
    attempts.complete(later, { fact: "accepted", reporter: "openrig-observed" }, t("2026-04-02T00:00:01Z"));
    expect(attempts.prune("2026-05-01T00:00:00Z", 100)).toBe(2);
    holds.clear("node-1", "working-again", t("2026-04-02T00:00:00Z"));
    expect(holds.prune("2026-05-01T00:00:00Z", 100)).toBe(1);
  });

  it("drops deferred records whose connection closed before their turn, without throwing", () => {
    const own = cloneAllMigrationsTestDb();
    const deferred = new WakeAttemptsStore(own, { deferWrites: true });
    deferred.record({ request: request(), decision: decideWake(request(), reader()), enforced: false, route: "typed" });
    own.close();
    expect(() => deferred.flush()).not.toThrow();
  });
});
