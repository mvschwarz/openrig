import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatReaperService } from "../src/domain/seat-reaper-service.js";
import type { SeatReaperSettings } from "../src/domain/seat-reaper-settings.js";
import type { StopSeatResult } from "../src/domain/seat-lifecycle-service.js";
import type { ReaperActivity } from "../src/domain/seat-reaper-eligibility.js";
import type { ResumeTokenDeriveResult } from "../src/domain/resume-token-capture.js";

const databases: Database.Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function fixture() {
  const db = new Database(":memory:"); databases.push(db); migrate(db, ALL_MIGRATIONS);
  // The Pi seat's resume token names a session file Pi has written: a real file, since the reaper checks it's there.
  const dir = mkdtempSync(join(tmpdir(), "seat-reaper-")); dirs.push(dir);
  const sessionFile = join(dir, "session.jsonl"); writeFileSync(sessionFile, "");
  db.exec(`INSERT INTO rigs(id,name) VALUES ('r','test');
    INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd) VALUES ('a','r','worker','pi','/fixture');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b','a','worker@test','%1');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('g','a',1,'g1','fresh');`);
  db.prepare(`INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status,resume_token,resume_type)
    VALUES ('s','a','worker@test','running','launched','ready',?,'pi_session_file')`).run(sessionFile);
  let at = 0;
  const settings: SeatReaperSettings = { enabled: true, observe: false, idleThresholdMinutes: 60,
    maxReapsPer24h: 12, onDemandQuietSeconds: 120, protectedRigs: [], optInRigs: ["test"] };
  const state: ReaperActivity = { activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, backgroundWork: null, seq: 1 };
  let workspace: "clean" | "dirty-workspace" | "defer-probe-failed" = "clean";
  const inputBox: { empty: boolean | null } = { empty: true };
  const stops: unknown[] = [];
  const hooks: { duringStop?: () => void } = {};
  const bus = new EventBus(db);
  let result: StopSeatResult = { ok: false, code: "selection_changed", message: "changed" };
  const deps = { db, eventBus: bus, now: () => at, settings: () => settings,
    activity: { getSeatStateBySession: (): ReaperActivity | null => state },
    // The seat's input box reads empty unless a test says otherwise (inputBox.empty = false; null: unreadable).
    guard: { lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => fn(), inputPositivelyEmpty: async () => inputBox.empty === true },
    workspaceProbe: async () => workspace,
    capture: async (): Promise<ResumeTokenDeriveResult> => ({ outcome: "captured", resumeType: "pi_session_file", token: sessionFile }),
    lifecycle: { stopPrecondition: () => ({ contract: "seat-stop.v1" as const, expected: { nodeId: "a", sessionId: "s" } }),
      // Like the checked stop, it runs the caller's recheck at its last step before the effect (duringStop is a turn
      // starting while the stop's liveness probe runs): a refusal there has no effect. The recheck isn't part of what a
      // test compares.
      stopSeat: async (input: unknown) => {
        const { recheck, recheckBeforeEffect, ...rest } = input as { recheck?: () => StopSeatResult | null;
          recheckBeforeEffect?: () => Promise<StopSeatResult | null> };
        stops.push(rest);
        hooks.duringStop?.();
        const refusal = (await recheckBeforeEffect?.()) ?? recheck?.();
        return refusal ? { ...refusal, partialEffect: false, stopPhase: "none" } as StopSeatResult : result;
      } } };
  const service = new SeatReaperService(deps);
  const tick = async (minutes = 1) => { at += minutes * 60_000; await service.tick(); };
  const mature = async () => { await tick(); for (let i = 0; i < 60; i++) await tick(); };
  const events = () => bus.replayAll(0).filter(e => e.type === "seat.reaped");
  return { db, deps, service, settings, state, stops, hooks, tick, mature, events, bus, sessionFile, inputBox,
    workspace: (value: typeof workspace) => { workspace = value; }, result: (value: StopSeatResult) => { result = value; } };
}
