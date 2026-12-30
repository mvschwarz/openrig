// #2829 slice 1 — SeatColdStarter eligibility, coalescing, and backoff against a
// real migrated SQLite database. The launch door and tmux probe are fakes; every
// gate the maintainer's terms added is exercised: dormancy vs intentional operator
// stop vs daemon reclaim vs deleted seat vs failed start, simultaneous-arrival
// coalescing (including across a daemon restart), and the running-rig-only rule.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { getNodeInventoryEntry } from "../src/domain/node-inventory.js";
import { restoreProc, serveFakeProc, serveProcRoot, writeFakeProc, type FakeProcess } from "./helpers/fake-proc.js";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { SeatColdStarter, COLD_START_MIN_INTERVAL_MS, classifyColdStartLaunch, classifyColdStartStop, type SeatColdStartDeps } from "../src/domain/seat-cold-start.js";
import type { RigSpec } from "../src/domain/types.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

function specWith(coldStart: { member?: boolean; pod?: boolean }): { rigSpec: RigSpec } {
  return {
    rigSpec: {
      version: "0.2",
      name: "fleet",
      pods: [{
        id: "dev",
        label: "Dev",
        ...(coldStart.pod === undefined ? {} : { coldStart: coldStart.pod }),
        members: [{
          id: "impl",
          agentRef: "local:agents/impl",
          profile: "default",
          runtime: "pi",
          cwd: ".",
          ...(coldStart.member === undefined ? {} : { coldStart: coldStart.member }),
        }],
        edges: [],
      }],
      edges: [],
    } as RigSpec,
  };
}

const STOPPED_AT = "2026-11-11T22:00:00.000Z";

function insertStopEvent(db: Database.Database, opts: { sessionName: string; sessionId?: string; operator: string | null; reason: string }): void {
  db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('r1','n1','session.stopped', ?)")
    .run(JSON.stringify({
      type: "session.stopped", rigId: "r1", nodeId: "n1",
      sessionName: opts.sessionName, sessionId: opts.sessionId ?? "s1", reason: opts.reason, operator: opts.operator,
    }));
}

interface FixtureOptions {
  /** The seat's latest session was marked intentionally stopped after `rig seat stop`. */
  intentionallyStopped?: boolean;
  /** Latest stop attribution written by `rig seat stop`. */
  stopEvent?: { sessionName: string; sessionId?: string; operator: string | null; reason: string };
  /** Latest session row status (default `exited`). */
  status?: string;
}

interface Fixture {
  db: Database.Database;
  deps: SeatColdStartDeps;
  starter: SeatColdStarter;
  launches: Array<{ rigId: string; logicalId: string }>;
  logs: string[];
  setRecipe: (recipe: { rigSpec: RigSpec } | null) => void;
  setLiveSessions: (names: string[]) => void;
  ledger: () => { last_outcome: string; consecutive_failures: number } | undefined;
}

function fixture(opts?: FixtureOptions): Fixture {
  const db = cloneAllMigrationsTestDb();
  const status = opts?.status ?? "exited";
  db.exec(`INSERT INTO rigs(id,name) VALUES ('r1','fleet');
    INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n1','r1','dev.impl','pi');
    INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n2','r1','dev.rev','pi');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b1','n1','dev-impl@fleet','%1');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b2','n2','dev-rev@fleet','%2');
    INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
      VALUES ('s1','n1','dev-impl@fleet','${status}','${STOPPED_AT}',${opts?.intentionallyStopped ? 1 : 0});
    INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
      VALUES ('s2','n2','dev-rev@fleet','running','${STOPPED_AT}',0);`);
  if (opts?.stopEvent) insertStopEvent(db, opts.stopEvent);
  let recipe: { rigSpec: RigSpec } | null = specWith({ member: true });
  let liveSessions = new Set(["dev-rev@fleet"]);
  const launches: Array<{ rigId: string; logicalId: string }> = [];
  const logs: string[] = [];
  const deps: SeatColdStartDeps = {
    db,
    deliveryGuard: new SeatDeliveryGuard(db, target => resolveGuardTarget(db, target)),
    launchSingleNode: async (rigId, logicalId) => {
      launches.push({ rigId, logicalId });
      return { ok: true, launched: [{ logicalId, status: "resumed" }] };
    },
    probeSession: async name => ({ state: liveSessions.has(name) ? "present" : "absent" }),
    getNodeLaunchRecipe: () => recipe,
    log: line => logs.push(line),
    now: () => new Date(),
  };
  return {
    db, deps, starter: new SeatColdStarter(deps), launches, logs,
    setRecipe: next => { recipe = next; },
    setLiveSessions: names => { liveSessions = new Set(names); },
    ledger: () => db.prepare("SELECT last_outcome, consecutive_failures FROM seat_cold_starts WHERE node_id = 'n1'")
      .get() as { last_outcome: string; consecutive_failures: number } | undefined,
  };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

// A seat whose row still reads running (its tmux session gone from this daemon's server, say after a crash): it may still
// run on another tmux server, so it cold-starts only on proof that its recorded process ended. Anything less (it still
// runs, the table can't be read, nothing recorded for this session, a record from before the session began, a recorded
// process hidden from the daemon or left out of its listing, a record that changed during the check or before the launch)
// leaves it alone, and the seat's state says why: a second copy of a live agent is the harm. Processes come from a /proc of
// the test's own, which the process table reads.
describe("SeatColdStarter: a seat whose session still reads running", () => {
  afterEach(() => restoreProc());
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const lstart = (d: Date) => `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} `
    + `${[d.getHours(), d.getMinutes(), d.getSeconds()].map((v) => String(v).padStart(2, "0")).join(":")} ${d.getFullYear()}`;
  const sqliteTime = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
  const OBSERVED = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  const CREATED = new Date(OBSERVED.getTime() - 5 * 60_000);
  const BEFORE = new Date(CREATED.getTime() - 60_000);
  const proc = (pid: number, ppid: number): FakeProcess => ({ pid, ppid, pgid: pid, tpgid: -1, name: "pi", startedAt: lstart(BEFORE), command: "pi" });
  const LIVE = [proc(4241, 1), proc(4242, 4241)];
  const GONE = [proc(77, 1)];
  // Its session began at CREATED. The identity check recorded its agent (pane 4241, agent 4242) at OBSERVED, then found its
  // tmux session gone: that verdict has no pid, and the record is kept for the same session name.
  const running = (opts: { created?: Date; recorded?: boolean; readProcessCensus?: SeatColdStartDeps["readProcessCensus"] } = {}) => {
    const f = fixture({ status: "running" });
    f.db.prepare("UPDATE sessions SET created_at = ? WHERE id = 's1'").run(sqliteTime(opts.created ?? CREATED));
    const store = new SeatIdentityStore(f.db);
    if (opts.recorded !== false) store.upsert({ nodeId: "n1", verdict: "verified", evidenceSource: null, reason: null,
      evidence: { registeredPane: "%1", observedPid: 4242, observedPanePid: 4241, observedCommand: "pi", matchedLayer: 1 },
      sessionName: "dev-impl@fleet", observedAt: OBSERVED.toISOString() } as never);
    store.upsert({ nodeId: "n1", verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: "dev-impl@fleet", observedAt: new Date().toISOString() } as never);
    const deps: SeatColdStartDeps = { ...f.deps, eventBus: new EventBus(f.db), ...(opts.readProcessCensus ? { readProcessCensus: opts.readProcessCensus } : {}) };
    return { f, deps, starter: new SeatColdStarter(deps) };
  };
  /** Until the attempt has launched or been refused. */
  const decided = (f: Fixture) => vi.waitFor(() => expect(f.launches.length > 0 || f.logs.some((line) => line.includes("not cold-starting"))).toBe(true));
  /** What the seat's state says (rig ps --nodes): its held reason. */
  const held = (f: Fixture) => getNodeInventoryEntry(f.db, "r1", "n1")?.heldReason ?? null;

  it("is held while its recorded process still runs, and its state says so once", async () => {
    serveFakeProc(LIVE);
    const { f, deps, starter } = running();
    starter.notify("dev.impl@fleet");
    await decided(f);
    expect(f.launches).toEqual([]);
    expect(f.logs.join("\n")).toMatch(/still reads running.*4241 still runs/);
    expect(held(f)).toEqual(expect.stringMatching(/^cold start not taken: .*process 4241 still runs.*: rig launch fleet dev\.impl$/));
    // Looked at again while the same reason stands, it isn't written again.
    new SeatColdStarter(deps).notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.logs.filter((line) => line.includes("not cold-starting"))).toHaveLength(2));
    expect(f.db.prepare("SELECT count(*) AS n FROM events WHERE node_id = 'n1' AND type = 'node.held'").get()).toEqual({ n: 1 });
    f.db.close();
  });
  // A launch supersedes the held reason only when it names this seat, as the seat's state reads it: another seat's launch
  // leaves it standing, so it isn't written again; this seat's own launch clears it, so the next hold is written.
  it("writes its held reason again after a launch of this seat, not after another seat's", async () => {
    serveFakeProc(LIVE);
    const { f, deps } = running();
    const heldEvents = () => (f.db.prepare("SELECT count(*) AS n FROM events WHERE node_id = 'n1' AND type = 'node.held'").get() as { n: number }).n;
    const launched = (nodeId: string) => f.db.prepare("INSERT INTO events (rig_id, type, payload) VALUES ('r1', 'restore.subset_completed', ?)")
      .run(JSON.stringify({ type: "restore.subset_completed", rigId: "r1", result: { nodes: [{ nodeId, status: "resumed" }] } }));
    const evaluate = async (times: number) => {
      new SeatColdStarter(deps).notify("dev.impl@fleet");
      await vi.waitFor(() => expect(f.logs.filter((line) => line.includes("not cold-starting"))).toHaveLength(times));
    };
    await evaluate(1);
    expect(heldEvents()).toBe(1);
    launched("n2");
    await evaluate(2);
    expect(heldEvents()).toBe(1);
    expect(held(f)).toMatch(/process 4241 still runs/);
    launched("n1");
    expect(held(f)).toBeNull();
    await evaluate(3);
    expect(heldEvents()).toBe(2);
    expect(held(f)).toMatch(/process 4241 still runs/);
    f.db.close();
  });
  it("is held when the process table can't be read", async () => {
    const root = writeFakeProc([]);
    fs.rmSync(path.join(root, "stat"));
    serveProcRoot(root);
    const { f, starter } = running();
    starter.notify("dev.impl@fleet");
    await decided(f);
    expect(f.launches).toEqual([]);
    expect(f.logs.join("\n")).toMatch(/still reads running.*couldn't be read/);
    expect(held(f)).toEqual(expect.stringMatching(/couldn't be read/));
    f.db.close();
  });
  it("cold-starts once a census shows its recorded process ended", async () => {
    serveFakeProc(GONE);
    const { f, starter } = running();
    starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    expect(held(f)).toBeNull();
    f.db.close();
  });
  it.each([
    ["no process was recorded for its session", { recorded: false }],
    ["its record is from before this session began (a restart under the same name)", { created: new Date(OBSERVED.getTime() + 30_000) }],
    ["its recorded process is hidden from this daemon", { readProcessCensus: async () => ({ rows: [], permissionHiddenPids: [4241, 4242] }) }],
    // The session row's start has whole seconds: a record from that same second may be its predecessor's, so it proves nothing.
    ["its record is from the same whole second its session began in", { created: new Date(OBSERVED.getTime() + 400) }],
  ] as const)("is held, not started, when %s", async (_name, opts) => {
    serveFakeProc(GONE);
    const { f, starter } = running(opts);
    starter.notify("dev.impl@fleet");
    await decided(f);
    expect(f.launches).toEqual([]);
    expect(held(f)).toEqual(expect.stringMatching(/no proof its last recorded process ended/));
    f.db.close();
  });
  // Linux's hidepid=2 leaves another user's process out of /proc's listing altogether, with no EPERM to mark it, while the
  // kernel still says a process holds its pid. Here each recorded pid's directory has no stat, so the listing can't read
  // it, as for a process that's gone, while the pid is still held.
  it("is held when its recorded processes are left out of the process listing (hidepid=2)", async () => {
    const root = writeFakeProc(GONE);
    for (const pid of [4241, 4242]) fs.mkdirSync(path.join(root, String(pid)));
    serveProcRoot(root);
    const { f, starter } = running();
    starter.notify("dev.impl@fleet");
    await decided(f);
    expect(f.launches).toEqual([]);
    expect(held(f)).toEqual(expect.stringMatching(/no proof its last recorded process ended/));
    f.db.close();
  });
  it("is held when a process is recorded for it while the census runs", async () => {
    serveFakeProc(GONE);
    const at: { db?: Database.Database } = {};
    const { f, starter } = running({ readProcessCensus: async () => {
      // A poll records a process (5252) that started after the census began, so the census can't list it.
      new SeatIdentityStore(at.db!).upsert({ nodeId: "n1", verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%1", observedPid: 5252, observedPanePid: 5251, observedCommand: "pi", matchedLayer: 1 },
        sessionName: "dev-impl@fleet", observedAt: new Date().toISOString() } as never);
      return { rows: [], permissionHiddenPids: [] };
    } });
    at.db = f.db;
    starter.notify("dev.impl@fleet");
    await decided(f);
    expect(f.launches).toEqual([]);
    expect(f.logs.join("\n")).toMatch(/no proof its last recorded process ended/);
    f.db.close();
  });
  // The proof is taken before the lifecycle lease, and process records are written without it: one written while the
  // attempt waits (a poll saw the seat's session on this daemon's server) isn't the one proven ended.
  it("isn't started when a process is recorded for it after the proof, before the launch", async () => {
    serveFakeProc(GONE);
    const { f, deps } = running();
    const inner = deps.deliveryGuard.lifecycle.bind(deps.deliveryGuard);
    deps.deliveryGuard = { lifecycle: (ids: string[], fn: () => Promise<unknown>) => inner(ids, async () => {
      new SeatIdentityStore(f.db).upsert({ nodeId: "n1", verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%1", observedPid: 5252, observedPanePid: 5251, observedCommand: "pi", matchedLayer: 1 },
        sessionName: "dev-impl@fleet", observedAt: new Date().toISOString() } as never);
      return fn();
    }) } as never;
    new SeatColdStarter(deps).notify("dev.impl@fleet");
    await decided(f);
    expect(f.launches).toEqual([]);
    expect(f.logs.join("\n")).toMatch(/not cold-starting: its session or process record changed after the proof/);
    f.db.close();
  });
});

describe("SeatColdStarter (#2829 slice 1)", () => {
  it("starts a recorded standby in its preserved pane without a live peer", async () => {
    const f = fixture({ intentionallyStopped: true });
    f.db.prepare("INSERT INTO events (rig_id,node_id,type,payload) VALUES ('r1','n1','session.stopped',?)").run(JSON.stringify({
      sessionId: "s1", standbyPane: "$1|42|100|%1", operator: "daemon:seat-reaper", reason: "idle_reap",
    }));
    f.setLiveSessions(["dev-impl@fleet"]);
    const owed = () => true;
    await Promise.all([f.starter.wakeStandby("dev-impl@fleet", owed), f.starter.wakeStandby("dev.impl@fleet", owed)]);
    expect(f.launches).toHaveLength(1);
    f.db.close();
  });
  it("does not attempt the same standby stop again after the pacing window and a restart", async () => {
    const f = fixture({ intentionallyStopped: true });
    try {
      f.db.prepare("INSERT INTO events (rig_id,node_id,type,payload) VALUES ('r1','n1','session.stopped',?)").run(JSON.stringify({
        sessionId: "s1", standbyPane: "$1|42|100|%1", operator: "daemon:seat-reaper", reason: "idle_reap",
      }));
      f.deps.launchSingleNode = vi.fn(async () => ({ ok: false, code: "standby_changed" }));
      await f.starter.wakeStandby("dev-impl@fleet", () => true);
      const restarted = new SeatColdStarter({ ...f.deps, now: () => new Date(Date.now() + 120_000) });
      await restarted.wakeStandby("dev.impl@fleet", () => true);
      expect(f.deps.launchSingleNode).toHaveBeenCalledTimes(1);
    } finally { f.db.close(); }
  });
  it("cold-starts an eligible dormant seat of a running rig through the single-seat door", async () => {
    const f = fixture();
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    expect(f.launches[0]).toEqual({ rigId: "r1", logicalId: "dev.impl" });
    expect(f.ledger()).toEqual({ last_outcome: "resumed", consecutive_failures: 0 });
    f.db.close();
  });

  it("resolves the dashed canonical address too", async () => {
    const f = fixture();
    f.starter.notify("dev-impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.db.close();
  });

  it("coalesces simultaneous arrivals into one launch", async () => {
    const f = fixture();
    f.starter.notify("dev.impl@fleet");
    f.starter.notify("dev-impl@fleet");
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    await flush();
    expect(f.launches).toHaveLength(1);
    f.db.close();
  });

  it("claims the durable attempt window before the launch, so an in-flight seat cannot be launched twice", async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.deps.launchSingleNode = async (rigId, logicalId) => {
      f.launches.push({ rigId, logicalId });
      await gate;
      return { ok: true, launched: [{ logicalId, status: "resumed" }] };
    };
    f.starter.notify("dev.impl@fleet");
    // The window is open while the launch is still running.
    await vi.waitFor(() => expect(f.ledger()?.last_outcome).toBe("launching"));
    f.starter.notify("dev.impl@fleet");
    release();
    await vi.waitFor(() => expect(f.ledger()?.last_outcome).toBe("resumed"));
    expect(f.launches).toHaveLength(1);
    f.db.close();
  });

  it("coalesces across a daemon restart: the durable ledger alone blocks a second launch in the window", async () => {
    const f = fixture();
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    // A fresh instance has no in-memory join; only the ledger stands between it and a relaunch.
    const restarted = new SeatColdStarter(f.deps);
    restarted.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(1);
    expect(f.logs.some(line => line.includes("an attempt was made recently"))).toBe(true);
    f.db.close();
  });

  it("coalesces across ticks: a second notification inside the interval does not relaunch", async () => {
    const f = fixture();
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    await flush();
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(1);
    f.db.close();
  });

  it("does not cold-start without the opt-in", async () => {
    const f = fixture();
    f.setRecipe(specWith({}));
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("stays silent for a default-off seat (opt-in checked first, no log noise)", async () => {
    const f = fixture();
    f.setRecipe(specWith({}));
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs).toHaveLength(0);
    f.db.close();
  });

  it("honours the pod-level flag when the member has none", async () => {
    const f = fixture();
    f.setRecipe(specWith({ pod: true }));
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.db.close();
  });

  it("a member's explicit false wins over a pod-level true", async () => {
    const f = fixture();
    f.setRecipe(specWith({ member: false, pod: true }));
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("never cold-starts a deleted seat (removed from the current spec)", async () => {
    const f = fixture();
    f.setRecipe(null);
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  // === Maintainer term 1: keyed on WHO stopped the seat ===

  it("never cold-starts a human operator stop, and names the operator", async () => {
    const f = fixture({
      intentionallyStopped: true,
      stopEvent: { sessionName: "dev-impl@fleet", operator: "operator:ezotoff", reason: "paused for the weekend" },
    });
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs.some(line => line.includes("operator:ezotoff"))).toBe(true);
    f.db.close();
  });

  it("cold-starts a seat the idle reaper reclaimed, even though its stop intent is recorded", async () => {
    const f = fixture({
      intentionallyStopped: true,
      stopEvent: { sessionName: "dev-impl@fleet", operator: "daemon:seat-reaper", reason: "idle_reap" },
    });
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.db.close();
  });

  it("never revives the reaper's operator for any other reason", async () => {
    const f = fixture({
      intentionallyStopped: true,
      stopEvent: { sessionName: "dev-impl@fleet", operator: "daemon:seat-reaper", reason: "operator_override" },
    });
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("never cold-starts an intentional stop with no attributable event (rig down, removal)", async () => {
    const f = fixture({ intentionallyStopped: true });
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs.some(line => line.includes("stopped intentionally"))).toBe(true);
    f.db.close();
  });

  it("ignores a stale stop event from another session of the same seat", async () => {
    const f = fixture({
      intentionallyStopped: true,
      stopEvent: { sessionName: "dev-impl@fleet", sessionId: "old-generation", operator: "daemon:seat-reaper", reason: "idle_reap" },
    });
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("never revives a failed start (a rolled-back launch's superseded row is refused like an intentional stop)", async () => {
    const f = fixture({ status: "superseded" });
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs.some(line => line.includes("failed start"))).toBe(true);
    f.db.close();
  });

  it.each(["rig down", "human stop", "crash"])("uses only the new generation's intent after reaper, relaunch, then %s", async end => {
    const f = fixture({ intentionallyStopped: true,
      stopEvent: { sessionName: "dev-impl@fleet", operator: "daemon:seat-reaper", reason: "idle_reap" } });
    f.db.prepare(`INSERT INTO sessions(id,node_id,session_name,status,created_at,intentionally_stopped)
      VALUES ('s3','n1','dev-impl@fleet','exited','2026-11-12T00:00:00.000Z',?)`).run(end === "crash" ? 0 : 1);
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(end === "crash" ? 1 : 0);
    f.db.close();
  });

  it("does not revive a failed launch stopped by rig down when a peer is launched later", async () => {
    // Given a rolled-back launch subsequently marked stopped by rig teardown.
    const f = fixture({ status: "superseded" });
    f.db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE id = 's1'").run();
    f.setLiveSessions(["dev-rev@fleet"]);
    // When pending work wakes the stopped seat after a peer has come back.
    f.starter.notify("dev.impl@fleet");
    await flush();
    // Then explicit stop intent wins over retryable launch history.
    expect(f.launches).toHaveLength(0);
    expect(classifyColdStartStop(f.db, "n1").kind).toBe("intentional");
    f.db.close();
  });

  it("never cold-starts when the seat's tmux session is live", async () => {
    const f = fixture();
    f.setLiveSessions(["dev-impl@fleet", "dev-rev@fleet"]);
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("leaves the seat alone when its tmux probe cannot establish absence (fail closed)", async () => {
    const f = fixture();
    f.deps.probeSession = async name => {
      if (name === "dev-impl@fleet") return { state: "transport_unavailable", cause: "no server running on /tmp/nope" };
      return { state: "present" }; // a peer is live, so only the target probe failure can block the launch
    };
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs.some(line => line.includes("probe"))).toBe(true);
    f.db.close();
  });

  it.each(["stop", "opt-out", "identity"])("rechecks %s after awaited probes and before launch", async change => {
    const f = fixture();
    f.deps.probeSession = async name => {
      if (name !== "dev-rev@fleet") return { state: "absent" };
      if (change === "stop") f.db.prepare("UPDATE sessions SET intentionally_stopped=1 WHERE id='s1'").run();
      if (change === "opt-out") f.setRecipe(specWith({ member: false }));
      if (change === "identity") f.db.prepare("UPDATE nodes SET logical_id='dev.replacement' WHERE id='n1'").run();
      return { state: "present" };
    };
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("rechecks a stop committed while waiting for the lifecycle lease", async () => {
    const f = fixture();
    const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
    f.deps.deliveryGuard = guard;
    let release = (): void => {};
    let holding = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const stopping = guard.lifecycle(["n1"], async () => {
      holding = true;
      await gate;
      f.db.prepare("UPDATE sessions SET intentionally_stopped=1 WHERE id='s1'").run();
    });
    await vi.waitFor(() => expect(holding).toBe(true));
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    release();
    await stopping;
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("keeps rig-down deferred: no other live seat means no launch", async () => {
    const f = fixture();
    f.setLiveSessions([]);
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs.some(line => line.includes("rig down"))).toBe(true);
    f.db.close();
  });

  it("leaves an opted-in single-seat rig dormant without a live peer", async () => {
    const f = fixture();
    f.db.prepare("DELETE FROM nodes WHERE id='n2'").run();
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.ledger()).toBeUndefined();
    f.db.close();
  });

  it("opens the next attempt exactly at the named minimum interval", async () => {
    const f = fixture();
    let now = Date.now();
    f.deps.now = () => new Date(now);
    f.starter.notify("dev.impl@fleet", {});
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    now += COLD_START_MIN_INTERVAL_MS - 1;
    f.starter.notify("dev.impl@fleet", {});
    await flush();
    expect(f.launches).toHaveLength(1);
    now += 1;
    f.starter.notify("dev.impl@fleet", {});
    await vi.waitFor(() => expect(f.launches).toHaveLength(2));
    f.db.close();
  });

  it("finds a live sixth peer after five stale running peers", async () => {
    const f = fixture();
    for (let i = 3; i <= 7; i++) {
      f.db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES (?,'r1',?,'pi')").run(`n${i}`, `dev.peer${i}`);
      f.db.prepare("INSERT INTO sessions(id,node_id,session_name,status) VALUES (?,?,?,'running')")
        .run(`s${i}`, `n${i}`, `dev-peer${i}@fleet`);
    }
    const probe = vi.fn(f.deps.probeSession);
    f.deps.probeSession = probe;
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    // 7 in the pre-lease proof plus the 6-peer in-lease recheck (B).
    expect(probe).toHaveBeenCalledTimes(13);
    expect(probe).toHaveBeenLastCalledWith("dev-rev@fleet");
    f.db.close();
  });

  it("stops after repeated failed attempts (failed starts do not loop)", async () => {
    const f = fixture();
    f.deps.launchSingleNode = async () => ({ ok: false, code: "no_usable_snapshot", message: "no snapshot" });
    const starter = new SeatColdStarter(f.deps);
    const startedAt = Date.now();
    for (let round = 0; round < 4; round++) {
      f.deps.now = () => new Date(startedAt + round * COLD_START_MIN_INTERVAL_MS);
      // Age out the interval gate between rounds; failures accumulate.
      f.db.prepare("UPDATE seat_cold_starts SET last_attempt_at = ? WHERE node_id = 'n1'")
        .run(new Date(Date.now() - COLD_START_MIN_INTERVAL_MS * 2).toISOString());
      starter.notify("dev.impl@fleet");
      await flush();
    }
    const row = f.ledger();
    expect(row?.consecutive_failures).toBe(3);
    expect(row?.last_outcome).toBe("failed:no snapshot");
    expect(f.logs.some(line => line.includes("too many consecutive failed attempts"))).toBe(true);
    f.db.close();
  });

  it("a successful launch resets the failure count", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures) VALUES ('n1',?,'failed:test',2)")
      .run(new Date(Date.now() - COLD_START_MIN_INTERVAL_MS * 2).toISOString());
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    expect(f.ledger()).toEqual({ last_outcome: "resumed", consecutive_failures: 0 });
    f.db.close();
  });

  it("allows cold start after an operator repairs and runs a capped seat", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures) VALUES ('n1',?,'failed:test',3)")
      .run(new Date(Date.now() - COLD_START_MIN_INTERVAL_MS * 2).toISOString());
    f.setLiveSessions(["dev-impl@fleet", "dev-rev@fleet"]);
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.ledger()?.consecutive_failures).toBe(0);
    f.setLiveSessions(["dev-rev@fleet"]);
    f.deps.now = () => new Date(Date.now() + 1001);
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.db.close();
  });

  it("does not expire a failure cap by time; only observed liveness clears it", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures) VALUES ('n1',?,'failed:test',3)")
      .run(new Date(Date.now() - 60 * 60_000).toISOString());
    f.starter.notify("dev.impl@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    expect(f.logs.some(line => line.includes("too many consecutive failed attempts"))).toBe(true);
    f.db.close();
  });

  it("ignores non-seat destinations", async () => {
    const f = fixture();
    f.starter.notify("someone@external");
    f.starter.notify("no-such-seat@fleet");
    await flush();
    expect(f.launches).toHaveLength(0);
    f.db.close();
  });

  it("deduplicates refusal resolution, probes and logging until the short TTL expires", async () => {
    const f = fixture();
    let now = Date.now();
    f.deps.now = () => new Date(now);
    f.setLiveSessions([]);
    const recipe = vi.fn(f.deps.getNodeLaunchRecipe);
    const probe = vi.fn(f.deps.probeSession);
    f.deps.getNodeLaunchRecipe = recipe;
    f.deps.probeSession = probe;
    f.starter.notify("dev.impl@fleet");
    await flush();
    f.starter.notify("dev-impl@fleet");
    await flush();
    expect(recipe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(f.logs).toHaveLength(1);
    now += 1001;
    f.setLiveSessions(["dev-rev@fleet"]);
    f.starter.notify("dev.impl@fleet");
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.db.close();
  });

  it("rechecks liveness on the next drain pass without waiting for the TTL", async () => {
    const f = fixture();
    let now = Date.now();
    f.deps.now = () => new Date(now);
    f.setLiveSessions([]);
    const recipe = vi.fn(f.deps.getNodeLaunchRecipe);
    const probe = vi.fn(f.deps.probeSession);
    f.deps.getNodeLaunchRecipe = recipe;
    f.deps.probeSession = probe;
    const pass = {};
    f.starter.notify("dev.impl@fleet", pass);
    await flush();
    now += 1001;
    f.starter.notify("dev-impl@fleet", pass);
    await flush();
    expect(recipe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(f.logs).toHaveLength(1);
    f.setLiveSessions(["dev-rev@fleet"]);
    f.starter.notify("dev.impl@fleet", {});
    await vi.waitFor(() => expect(f.launches).toHaveLength(1));
    f.db.close();
  });
});

describe("classifyColdStartStop (#2829 slice 1)", () => {
  it("reports a seat that never ran as dormant", () => {
    const f = fixture();
    f.db.prepare("DELETE FROM sessions WHERE node_id = 'n1'").run();
    expect(classifyColdStartStop(f.db, "n1")).toEqual({ kind: "dormant" });
    f.db.close();
  });

  it("reports an observed exit (no stop intent) as dormant", () => {
    const f = fixture();
    expect(classifyColdStartStop(f.db, "n1")).toEqual({ kind: "dormant" });
    f.db.close();
  });
});

describe("cold-start continuity outcomes (#2829 slice 1)", () => {

  it("does not treat an awaiting-decision result as a launch", async () => {
    expect(classifyColdStartLaunch("dev.impl", {
      ok: true,
      launched: [{ logicalId: "dev.impl", status: "awaiting-decision", error: "no resume token" }],
    })).toEqual({ kind: "awaiting_decision", error: "no resume token" });
  });

  it("reads resumed, fresh-primed and already-running distinctly", async () => {
    expect(classifyColdStartLaunch("dev.impl", { ok: true, launched: [{ logicalId: "dev.impl", status: "resumed" }] }))
      .toEqual({ kind: "resumed" });
    expect(classifyColdStartLaunch("dev.impl", { ok: true, launched: [{ logicalId: "dev.impl", status: "fresh-primed" }] }))
      .toEqual({ kind: "fresh_primed" });
    expect(classifyColdStartLaunch("dev.impl", { ok: true, alreadyRunning: [{ logicalId: "dev.impl" }] }))
      .toEqual({ kind: "already_running" });
  });

  it("fails closed when the door reports no outcome for the seat", async () => {
    expect(classifyColdStartLaunch("dev.impl", { ok: true }).kind).toBe("failed");
    expect(classifyColdStartLaunch("dev.impl", { ok: false, code: "no_usable_snapshot", message: "no snapshot" }))
      .toEqual({ kind: "failed", error: "no snapshot" });
  });
});

// #3173 review round 2: a guard refusal raised before the launch callback (a draft in
// the input box, a target that changed) is not a failed launch and must not increment
// consecutive_failures — otherwise a repeatedly-refusing seat caps itself out and stays
// blocked even after the refusal clears.
it("does not count pre-launch lifecycle refusals as failed launches", async () => {
  const f = fixture();
  const guardError = (code: string) => { const e = new Error(code); (e as { code?: string }).code = code; return e; };
  f.deps.deliveryGuard = { lifecycle: async () => { throw guardError("draft_aware_lifecycle"); } } as never;
  for (let attempt = 0; attempt < 5; attempt++) {
    f.starter.notify("dev.impl@fleet");
    await flush();
  }
  const row = f.ledger();
  expect(row?.consecutive_failures ?? 0).toBe(0);
  expect(row?.last_outcome).toContain("refused:draft_aware_lifecycle");
  // A refusal is not a launch: the door never ran.
  expect(f.launches).toHaveLength(0);
  f.db.close();
});

// #3173 review round 3 (A): a person's fix-and-relaunch creates a session newer than the
// ledger's last attempt — that must clear the cap, or the seat stays cold-start-blocked
// for good (eligibility never observes a seat a person launched while it runs).
it("clears the failure cap when a newer session shows a person relaunched the seat", async () => {
  const f = fixture();
  f.deps.launchSingleNode = async () => ({ ok: false, code: "no_usable_snapshot", message: "no snapshot" });
  const starter = new SeatColdStarter(f.deps);
  const startedAt = Date.now();
  for (let round = 0; round < 4; round++) {
    f.deps.now = () => new Date(startedAt + round * COLD_START_MIN_INTERVAL_MS);
    // Age the last attempt backward past the interval gate so each round counts a failure.
    f.db.prepare("UPDATE seat_cold_starts SET last_attempt_at = ? WHERE node_id = 'n1'")
      .run(new Date(startedAt + round * COLD_START_MIN_INTERVAL_MS - 2 * COLD_START_MIN_INTERVAL_MS).toISOString());
    starter.notify("dev.impl@fleet");
    await flush();
  }
  expect(f.ledger()?.consecutive_failures).toBe(3);

  // The person repairs and relaunches: a session newer than the last attempt appears.
  f.db.prepare(`INSERT INTO sessions(id,node_id,session_name,status,created_at)
    VALUES ('sn','n1','dev-impl@fleet','exited', datetime('now', '+10 minutes'))`).run();
  f.deps.now = () => new Date(startedAt + 5 * COLD_START_MIN_INTERVAL_MS);
  f.deps.launchSingleNode = async () => ({ ok: true, launched: [{ logicalId: "dev.impl", status: "resumed" }] });
  starter.notify("dev.impl@fleet");
  await flush();
  // The cap no longer refuses: the launch went through.
  expect(f.ledger()?.last_outcome).toBe("resumed");
  f.db.close();
});

// #3173 review round 3 (B): the live-peer proof ran before the lease, and the attempt can
// wait behind queued sends. A `rig down` in that window must not leave a reviving seat in
// a rig that was taken down — the positive eligibility is rechecked under the lease.
it("refuses when the rig goes down while the attempt waits under the lease", async () => {
  const f = fixture();
  let peerLive = true;
  let probes = 0;
  f.deps.probeSession = async (name: string) => {
    probes += 1;
    // The target is absent throughout; the peer is live for the pre-lease proof only.
    if (name !== "dev-rev@fleet") return { state: "absent" };
    return { state: peerLive ? "present" : "absent" };
  };
  const startedAt = Date.now();
  f.deps.now = () => new Date(startedAt);
  // Park the launch behind a draft-sized lease: the guard holds the lease while the
  // "down" happens (peerLive flips after the pre-lease proof consumed its probe).
  const inner = f.deps.deliveryGuard.lifecycle.bind(f.deps.deliveryGuard);
  f.deps.deliveryGuard = {
    lifecycle: async (ids, fn) => inner(ids, async () => {
      peerLive = false;
      return fn();
    }),
  } as never;
  void probes;
  f.starter.notify("dev.impl@fleet");
  await flush();
  expect(f.launches).toHaveLength(0);
  expect(f.logs.some(line => line.includes("rig down"))).toBe(true);
  f.db.close();
});
