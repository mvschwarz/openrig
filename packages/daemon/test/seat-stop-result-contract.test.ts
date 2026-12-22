import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const closes: Array<() => void> = [];
afterEach(() => { closes.splice(0).forEach(close => close()); vi.restoreAllMocks(); });

// Public answers verified against merge base 7610baf04 for plain and checked stops.
// killSession's guard forwards open error codes, so include an unknown future code too.
const results = [
  "ok", "unknown", "session_not_found", "duplicate_session", "selection_changed", "guard_target_changed", "guard_target_unknown",
  "seat_target_unproven", "guard_unavailable", "delivery_in_progress", "typing_guard_enabled", "guard_lease_required",
  "draft_aware_lifecycle", "draft_input_changed", "draft_input_unknown", "draft_input_busy", "invalid_typing_guard",
  "guard_reason_required", "typing_guard_unavailable", "guard_operation_in_progress", "future_target_refusal",
] as const;

for (const mode of ["plain", "checked", "scoped", "checked-scoped"] as const) describe(`seat stop result contract ${mode}`, () => {
  for (const phase of ["none", "detach_attempted", "kill_attempted"] as const) it.each(results)(`%s at ${phase}`, async code => {
    const checked = mode === "checked" || mode === "checked-scoped";
    const scoped = mode === "scoped" || mode === "checked-scoped";
    const db = createAllMigrationsTestDb(); closes.push(() => db.close());
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const rig = rigRepo.createRig("stop-contract"), node = rigRepo.addNode(rig.id, "worker", { runtime: "stub" });
    const session = sessionRegistry.registerSession(node.id, "worker@stop-contract");
    sessionRegistry.updateStatus(session.id, "running"); sessionRegistry.updateStartupStatus(session.id, "ready");
    sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: session.sessionName, tmuxPane: "%1" });
    const tmuxAdapter = new TmuxAdapter(async () => "");
    vi.spyOn(tmuxAdapter, "probeSession").mockResolvedValue({ state: "present" });
    vi.spyOn(tmuxAdapter, "killSession").mockImplementation(async (_name, before): Promise<TmuxResult> => {
      await before?.();
      return code === "ok" ? { ok: true } : { ok: false, code, stopPhase: phase, message: "contract fixture" };
    });
    if (scoped) vi.spyOn(tmuxAdapter, "captureSeatScope").mockResolvedValue({ state: "not_scoped", message: "unscoped fixture" });
    const guard = new SeatDeliveryGuard(db, target => resolveGuardTarget(db, target));
    guard.recoverActivation(); tmuxAdapter.deliveryGuard = guard;
    const seat = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter });
    const selected = seat.stopPrecondition(session.sessionName);
    if (!("expected" in selected)) throw new Error(JSON.stringify(selected));
    const result = await seat.stopSeat({ seatRef: session.sessionName, reason: "contract",
      ...(checked ? { expected: selected.expected } : {}), ...(scoped ? { stopScopes: true } : {}) });
    const publicCode = code === "ok" || (!checked && code === "session_not_found") ? null
      : !checked ? "tmux_probe_failed"
      : ["selection_changed", "guard_target_changed", "guard_target_unknown"].includes(code) ? "selection_changed"
      : phase !== "none" || code === "session_not_found" ? "stop_uncertain" : "tmux_probe_failed";
    expect(result.ok).toBe(publicCode === null);
    if (!result.ok) expect(result.code).toBe(publicCode);
    const row = db.prepare("SELECT intentionally_stopped, stop_attempt FROM sessions WHERE id=?").get(session.id) as
      { intentionally_stopped: number; stop_attempt: string | null };
    const pending = code !== "ok" && ((phase !== "none" && (checked || code !== "session_not_found")) || (checked && code === "session_not_found"));
    expect(row.intentionally_stopped).toBe(code === "ok" || pending ? 1 : 0);
    expect(row.stop_attempt !== null).toBe(pending);
    if (scoped) expect(result).toHaveProperty("scopeStop.state", "not_scoped");
  });
});
