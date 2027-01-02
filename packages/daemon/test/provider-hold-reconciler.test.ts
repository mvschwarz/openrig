import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { ProviderHoldsStore } from "../src/domain/wake-records.js";
import { ProviderHoldReconciler } from "../src/domain/provider-hold-reconciler.js";
import type { AgentActivity, RigEvent } from "../src/domain/types.js";

const seat = { nodeId: "node-1", generation: "gen-1", sessionName: "seat-a@stub" };

function activity(over: Partial<AgentActivity>): AgentActivity {
  return { state: "idle", reason: "x", sampledAt: "2026-05-16T10:00:00.000Z", eventAt: "2026-05-16T10:00:00.000Z",
    runtime: "claude-code", rawEvent: "StopFailure", rawSubtype: null, generation: "gen-1", ...over } as AgentActivity;
}

function event(a: AgentActivity): RigEvent {
  return { type: "agent.activity", rigId: "rig-1", nodeId: seat.nodeId, sessionName: seat.sessionName, runtime: "claude-code", activity: a };
}

describe("ProviderHoldReconciler", () => {
  let db: Database.Database;
  let holds: ProviderHoldsStore;
  let now: Date;
  let reconciler: ProviderHoldReconciler;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    holds = new ProviderHoldsStore(db);
    now = new Date("2026-05-16T10:00:05.000Z");
    reconciler = new ProviderHoldReconciler({ holds, now: () => now, random: () => 0.5 });
  });
  afterEach(() => db.close());

  it("holds a usage limit until its stated reset plus jitter", () => {
    reconciler.onEvent(event(activity({ reason: "usage_limit", rawSubtype: "rate_limit", resetsAt: "2026-05-16T15:00:00.000Z" })));
    expect(holds.open(seat)).toMatchObject([{ kind: "usage_limit", holdUntil: "2026-05-16T15:01:00.000Z", resetStated: true }]);
  });

  it("gives a provider error a next check that doubles while errors repeat, up to an hour", () => {
    const until: string[] = [];
    for (let i = 0; i < 6; i++) {
      const at = new Date(Date.parse("2026-05-16T10:00:00.000Z") + i * 60_000).toISOString();
      now = new Date(Date.parse(at) + 1000);
      reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error", eventAt: at })));
      until.push(holds.open(seat)[0]!.holdUntil);
    }
    const minutes = until.map((u, i) => (Date.parse(u) - Date.parse("2026-05-16T10:00:00.000Z") - i * 60_000) / 60_000);
    expect(minutes).toEqual([5, 10, 20, 40, 60, 60]);
  });

  it("holds a signed-out seat on a next check, never open-ended", () => {
    reconciler.onEvent(event(activity({ reason: "provider_auth_error", rawSubtype: "authentication_failed" })));
    expect(holds.open(seat)).toMatchObject([{ kind: "signed_out", holdUntil: "2026-05-16T10:15:00.000Z", resetStated: false }]);
  });

  it("ends a seat's holds when it runs again, and a Codex clear ends only the limit", () => {
    reconciler.onEvent(event(activity({ reason: "usage_limit", runtime: "codex", rawEvent: "at_limit", resetsAt: null })));
    reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error" })));
    reconciler.onEvent(event(activity({ reason: "usage_limit_cleared", state: "unknown", rawEvent: "Notification", rawSubtype: "usage_limit_cleared" })));
    expect(holds.open(seat).map((h) => h.kind)).toEqual(["provider_error"]);
    reconciler.onEvent(event(activity({ reason: "running", state: "running", rawEvent: "PreToolUse" })));
    expect(holds.open(seat)).toEqual([]);
  });

  it("keeps a hold through the prompt of the wake that re-checks it, so the backoff grows (S5)", () => {
    const t = (iso: string) => new Date(iso);
    now = t("2026-05-16T10:00:01.000Z");
    reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error", eventAt: "2026-05-16T10:00:00.000Z" })));
    expect(holds.open(seat)[0]!.holdUntil).toBe("2026-05-16T10:05:00.000Z");
    // The hold ends; a wake starts a turn (its prompt is submitted) and the provider fails it again.
    now = t("2026-05-16T10:05:31.000Z");
    reconciler.onEvent(event(activity({ reason: "running", state: "running", rawEvent: "UserPromptSubmit", eventAt: "2026-05-16T10:05:30.000Z" })));
    expect(holds.open(seat).map((h) => h.kind)).toEqual(["provider_error"]);
    now = t("2026-05-16T10:05:41.000Z");
    reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error", eventAt: "2026-05-16T10:05:40.000Z" })));
    expect(holds.open(seat)).toMatchObject([{ kind: "provider_error", holdUntil: "2026-05-16T10:15:40.000Z", checks: 1 }]);
    // A turn that goes on (a tool call) is recovery.
    reconciler.onEvent(event(activity({ reason: "running", state: "running", rawEvent: "PreToolUse", eventAt: "2026-05-16T10:05:50.000Z" })));
    expect(holds.open(seat)).toEqual([]);
  });

  it("starts the backoff again for a stop long after the last hold ended (S5)", () => {
    now = new Date("2026-05-16T10:00:01.000Z");
    reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error", eventAt: "2026-05-16T10:00:00.000Z" })));
    now = new Date("2026-05-16T10:06:01.000Z");
    reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error", eventAt: "2026-05-16T10:06:00.000Z" })));
    expect(holds.open(seat)).toMatchObject([{ holdUntil: "2026-05-16T10:16:00.000Z", checks: 1 }]);
    // Weeks later, with no recovery seen in between: a new episode, on the first step again.
    now = new Date("2026-06-02T09:00:01.000Z");
    reconciler.onEvent(event(activity({ reason: "provider_error", rawSubtype: "server_error", eventAt: "2026-06-02T09:00:00.000Z" })));
    expect(holds.open(seat)).toMatchObject([{ holdUntil: "2026-06-02T09:05:00.000Z", checks: 0 }]);
  });

  it("creates nothing from an unreadable or stale report, or from an unrelated event", () => {
    reconciler.onEvent(event(activity({ reason: "provider_error", eventAt: "not a time", sampledAt: "nor this" })));
    reconciler.onEvent(event(activity({ reason: "provider_error", eventAt: "2026-05-16T08:00:00.000Z" })));
    reconciler.onEvent(event(activity({ reason: "permission_request", state: "needs_input" })));
    reconciler.onEvent({ type: "view.changed", viewName: "x", cause: "test" } as RigEvent);
    expect(holds.open(seat)).toEqual([]);
  });
});
