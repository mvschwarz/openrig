// A Claude report of the seat's conversation moves an established resume target only when it comes from the seat's own
// terminal. One whose process runs outside the seat's pane (another Claude carrying the seat's settings, such as one started
// elsewhere from an environment that inherited them) is answered tokenPersisted: false, code hook_outside_seat, and the
// target stays. Only a positive read decides: an unreadable process table, a hook process the table doesn't hold, or a
// seat with no established target keep today's write. The route, registry and SQLite are real; the process table and the
// pane's process are substituted.
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";

const established = "00000000-0000-4000-8000-000000000701";
const moved = "00000000-0000-4000-8000-000000000702";
const elsewhere = "00000000-0000-4000-8000-000000000703";
const name = "dev-impl@continuity";
const at = "Sat Oct  3 01:00:00 2026";
// The seat's pane (100) runs its Claude (102), whose hook relay is 110 -> 111. Another Claude (502), started outside any
// pane of this seat with the seat's settings, runs its own relay 510 -> 511.
const rows: NativeProcessRow[] = [
  { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt: at },
  { pid: 102, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude --resume ${established}`, startedAt: at },
  { pid: 110, ppid: 102, pgid: 110, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt: at },
  { pid: 111, ppid: 110, pgid: 110, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt: at },
  { pid: 500, ppid: 1, pgid: 500, tpgid: 500, executableName: "bash", command: "-bash", startedAt: at },
  { pid: 502, ppid: 500, pgid: 502, tpgid: 502, executableName: "claude", command: `/opt/claude --resume ${elsewhere}`, startedAt: at },
  { pid: 510, ppid: 502, pgid: 510, tpgid: 502, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt: at },
  { pid: 511, ppid: 510, pgid: 510, tpgid: 502, executableName: "node", command: "node relay.cjs", startedAt: at },
];

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function seat(processes: () => NativeProcessRow[] = () => rows) {
  const db = createAllMigrationsTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
  const rig = rigRepo.createRig("continuity");
  const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
  const session = registry.registerSession(node.id, name);
  registry.updateStatus(session.id, "running");
  registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
  const store = new AgentActivityStore({ db, eventBus });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, { getPanePid: async () => 100 } as never);
    c.set("listProcesses" as never, processes as never);
    c.set("agentActivityStore" as never, store as never);
    c.set("activityHookToken" as never, "fixture" as never);
    c.set("sessionRegistry" as never, registry as never);
    c.set("eventBus" as never, eventBus as never);
    await next();
  });
  app.route("/api/activity", activityRoutes);
  const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
  const hook = async (token: string, hookPid: number) => {
    const res = await app.request("/api/activity/hooks", { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: name, runtime: "claude-code", sessionId: token, hookPid, generation, source: "startup" }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const stored = () => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id) as { resume_token: string | null }).resume_token;
  return { hook, stored };
}

describe("a Claude report from outside the seat's terminal", () => {
  it("doesn't move the seat's established resume target, and says why", async () => {
    const s = seat();
    expect((await s.hook(established, 111)).body).toMatchObject({ ok: true, tokenPersisted: true });
    const outside = await s.hook(elsewhere, 511);
    expect(outside.body).toMatchObject({ ok: true, tokenPersisted: false, code: "hook_outside_seat" });
    expect(s.stored()).toBe(established);
  });

  it("the seat's own Claude still moves it", async () => {
    const s = seat();
    await s.hook(established, 111);
    expect((await s.hook(moved, 111)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.stored()).toBe(moved);
  });

  it("an unreadable process table, or a hook process the table doesn't hold, keeps today's write", async () => {
    let readable = true;
    const s = seat(() => { if (!readable) throw new Error("ps failed"); return rows; });
    await s.hook(established, 111);
    readable = false;
    expect((await s.hook(elsewhere, 511)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.stored()).toBe(elsewhere);
    const t = seat();
    await t.hook(established, 111);
    expect((await t.hook(elsewhere, 999)).body).toMatchObject({ ok: true, tokenPersisted: true });
  });

  // A launch wrapper that starts Claude in its own PID namespace (bwrap --unshare-pid, a container) reports a namespace pid.
  // On the host that number names an unrelated process, often a kernel thread (ppid 2, then 0): no Claude in its chain, so
  // it isn't read as outside, and the seat's own report keeps today's write.
  it("a namespace pid whose host row is an unrelated process with no Claude in its chain is unknown, so today's write stands", async () => {
    const kthread: NativeProcessRow[] = [...rows,
      { pid: 2, ppid: 0, pgid: 0, tpgid: -1, executableName: "kthreadd", command: "[kthreadd]", startedAt: at },
      { pid: 42, ppid: 2, pgid: 0, tpgid: -1, executableName: "kworker/0:1", command: "[kworker/0:1]", startedAt: at }];
    const s = seat(() => kthread);
    await s.hook(established, 111);
    expect((await s.hook(moved, 42)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.stored()).toBe(moved);
  });

  it("a seat with no established target records the first report as today", async () => {
    const s = seat();
    expect((await s.hook(elsewhere, 511)).body).toMatchObject({ ok: true, tokenPersisted: true });
    expect(s.stored()).toBe(elsewhere);
  });
});
