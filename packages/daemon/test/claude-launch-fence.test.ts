// #3766 slice 02 — the hook and identity fence of a Claude seat restarted in place. The restart keeps the occupant
// generation, so the generation check alone would admit a surviving waiter, or a delayed hook, of the old process. Here
// the real bridge routes and the real activity route run against a process table the test controls; the fence moves
// through the same registry calls the restart and the launch paths make (enter before the stop, the launch's arm, the
// launch path's published process). Each hook names its own pid; the daemon reads its nearest Claude itself.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { HookBridge } from "../src/domain/hook-bridge.js";
import { hookBridgeRoutes } from "../src/routes/hook-bridge.js";
import { activityRoutes } from "../src/routes/activity.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

const SEAT = "dev-claude@team", TOKEN = "install-token";
const T = "00000000-0000-4000-8000-000000003766";
const T2 = "00000000-0000-4000-8000-000000003767";
const T3 = "00000000-0000-4000-8000-000000003768";
const OLD_START = "Tue Dec 1 01:00:00 2026", NEW_START = "Tue Dec 1 02:00:00 2026", FRESH_START = "Tue Dec 1 03:00:00 2026";
const HAND_START = "Tue Dec 1 04:00:00 2026";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const claude = (pid: number, ppid: number, args: string, startedAt: string, paneLeader = false): NativeProcessRow =>
  ({ pid, ppid, pgid: pid, tpgid: paneLeader ? pid : 0, executableName: "claude", command: `/opt/bin/claude ${args}`, startedAt });
/** A hook's own process (the waiter, or the activity relay) and the shell Claude ran it through. */
const hook = (pid: number, claudePid: number): NativeProcessRow[] => [
  { pid: pid - 5, ppid: claudePid, pgid: claudePid, tpgid: 0, executableName: "sh", command: "/bin/sh -c node hook.cjs", startedAt: NEW_START },
  { pid, ppid: pid - 5, pgid: claudePid, tpgid: 0, executableName: "node", command: "node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: NEW_START },
];

function fixture() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  cleanups.push(() => db.close());
  const rigs = new RigRepository(db);
  const node = rigs.addNode(rigs.createRig("team").id, "dev.claude", { runtime: "claude-code" });
  const sessions = new SessionRegistry(db);
  const session = sessions.registerSession(node.id, SEAT);
  sessions.updateStatus(session.id, "running");
  sessions.updateBinding(node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
  sessions.updateResumeToken(session.id, "claude_id", T, "scrape");
  const eventBus = new EventBus(db);
  const store = new AgentActivityStore({ db, eventBus,
    resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, generation) => sessions.isOccupantGenerationRegistered(id, generation) });
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
  let bridge = new HookBridge(db, { lease: (id, fn) => guard.exclusive(id, fn) });
  bridge.setPreference(node.id, true, "human@team", "on");
  // The pane: shell 100 running the old Claude 200, each with a waiter (210) and an identity relay (220).
  let rows: NativeProcessRow[] = [
    { pid: 100, ppid: 1, pgid: 100, tpgid: 200, executableName: "bash", command: "-bash", startedAt: OLD_START },
    claude(200, 100, `--resume ${T}`, OLD_START, true), ...hook(210, 200), ...hook(220, 200),
  ];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, store as never);
    c.set("activityHookToken" as never, TOKEN as never);
    c.set("sessionRegistry" as never, sessions as never);
    c.set("eventBus" as never, eventBus as never);
    c.set("tmuxAdapter" as never, { deliveryGuard: guard, getPanePid: async () => 100 } as never);
    c.set("hookBridge" as never, bridge as never);
    c.set("listProcesses" as never, (async () => rows) as never);
    await next();
  });
  app.route("/api/hook-bridge", hookBridgeRoutes);
  app.route("/api/activity", activityRoutes);
  const generation = () => sessions.currentOccupantTenure(node.id)!.generationUuid;
  const request = async (path: string, body: Record<string, unknown>) => {
    const res = await app.request(path, { method: "POST", headers: { "Content-Type": "application/json", authorization: `Bearer ${TOKEN}`,
      "x-openrig-activity-token": TOKEN }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  /** A waiter's request, as the bridge script sends it: its seat, its generation, its own pid. */
  const waiter = (route: string, hookPid: number | null, extra: Record<string, unknown> = {}) => request(`/api/hook-bridge/${route}`,
    { sessionName: SEAT, nodeId: node.id, generation: generation(), ...(hookPid === null ? {} : { hookPid }), hookEvent: "Stop", ...extra });
  /** A SessionStart identity report, as the activity relay sends it. */
  const identity = (hookPid: number | null, sessionId: string, extra: Record<string, unknown> = {}) => request("/api/activity/hooks",
    { eventFamily: "session_identity", hookEvent: "SessionStart", runtime: "claude-code", sessionName: SEAT, nodeId: node.id, generation: generation(),
      sessionId, source: "resume", ...(hookPid === null ? {} : { hookPid }), ...extra });
  const row = () => db.prepare("SELECT resume_token, resume_launch_token, resume_launch_process, resume_rotated_from FROM sessions WHERE id = ?")
    .get(session.id) as Record<string, string | null>;
  return {
    db, node, session, sessions, guard, waiter, identity, row,
    get bridge() { return bridge; },
    setRows: (next: NativeProcessRow[]) => { rows = next; },
    rows: () => rows,
    /** The restart, as ClaudeInPlaceRestart drives it: fence pending and the arm cleared before the stop, the launch
     *  recorded at dispatch, then the replacement's process published (fence required). */
    restartInPlace: (publish = true) => {
      sessions.enterLaunchFence(node.id, generation());
      bridge.retireArm(node.id);
      sessions.recordResumeLaunch(session.id, T);
      // The old Claude 200 survives outside the pane (its waiter 210 and relay 220 with it); the pane runs the replacement.
      rows = [{ pid: 100, ppid: 1, pgid: 100, tpgid: 300, executableName: "bash", command: "-bash", startedAt: OLD_START },
        claude(300, 100, `--resume ${T}`, NEW_START, true), ...hook(310, 300), ...hook(320, 300),
        { ...claude(200, 1, `--resume ${T}`, OLD_START), tpgid: 0 }, ...hook(210, 200), ...hook(220, 200),
        // A waiter whose Claude exited: orphaned.
        { pid: 230, ppid: 1, pgid: 230, tpgid: 0, executableName: "node", command: "node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: OLD_START }];
      if (publish) sessions.recordResumeLaunchProcess(session.id, T, { pid: 300, startedAt: NEW_START });
    },
    /** After the restart, the person quits the replacement (300) and starts Claude again in the pane by hand (500, the
     *  pane's one foreground Claude). The replacement's waiter 310 is left orphaned; with `canonicalSurvives`, 300 still
     *  runs outside the pane. */
    relaunchByHand: (canonicalSurvives = false) => {
      rows = [{ pid: 100, ppid: 1, pgid: 100, tpgid: 500, executableName: "bash", command: "-bash", startedAt: OLD_START },
        claude(500, 100, "", HAND_START, true), ...hook(510, 500), ...hook(520, 500),
        { pid: 310, ppid: 1, pgid: 310, tpgid: 0, executableName: "node", command: "node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: NEW_START },
        ...(canonicalSurvives ? [{ ...claude(300, 1, `--resume ${T}`, NEW_START), tpgid: 0 }, ...hook(320, 300)] : [])];
    },
    /** The daemon restarts: the bridge's in-memory state is gone; the database stays. */
    restartDaemon: () => { bridge = new HookBridge(db, { lease: (id, fn) => guard.exclusive(id, fn) }); },
  };
}

describe("the bridge's waiters on a seat restarted in place (#3766)", () => {
  it("an unfenced seat keeps today's path: any waiter of the current occupant arms, with or without a pid", async () => {
    const f = fixture();
    expect(f.sessions.launchFence(f.node.id)).toBeNull();
    expect(await f.waiter("arm", 210)).toMatchObject({ status: 200, body: { ok: true } });
    expect(await f.waiter("arm", null)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("from the stop until the replacement is published, no waiter is admitted, and each is told to try again", async () => {
    const f = fixture();
    const armed = await f.waiter("arm", 210);
    f.restartInPlace(false);
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "pending", process: null });
    expect(f.bridge.preference(f.node.id)).toMatchObject({ armedGeneration: null });
    for (const [route, extra] of [["arm", {}], ["poll", { armId: armed.body.armId }]] as const) {
      expect(await f.waiter(route, 310, extra)).toMatchObject({ status: 409, body: { code: "hook_bridge_fence_pending", retryAfterMs: 1000 } });
    }
  });

  it("only the replacement's own waiters arm, re-arm, poll, ack, turn and expire; a surviving or orphaned old waiter, or one naming no pid, is refused and stops", async () => {
    const f = fixture();
    const oldArm = await f.waiter("arm", 210);
    f.restartInPlace();
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 300, startedAt: NEW_START } });
    const fresh = await f.waiter("arm", 310);
    expect(fresh).toMatchObject({ status: 200, body: { ok: true } });
    const armId = fresh.body.armId as string;
    for (const pid of [210, 230]) {
      for (const [route, extra] of [["arm", {}], ["arm", { hookEvent: "rearm", armId: oldArm.body.armId }], ["poll", { armId }], ["ack", { armId, batchId: "b" }],
        ["turn", {}], ["expired", { armId }]] as const) {
        expect(await f.waiter(route, pid, extra), `${route} from ${pid}`).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
      }
    }
    expect(await f.waiter("poll", null, { armId })).toMatchObject({ status: 409, body: { code: "hook_bridge_unproven_process", stop: true } });
    // None of them touched the replacement's arm: it still polls, and its turn is still idle.
    expect(await f.waiter("poll", 310, { armId })).toMatchObject({ status: 200, body: { ok: true, action: "wait" } });
    expect(f.bridge.status(f.node.id, f.sessions.currentOccupantTenure(f.node.id)!.generationUuid)).toMatchObject({
      arm: { armId }, turn: { state: "idle" }, launchFence: { state: "required" } });
  });

  it("the canonical process is recognised by pid and start time whatever it's named (a native install under $XDG_DATA_HOME)", async () => {
    const f = fixture();
    f.restartInPlace();
    // The replacement runs as its version file, as a managed launch execs it: neither named claude nor under ~/.local/share.
    const xdg = "/home/u/.xdg-data/claude/versions/2.1.285";
    f.setRows(f.rows().map((r) => r.pid === 300 ? { ...r, executableName: "2.1.285", command: `${xdg} --resume ${T}` } : r));
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 200, body: { ok: true } });
    expect(await f.identity(320, T)).toMatchObject({ status: 200, body: { ok: true, tokenPersisted: true } });
    // Its old process, named the same way and still running outside the pane, isn't the canonical one.
    f.setRows(f.rows().map((r) => r.pid === 200 ? { ...r, executableName: "2.1.284", command: `${xdg.replace("2.1.285", "2.1.284")} --resume ${T}` } : r));
    expect(await f.waiter("arm", 210)).toMatchObject({ status: 409, body: { stop: true } });
  });

  it("an XDG-named replacement's hooks that arrive before it's published are checked again by pid and start time once it is", async () => {
    const f = fixture();
    f.restartInPlace(false);
    const xdg = "/home/u/.xdg-data/claude/versions/2.1.285";
    f.setRows(f.rows().map((r) => r.pid === 300 ? { ...r, executableName: "2.1.285", command: `${xdg} --resume ${T}` } : r));
    // Pending: its waiter can't be tied to it yet, so it tries again rather than stopping for good.
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 409, body: { code: "hook_bridge_fence_pending", retryAfterMs: 1000 } });
    // Its SessionStart identity arrives while the restart, holding the seat's lease, is still publishing it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let inLease!: () => void;
    const entered = new Promise<void>((resolve) => { inLease = resolve; });
    const publish = f.guard.exclusive(f.node.id, async () => { inLease(); await held;
      f.sessions.recordResumeLaunchProcess(f.session.id, T, { pid: 300, startedAt: NEW_START }); });
    await entered;
    const first = f.identity(320, T);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await publish;
    expect(await first).toMatchObject({ status: 200, body: { ok: true, tokenPersisted: true } });
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 200, body: { ok: true } });
    // A hook no longer under the pane (its Claude gone) still stops while the fence is pending: left to init, or, on
    // Linux, to a subreaper (systemd --user), a live parent that isn't pid 1.
    f.restartInPlace(false);
    expect(await f.waiter("arm", 230)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
    f.setRows([...f.rows(), { pid: 40, ppid: 1, pgid: 40, tpgid: 0, executableName: "systemd", command: "/usr/lib/systemd/systemd --user", startedAt: OLD_START },
      { pid: 240, ppid: 40, pgid: 240, tpgid: 0, executableName: "node", command: "node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: OLD_START }]);
    expect(await f.waiter("arm", 240)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
    // Or under a `sh -c` that outlived its Claude.
    f.setRows([...f.rows(), { pid: 250, ppid: 40, pgid: 250, tpgid: 0, executableName: "sh", command: "sh -c node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: OLD_START },
      { pid: 251, ppid: 250, pgid: 250, tpgid: 0, executableName: "node", command: "node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: OLD_START }]);
    expect(await f.waiter("arm", 251)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
  });

  it("a Claude with the canonical pid but another start time (a reused pid) is not the canonical process", async () => {
    const f = fixture();
    f.restartInPlace();
    const armId = (await f.waiter("arm", 310)).body.armId;
    // The pane is back at its shell; pid 300 is reused by another Claude outside it (not the pane's, so not a hand relaunch).
    f.setRows([{ pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "bash", command: "-bash", startedAt: OLD_START },
      { ...claude(300, 1, `--resume ${T}`, FRESH_START), tpgid: 0 }, ...hook(310, 300), ...hook(320, 300)]);
    for (const [route, extra] of [["arm", {}], ["poll", { armId }]] as const) {
      expect(await f.waiter(route, 310, extra), route).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
    }
    expect(await f.identity(320, T2, { resumeLaunch: T, resumeLaunchFirst: true })).toMatchObject({ status: 409,
      body: { code: "identity_retired_process", tokenPersisted: false } });
    expect(f.row()).toMatchObject({ resume_token: T, resume_launch_token: T });
  });

  it("while the fence is pending, a waiter with no Claude above it at all stops; one under a live Claude tries again", async () => {
    const f = fixture();
    f.restartInPlace(false);
    expect(await f.waiter("arm", 230)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 409, body: { code: "hook_bridge_fence_pending", retryAfterMs: 1000 } });
    expect(await f.identity(230, T2)).toMatchObject({ status: 409, body: { code: "identity_retired_process", tokenPersisted: false } });
  });

  it("arm, ack, turn and expired check the fence again right before their effect, after the route's await", async () => {
    const f = fixture();
    f.restartInPlace();
    const armId = (await f.waiter("arm", 310)).body.armId as string;
    const effects = { arm: "arm", ack: "ack", turn: "turnStarted", expired: "expired" } as const;
    for (const [route, extra] of [["arm", { hookEvent: "rearm", armId }], ["ack", { armId, batchId: "b" }], ["turn", {}], ["expired", { armId }]] as const) {
      // The fence is required for the waiter's first checks (its seat lookup and authorize) and pending from then on:
      // a restart's enterFence that ran between them.
      const real = f.sessions.launchFence.bind(f.sessions);
      let reads = 0;
      const fence = vi.spyOn(f.sessions, "launchFence").mockImplementation((id) => (++reads <= 2 ? real(id) : { ...real(id)!, state: "pending", process: null }));
      const effect = vi.spyOn(f.bridge, effects[route]);
      expect(await f.waiter(route, 310, extra), route).toMatchObject({ status: 409, body: { code: "hook_bridge_fence_pending" } });
      expect(effect, route).not.toHaveBeenCalled();
      fence.mockRestore(); effect.mockRestore();
    }
  });

  it("across a daemon restart the fence holds: the replacement's waiter re-arms, the old one still can't", async () => {
    const f = fixture();
    f.restartInPlace();
    const before = await f.waiter("arm", 310);
    f.restartDaemon();
    expect(await f.waiter("poll", 310, { armId: before.body.armId })).toMatchObject({ status: 200, body: { action: "rearm" } });
    expect(await f.waiter("arm", 210, { hookEvent: "rearm" })).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process" } });
    expect(await f.waiter("arm", 310, { hookEvent: "rearm", armId: before.body.armId })).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("a restart that never published its process stays pending across a daemon restart, and admits no waiter", async () => {
    const f = fixture();
    f.restartInPlace(false);
    f.restartDaemon();
    expect(await f.waiter("arm", 210)).toMatchObject({ status: 409, body: { code: "hook_bridge_fence_pending" } });
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 409, body: { code: "hook_bridge_fence_pending" } });
  });

  it("restart, then a fresh launch of the same occupant: the fresh waiter arms, and the restart's retired waiters still can't", async () => {
    const f = fixture();
    f.restartInPlace();
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 200 });
    // The fresh launch: its arm (no resume token) puts the fence back to pending; its process is published, with no token.
    f.sessions.recordResumeLaunch(f.session.id, null);
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "pending" });
    f.setRows([{ pid: 100, ppid: 1, pgid: 100, tpgid: 400, executableName: "bash", command: "-bash", startedAt: OLD_START },
      claude(400, 100, "", FRESH_START, true), ...hook(410, 400), { ...claude(300, 1, `--resume ${T}`, NEW_START), tpgid: 0 }, ...hook(310, 300)]);
    f.sessions.recordFreshLaunchProcess(f.session.id, { pid: 400, startedAt: FRESH_START });
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 400 } });
    expect(await f.waiter("arm", 410)).toMatchObject({ status: 200, body: { ok: true } });
    expect(await f.waiter("arm", 310)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process" } });
    // A fresh launch's process carries no resume token: never rotation proof.
    expect(JSON.parse(f.row().resume_launch_process!)).toEqual({ pid: 400, startedAt: FRESH_START });
  });

  it("a new occupant generation retires the fence: its waiters pass on the generation check, as before", async () => {
    const f = fixture();
    f.restartInPlace();
    const handover = f.sessions.registerSession(f.node.id, SEAT, "handover");
    f.sessions.updateStatus(handover.id, "running");
    expect(f.sessions.launchFence(f.node.id)).toBeNull();
    expect(await f.waiter("arm", null)).toMatchObject({ status: 200, body: { ok: true } });
  });
});

describe("the identity recorder on a seat restarted in place (#3766)", () => {
  it("a delayed hook of the old process, before the replacement's first hook, neither writes identity nor spends the replacement's marker", async () => {
    const f = fixture();
    f.restartInPlace();
    expect(await f.identity(220, T2, { resumeLaunch: T, resumeLaunchFirst: true })).toMatchObject({ status: 409,
      body: { code: "identity_retired_process", tokenPersisted: false } });
    expect(f.row()).toMatchObject({ resume_token: T, resume_launch_token: T, resume_rotated_from: null });
    // The replacement's own first hook then rotates the conversation with its proof.
    expect(await f.identity(320, T2, { resumeLaunch: T, resumeLaunchFirst: true })).toMatchObject({ status: 200, body: { tokenPersisted: true } });
    expect(f.row()).toMatchObject({ resume_token: T2, resume_launch_token: null, resume_rotated_from: T });
  });

  it("a delayed old hook after an accepted rotation is refused too, also when it names the stored conversation", async () => {
    const f = fixture();
    f.restartInPlace();
    await f.identity(320, T2, { resumeLaunch: T, resumeLaunchFirst: true });
    // Naming the stored token doesn't make it count: no token-equality fallback.
    for (const sessionId of [T3, T2]) {
      expect(await f.identity(220, sessionId)).toMatchObject({ status: 409, body: { code: "identity_retired_process", tokenPersisted: false } });
    }
    expect(await f.identity(null, T3)).toMatchObject({ status: 409, body: { code: "identity_unproven_process", tokenPersisted: false } });
    expect(f.row()).toMatchObject({ resume_token: T2, resume_rotated_from: T });
  });

  it("a later identity change from the replacement itself is still accepted, after its marker is gone", async () => {
    const f = fixture();
    f.restartInPlace();
    await f.identity(320, T2, { resumeLaunch: T, resumeLaunchFirst: true });
    expect(await f.identity(320, T3, { source: "clear" })).toMatchObject({ status: 200, body: { tokenPersisted: true } });
    expect(f.row().resume_token).toBe(T3);
  });

  it("an identity report waits behind the restart's lease, and is then checked against the process the restart published", async () => {
    const f = fixture();
    // The restart holds the seat's lease from before its stop until its process is published (and beyond).
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let published!: () => void;
    const inLease = new Promise<void>((resolve) => { published = resolve; });
    const restart = f.guard.exclusive(f.node.id, async () => { f.restartInPlace(false); published(); await held; });
    await inLease;
    // The replacement's early SessionStart lands before its process is published.
    const early = f.identity(320, T2, { resumeLaunch: T, resumeLaunchFirst: true });
    let settled = false;
    void early.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    f.sessions.recordResumeLaunchProcess(f.session.id, T, { pid: 300, startedAt: NEW_START });
    release();
    await restart;
    expect(await early).toMatchObject({ status: 200, body: { tokenPersisted: true } });
    expect(f.row()).toMatchObject({ resume_token: T2, resume_rotated_from: T });
  });

  it("a report that entered the fenced path is still refused if a new occupant retires the fence while it waits for the lease", async () => {
    const f = fixture();
    f.restartInPlace();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let inLease!: () => void;
    const entered = new Promise<void>((resolve) => { inLease = resolve; });
    const handover = f.guard.exclusive(f.node.id, async () => { inLease(); await held;
      f.sessions.updateStatus(f.sessions.registerSession(f.node.id, SEAT, "handover").id, "running"); });
    await entered;
    // An older relay's report: no pid and no generation. While the fence holds it can't be tied to any process.
    const late = f.identity(null, T3, { generation: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await handover;
    expect(f.sessions.launchFence(f.node.id)).toBeNull();
    expect(await late).toMatchObject({ status: 409, body: { tokenPersisted: false } });
    expect(f.row()).toMatchObject({ resume_token: T });
  });

  it("a report waiting on a restart that stopped nothing (not_started: the seat unfenced again) takes the unfenced path", async () => {
    const f = fixture();
    // The restart fences the seat, then can't stop the original Claude 200; while it holds the lease, 200's older relay
    // reports a new conversation (no generation).
    const snapshot = f.sessions.enterLaunchFence(f.node.id, f.sessions.currentOccupantTenure(f.node.id)!.generationUuid);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let inLease!: () => void;
    const entered = new Promise<void>((resolve) => { inLease = resolve; });
    const restart = f.guard.exclusive(f.node.id, async () => { inLease(); await held; f.sessions.restoreLaunchFence(f.node.id, snapshot); });
    await entered;
    const late = f.identity(220, T3, { generation: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await restart;
    expect(f.sessions.launchFence(f.node.id)).toBeNull();
    expect(await late).toMatchObject({ status: 200, body: { ok: true, tokenPersisted: true } });
    expect(f.row()).toMatchObject({ resume_token: T3 });
  });

  it("a hook proved against the old canonical process before a cutover is checked again after it, at the write", async () => {
    const f = fixture();
    // An earlier restart left the fence required for the old Claude 200.
    f.sessions.enterLaunchFence(f.node.id, f.sessions.currentOccupantTenure(f.node.id)!.generationUuid);
    f.sessions.recordResumeLaunch(f.session.id, T);
    f.sessions.recordResumeLaunchProcess(f.session.id, T, { pid: 200, startedAt: OLD_START });
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 200 } });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inLease = new Promise<void>((resolve) => { entered = resolve; });
    // The cutover holds the lease; the old process's hook is observed (as 200's, then current) while it waits.
    const cutover = f.guard.exclusive(f.node.id, async () => { entered(); await held; f.restartInPlace(); });
    await inLease;
    const report = f.identity(220, T3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await cutover;
    expect(await report).toMatchObject({ status: 409, body: { code: "identity_retired_process", tokenPersisted: false } });
    expect(f.row().resume_token).toBe(T);
  });

  it("a fresh launch's first identity is accepted from its own process", async () => {
    const f = fixture();
    f.restartInPlace();
    f.sessions.recordResumeLaunch(f.session.id, null);
    f.setRows([{ pid: 100, ppid: 1, pgid: 100, tpgid: 400, executableName: "bash", command: "-bash", startedAt: OLD_START },
      claude(400, 100, "", FRESH_START, true), ...hook(420, 400)]);
    f.sessions.recordFreshLaunchProcess(f.session.id, { pid: 400, startedAt: FRESH_START });
    expect(await f.identity(420, T3, { source: "startup" })).toMatchObject({ status: 200, body: { tokenPersisted: true } });
    expect(f.row()).toMatchObject({ resume_token: T3, resume_rotated_from: null });
  });

  it("a Claude started by hand in the pane after the replacement exited is an actual launch: it rebinds the fence, as fresh evidence", async () => {
    const f = fixture();
    f.restartInPlace();
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 300 } });
    f.relaunchByHand();
    // Its SessionStart identity is recorded; its process is now the seat's, with no token (never rotation proof).
    expect(await f.identity(520, T3, { source: "startup" })).toMatchObject({ status: 200, body: { tokenPersisted: true } });
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 500, startedAt: HAND_START } });
    expect(f.row()).toMatchObject({ resume_token: T3, resume_launch_token: null, resume_rotated_from: null });
    expect(JSON.parse(f.row().resume_launch_process!)).toEqual({ pid: 500, startedAt: HAND_START });
    // Its waiter arms; the replacement's orphaned waiter and the old Claude's orphan are still refused.
    expect(await f.waiter("arm", 510)).toMatchObject({ status: 200, body: { ok: true } });
    for (const pid of [310, 230]) expect(await f.waiter("arm", pid), String(pid)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process", stop: true } });
    // Across a daemon restart it holds, and a later identity change from it is accepted.
    f.restartDaemon();
    expect(await f.identity(520, T2, { source: "clear" })).toMatchObject({ status: 200, body: { tokenPersisted: true } });
  });

  it("a bridge waiter can be the first to see a Claude started by hand: it publishes it the same way", async () => {
    const f = fixture();
    f.restartInPlace();
    f.relaunchByHand();
    expect(f.row().resume_launch_token).toBe(T);
    expect(await f.waiter("arm", 510)).toMatchObject({ status: 200, body: { ok: true } });
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 500, startedAt: HAND_START } });
    // The restart's launch marker was for the replacement, not this launch: cleared, so nothing can rotate on it.
    expect(f.row().resume_launch_token).toBeNull();
  });

  it("while the replacement still runs, even outside the pane, a Claude started in the pane by hand is not admitted", async () => {
    const f = fixture();
    f.restartInPlace();
    f.relaunchByHand(true);
    expect(await f.identity(520, T3, { source: "startup" })).toMatchObject({ status: 409, body: { code: "identity_retired_process", tokenPersisted: false } });
    expect(await f.waiter("arm", 510)).toMatchObject({ status: 409, body: { code: "hook_bridge_retired_process" } });
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 300, startedAt: NEW_START } });
    expect(f.row().resume_token).toBe(T);
  });

  for (const via of ["waiter", "identity"] as const) {
    it(`a hand relaunch seen by ${via === "waiter" ? "a waiter" : "an identity report"} that then waits on the lease loses to a restart that publishes meanwhile`, async () => {
      const f = fixture();
      f.restartInPlace();
      f.relaunchByHand();
      // The seat's lease is held, as a restart holds it, while the hand-started Claude's hook observes the relaunch.
      let release!: () => void;
      const lease = vi.spyOn(f.guard, "exclusive");
      const held = f.guard.exclusive(f.node.id, () => new Promise<void>((resolve) => { release = resolve; }));
      const answer = via === "waiter" ? f.waiter("arm", 510) : f.identity(520, T3, { source: "startup" });
      await vi.waitFor(() => expect(lease).toHaveBeenCalledTimes(2));
      // Under that lease the restart enters the fence, records its launch and publishes its replacement, 800.
      f.sessions.enterLaunchFence(f.node.id, f.sessions.currentOccupantTenure(f.node.id)!.generationUuid);
      f.bridge.retireArm(f.node.id);
      f.sessions.recordResumeLaunch(f.session.id, T);
      f.setRows([{ pid: 100, ppid: 1, pgid: 100, tpgid: 800, executableName: "bash", command: "-bash", startedAt: OLD_START },
        claude(800, 100, `--resume ${T}`, FRESH_START, true), ...hook(810, 800), ...hook(820, 800)]);
      f.sessions.recordResumeLaunchProcess(f.session.id, T, { pid: 800, startedAt: FRESH_START });
      release();
      await held;
      expect(await answer).toMatchObject({ status: 409, body: { code: via === "waiter" ? "hook_bridge_retired_process" : "identity_retired_process" } });
      // The restart's replacement keeps the seat, and its launch marker (its rotation proof to come) is kept.
      expect(f.sessions.launchFence(f.node.id)).toMatchObject({ state: "required", process: { pid: 800, startedAt: FRESH_START } });
      expect(f.row()).toMatchObject({ resume_token: T, resume_launch_token: T });
      expect(await f.waiter("arm", 810)).toMatchObject({ status: 200, body: { ok: true } });
      lease.mockRestore();
    });
  }

  it("a Claude that isn't the pane's foreground Claude is not taken for a hand relaunch", async () => {
    const f = fixture();
    f.restartInPlace();
    f.relaunchByHand();
    // Another Claude, outside the pane, with its own relay.
    f.setRows([...f.rows(), claude(600, 1, "", HAND_START), ...hook(620, 600)]);
    expect(await f.identity(620, T3, { source: "startup" })).toMatchObject({ status: 409, body: { code: "identity_retired_process" } });
    expect(f.sessions.launchFence(f.node.id)).toMatchObject({ process: { pid: 300 } });
  });

  it("the bridge being off doesn't unfence identity: a seat never opted in is fenced the same way", async () => {
    const f = fixture();
    f.bridge.setPreference(f.node.id, false, "human@team", "off");
    f.db.prepare("DELETE FROM seat_hook_bridge WHERE node_id = ?").run(f.node.id);
    f.restartInPlace();
    expect(f.bridge.preference(f.node.id)).toBeNull();
    expect(await f.identity(220, T2)).toMatchObject({ status: 409, body: { code: "identity_retired_process" } });
    expect(await f.identity(320, T2, { resumeLaunch: T, resumeLaunchFirst: true })).toMatchObject({ status: 200, body: { tokenPersisted: true } });
  });
});
