import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import * as lineage from "../src/domain/native-process-lineage.js";

// The exited proof's own reads: in production (no lister injected) it gets none, so verifyPaneEmptyShell takes its strict
// census (hidden pids, the shell's children list); and a stop while the proof runs publishes nothing, whatever it found.
vi.mock("../src/domain/native-process-lineage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/native-process-lineage.js")>();
  return { ...actual, verifyPaneEmptyShell: vi.fn((input: Parameters<typeof actual.verifyPaneEmptyShell>[0]) => actual.verifyPaneEmptyShell(input)) };
});

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.mocked(lineage.verifyPaneEmptyShell).mockClear(); });

function shellSeat(): { db: Database.Database; tmux: Pick<TmuxAdapter, "listSessions" | "getPanePid" | "getPaneCommand"> } {
  const db = createFullTestDb(); dbs.push(db);
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "test-rig");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, ?, ?)").run("n1", "rig-1", "pod.n1", "claude-code", "/tmp");
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, ?, ?)").run("sess-n1", "n1", "s1@rig", "running", "ready");
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, ?, ?, ?)").run("bind-n1", "n1", "tmux", "s1@rig", "%1");
  const tmux = { listSessions: vi.fn(async () => [{ name: "s1@rig" }] as never), getPanePid: vi.fn(async () => 999_999), getPaneCommand: vi.fn(async () => "bash") };
  return { db, tmux };
}

describe("the exited proof's reads and its stop fence", () => {
  it("in production the proof gets no lister, so it takes its strict census", async () => {
    const { db, tmux } = shellSeat();
    await new SeatIdentityReconciler({ db, tmux, now: () => new Date("2026-07-02T12:00:00.000Z") }).reconcileAll();
    const calls = vi.mocked(lineage.verifyPaneEmptyShell).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [input] of calls) expect(input.listProcesses).toBeUndefined();
  });

  it("a stop while the proof runs publishes nothing, even when the proof finds no empty shell", async () => {
    const { db, tmux } = shellSeat();
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses: async () => [], now: () => new Date("2026-07-02T12:00:00.000Z") });
    vi.mocked(lineage.verifyPaneEmptyShell).mockImplementationOnce(async () => { rec.stop(); return false; });
    await rec.reconcileAll();
    expect(new SeatIdentityStore(db).getForNode("n1")).toBeNull();
  });
});
