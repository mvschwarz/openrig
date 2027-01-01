import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import * as reconcilerModule from "../src/domain/reconciler.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import type { ProcessTableRow } from "../src/domain/process-table.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";

// A starting daemon that can't see its seats' tmux server (it didn't inherit their TMUX) must not read "not on my
// server" as "gone": while a seat's recorded process still runs, the session is left as it was, so the kernel doesn't
// relaunch duplicates and supersede the live seats. Without that evidence, as after a reboot, it detaches as before.

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** ps's lstart, local time, as the process table reports a start time. */
const lstart = (d: Date) => `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} `
  + `${[d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":")} ${d.getFullYear()}`;

const OBSERVED = new Date("2026-10-24T04:40:00.000Z");
const BEFORE = new Date(OBSERVED.getTime() - 10 * 60_000);
const AFTER = new Date(OBSERVED.getTime() + 60_000);
const LATER = new Date(OBSERVED.getTime() + 5 * 60_000);
const SERVER = "tmux -S /tmp/seats.sock new-session -d -s anchor";
const row = (pid: number, ppid: number, startedAt: Date, command: string): ProcessTableRow =>
  ({ pid, ppid, pgid: pid, tpgid: -1, executableName: command.split(" ")[0]!, startedAt: lstart(startedAt), command });

const noServer = { probeSession: async () => ({ state: "transport_unavailable" as const }) } as unknown as TmuxAdapter;
/** The restarted daemon's identity poll, on a server where none of the seats' sessions exist. */
const blindPoll = { listSessions: async () => [] } as unknown as ConstructorParameters<typeof SeatIdentityReconciler>[0]["tmux"];

describe("startup reconcile: a seat on a tmux server this daemon can't see", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let rigId: string;
  let sessionId: string;
  let nodeId: string;
  beforeEach(() => {
    db = createFullTestDb();
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("demo");
    const node = rigRepo.addNode(rig.id, "advisor.lead", { role: "advisor" });
    const session = sessionRegistry.registerSession(node.id, "advisor-lead@demo");
    sessionRegistry.updateStatus(session.id, "running");
    rigId = rig.id;
    sessionId = session.id;
    nodeId = node.id;
    new SeatIdentityStore(db).upsert({
      nodeId: node.id, verdict: "verified", evidenceSource: null, reason: null,
      evidence: { registeredPane: "%1", observedPid: 4242, observedPanePid: 4241, observedCommand: "claude", matchedLayer: 1 },
      sessionName: "advisor-lead@demo", observedAt: OBSERVED.toISOString(),
    });
  });
  afterEach(() => db.close());

  const reconcile = (readProcesses: () => Promise<ProcessTableRow[]>, tmuxAdapter: TmuxAdapter = noServer) =>
    new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter, readProcesses }).reconcile(rigId);
  const status = () => sessionRegistry.getSessionsForRig(rigId)[0]!.status;
  const detachedEvents = () => (db.prepare("SELECT count(*) AS n FROM events WHERE type = 'session.detached'").get() as { n: number }).n;

  it("leaves it as it was while its recorded process still runs, and names that process's parent", async () => {
    const result = await reconcile(async () => [row(4241, 900, BEFORE, "claude"), row(900, 1, BEFORE, SERVER)]);
    expect(result).toMatchObject({ checked: 1, detached: 0,
      unseen: [{ sessionId, sessionName: "advisor-lead@demo", pid: 4241, parent: { pid: 900, command: SERVER } }] });
    expect(status()).toBe("running");
    expect(detachedEvents()).toBe(0);
  });

  it("does the same when the server it looked at runs but doesn't have the session", async () => {
    const absent = { probeSession: async () => ({ state: "absent" as const }) } as unknown as TmuxAdapter;
    const result = await reconcile(async () => [row(4241, 900, BEFORE, "claude")], absent);
    expect(result).toMatchObject({ detached: 0, unseen: [{ pid: 4241, parent: null }] });
    expect(status()).toBe("running");
  });

  it.each([
    ["after a reboot nothing recorded is running", async () => [row(77, 1, AFTER, "bash")]],
    ["a recorded pid now belongs to a process that started after the observation", async () => [row(4241, 1, AFTER, "bash"), row(4242, 1, AFTER, "bash")]],
    ["the process table can't be read", async () => { throw new Error("ps failed"); }],
  ] as Array<[string, () => Promise<ProcessTableRow[]>]>)("detaches as before when %s", async (_why, readProcesses) => {
    const result = await reconcile(readProcesses);
    expect(result).toMatchObject({ detached: 1, unseen: [] });
    expect(status()).toBe("detached");
    expect(detachedEvents()).toBe(1);
  });

  it("detaches as before when the recorded process belongs to an earlier session of the seat", async () => {
    db.prepare("UPDATE seat_identity_verdicts SET session_name = 'advisor-lead-old@demo'").run();
    const result = await reconcile(async () => [row(4241, 900, BEFORE, "claude")]);
    expect(result).toMatchObject({ detached: 1, unseen: [] });
  });

  describe("on a second restart, after the restarted daemon's own identity poll couldn't see the seat", () => {
    const running = async () => [row(4241, 900, BEFORE, "claude"), row(900, 1, BEFORE, SERVER)];
    const firstRestartThenPoll = async () => {
      expect(await reconcile(running)).toMatchObject({ detached: 0, unseen: [{ pid: 4241 }] });
      await new SeatIdentityReconciler({ db, tmux: blindPoll, now: () => LATER }).reconcileAll();
      // The current verdict stays honest: the poll saw nothing and records no pid.
      expect(new SeatIdentityStore(db).getForNode(nodeId)).toMatchObject({
        verdict: "tmux_unavailable", observedAt: LATER.toISOString(), evidence: { observedPid: null } });
    };

    it("still leaves it as it was while its last observed process runs", async () => {
      await firstRestartThenPoll();
      expect(await reconcile(running)).toMatchObject({ detached: 0, unseen: [{ pid: 4241, parent: { pid: 900 } }] });
      expect(status()).toBe("running");
      expect(detachedEvents()).toBe(0);
    });

    it("detaches once that process is gone", async () => {
      await firstRestartThenPoll();
      expect(await reconcile(async () => [row(900, 1, BEFORE, SERVER)])).toMatchObject({ detached: 1, unseen: [] });
      expect(status()).toBe("detached");
    });

    it("finds the seat again once the daemon looks at the seats' own server", async () => {
      await firstRestartThenPoll();
      const present = { probeSession: async () => ({ state: "present" as const }) } as unknown as TmuxAdapter;
      expect(await reconcile(running, present)).toMatchObject({ checked: 1, detached: 0, unseen: [] });
      expect(status()).toBe("running");
    });
  });
});

const { otherHomeSessionNotice } = reconcilerModule as typeof reconcilerModule & {
  otherHomeSessionNotice: (other: { sessionName: string; home: string }, opts: { stillRunsElsewhere: boolean; nativeWindows: boolean }) => string };

// Every OpenRig home names a seat's session the same way (`advisor-lead@kernel` in each home's kernel), so a daemon on a tmux
// server another home also uses can find that home's session under its own seat's name. Taking it for its own seat would have
// this home's kernel read as running on the other home's agents and type into them. The OPENRIG_HOME in the session's own
// environment says which home started it.
describe("startup reconcile: another OpenRig home's session under this seat's name", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let rigId: string;
  let sessionId: string;
  let homes: string;
  beforeEach(() => {
    homes = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-namesake-")));
    for (const home of ["a", "b"]) fs.mkdirSync(path.join(homes, home));
    db = createFullTestDb();
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    const rig = new RigRepository(db).createRig("kernel");
    const node = new RigRepository(db).addNode(rig.id, "advisor.lead", { role: "advisor" });
    const session = sessionRegistry.registerSession(node.id, "advisor-lead@kernel");
    sessionRegistry.updateStatus(session.id, "running");
    rigId = rig.id;
    sessionId = session.id;
    new SeatIdentityStore(db).upsert({
      nodeId: node.id, verdict: "verified", evidenceSource: null, reason: null,
      evidence: { registeredPane: "%0", observedPid: 4242, observedPanePid: 4241, observedCommand: "claude", matchedLayer: 1 },
      sessionName: "advisor-lead@kernel", observedAt: OBSERVED.toISOString(),
    });
  });
  afterEach(() => { db.close(); fs.rmSync(homes, { recursive: true, force: true }); });

  /** A server that shows the seat's session name, started by `owner` (the OPENRIG_HOME in that session's own environment). */
  const serverWith = (owner: () => string | undefined) => {
    // An owner that throws is an environment that can't be read.
    const getSessionEnv = vi.fn(async (_session: string, _key: string) => owner());
    return { getSessionEnv, tmux: { probeSession: async () => ({ state: "present" as const }), getSessionEnv } as unknown as TmuxAdapter };
  };
  const reconcile = (tmuxAdapter: TmuxAdapter, readProcesses: () => Promise<ProcessTableRow[]>, home: string | null = path.join(homes, "b")) =>
    new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter, readProcesses }).reconcile(rigId, home ? { home } : undefined);
  const status = () => sessionRegistry.getSessionsForRig(rigId)[0]!.status;
  const afterReboot = async () => [row(77, 1, AFTER, "bash")];
  const stillRunning = async () => [row(4241, 900, BEFORE, "claude"), row(900, 1, BEFORE, SERVER)];

  it("isn't this seat: after a reboot it's detached like a session the server doesn't show, and named with its home", async () => {
    const { tmux, getSessionEnv } = serverWith(() => path.join(homes, "a"));
    expect(await reconcile(tmux, afterReboot)).toMatchObject({ checked: 1, detached: 1, unseen: [],
      otherHome: [{ sessionId, sessionName: "advisor-lead@kernel", home: path.join(homes, "a") }] });
    expect(getSessionEnv.mock.calls).toEqual([["advisor-lead@kernel", "OPENRIG_HOME"]]);
    expect(status()).toBe("detached");
  });

  it("isn't this seat either while this seat's recorded process still runs: left as it was, as an unseen seat is", async () => {
    const { tmux } = serverWith(() => path.join(homes, "a"));
    expect(await reconcile(tmux, stillRunning)).toMatchObject({ detached: 0, unseen: [{ sessionId, pid: 4241 }],
      otherHome: [{ sessionId, home: path.join(homes, "a") }] });
    expect(status()).toBe("running");
  });

  // Another home's namesake isn't proof this seat is gone: with the process table unreadable, nothing shows this seat's
  // process either way, so the row stays as it was, reported undetermined, rather than detached for good.
  it("isn't this seat, and a process table that can't be read leaves this seat's row as it was, undetermined", async () => {
    const { tmux } = serverWith(() => path.join(homes, "a"));
    const result = await reconcile(tmux, async () => { throw new Error("ps failed"); });
    expect(result).toMatchObject({ detached: 0, otherHome: [{ sessionId, home: path.join(homes, "a") }],
      undetermined: [{ sessionId, cause: "the process table couldn't be read" }] });
    expect(status()).toBe("running");
  });

  // A Linux table that hides this seat's recorded processes from this user (hidepid) doesn't show them gone: behind another
  // home's namesake, the row stays as it was, undetermined, rather than detached for good.
  it("isn't this seat, and recorded processes hidden from this user leave its row as it was, undetermined", async () => {
    const { tmux } = serverWith(() => path.join(homes, "a"));
    const result = await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux,
      readProcesses: afterReboot, readProcessCensus: async () => ({ rows: await afterReboot(), permissionHiddenPids: [4241] }) } as never)
      .reconcile(rigId, { home: path.join(homes, "b") });
    expect(result).toMatchObject({ detached: 0, undetermined: [{ sessionId, cause: "the process table couldn't be read" }] });
    expect(status()).toBe("running");
  });

  // I8G0a: the recorded process and the hidden pids come from one census. Here the table read first hides the seat's process
  // and a later census shows it running: read separately, the seat read gone (nothing running, nothing hidden) and detached.
  it("reads the recorded process and the hidden pids from one census, so a live seat isn't detached between two samples", async () => {
    const { tmux } = serverWith(() => path.join(homes, "a"));
    const result = await new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux,
      readProcesses: afterReboot, readProcessCensus: async () => ({ rows: await stillRunning(), permissionHiddenPids: [] }) } as never)
      .reconcile(rigId, { home: path.join(homes, "b") });
    expect(result).toMatchObject({ detached: 0 });
    expect(status()).toBe("running");
  });

  it.each([
    ["this home's", (b: string) => b],
    ["this home's, spelled through a symlink", (b: string) => { const link = `${b}-link`; if (process.platform !== "win32") fs.symlinkSync(b, link); return process.platform === "win32" ? b : link; }],
    ["one naming no home", () => undefined],
    ["one naming a home that isn't here", (b: string) => path.join(path.dirname(b), "moved-away")],
    ["one whose environment can't be read", () => new Error("Cannot read the session's launch environment.")],
  ] as Array<[string, (b: string) => string | undefined | Error]>)("%s stays this seat, as before", async (_which, owner) => {
    const value = owner(path.join(homes, "b"));
    const { tmux } = serverWith(() => { if (value instanceof Error) throw value; return value; });
    const result = await reconcile(tmux, afterReboot);
    expect(result).toMatchObject({ checked: 1, detached: 0, unseen: [] });
    expect(result.otherHome).toBeUndefined();
    expect(status()).toBe("running");
  });

  // A case-insensitive volume (macOS's default), a firmlink or a bind mount: two spellings of one folder, which realpath keeps
  // apart. Modelled on Linux by making the other spelling exist as the same folder (same dev and ino) through stubs, since a
  // case-sensitive volume can't show it and a symlink is already resolved.
  it("this home spelled another way, the same folder underneath, stays this seat", async () => {
    const b = path.join(homes, "b"), spelled = path.join(homes, "B");
    const exists = fs.existsSync, stat = fs.statSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => p === spelled || exists(p));
    vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => stat(p === spelled ? b : p, o)) as unknown as typeof fs.statSync);
    const { tmux } = serverWith(() => spelled);
    let result: Awaited<ReturnType<typeof reconcile>>;
    try { result = await reconcile(tmux, afterReboot); } finally { vi.restoreAllMocks(); }
    expect(result).toMatchObject({ checked: 1, detached: 0, unseen: [] });
    expect(result.otherHome).toBeUndefined();
    expect(status()).toBe("running");
  });

  it("the startup log gives the isolation step only for a seat it detached; an unseen one is pointed to its own line", () => {
    expect(typeof otherHomeSessionNotice).toBe("function");
    const other = { sessionName: "advisor-lead@kernel", home: "/homes/a" };
    const lead = "startup reconcile: the tmux session advisor-lead@kernel on this daemon's tmux server was started by another OpenRig "
      + "home (/homes/a), so it isn't this home's seat; this home's seat is treated as not on this server.";
    expect(otherHomeSessionNotice(other, { stillRunsElsewhere: false, nativeWindows: false })).toBe(`${lead} Every home uses the same `
      + "session names, so two homes on one tmux server can't both run this seat. Give this home its own tmux server: rig config set "
      + "terminal.tmux_server isolated, then restart the daemon (an OPENRIG_TMUX_SERVER set where the daemon starts wins over this setting: change it there instead).");
    expect(otherHomeSessionNotice(other, { stillRunsElsewhere: true, nativeWindows: false })).toBe(`${lead} Its last observed process `
      + "still runs, so this home's seat is on another tmux server: the line for it below says what to do.");
    expect(otherHomeSessionNotice(other, { stillRunsElsewhere: false, nativeWindows: true })).toBe(`${lead} Every home uses the same `
      + "session names, so two homes on one tmux server can't both run this seat. Run one of the two homes at a time on this machine.");
  });

  it("reads no session environment without the home (the reconciles a running daemon makes for one seat)", async () => {
    const { tmux, getSessionEnv } = serverWith(() => path.join(homes, "a"));
    expect(await reconcile(tmux, afterReboot, null)).toMatchObject({ detached: 0, unseen: [] });
    expect(getSessionEnv).not.toHaveBeenCalled();
    expect(status()).toBe("running");
  });
});

const { startupServerMismatchNote } = reconcilerModule as typeof reconcilerModule & {
  startupServerMismatchNote: (found: { unseen: Array<{ sessionName: string }>; otherHome: Array<{ sessionName: string; home: string }> },
    socket?: string) => string | undefined };

// What `rig status` says under its Kernel line when this start's reconcile found this home's seats aren't on the daemon's
// tmux server: a kernel the daemon can't see still read "ready", with nothing to say its capture, transcripts and input
// reached another home's sessions of the same names.
describe("rig status: this home's seats that aren't on the daemon's tmux server", () => {
  it("names the seats and the other home, and says what capture, input and transcripts reach", () => {
    expect(typeof startupServerMismatchNote).toBe("function");
    expect(startupServerMismatchNote({
      unseen: [{ sessionName: "infra-alpha@pair" }],
      otherHome: [{ sessionName: "infra-alpha@pair", home: "/homes/b" }],
    }, "/tmp/tmux-1000/openrig-b")).toBe("At this daemon's start, this home's seat infra-alpha@pair wasn't on its tmux server "
      + "(/tmp/tmux-1000/openrig-b), though its process still ran: it's probably on another tmux server, which this daemon doesn't "
      + "reach. Restart the daemon from inside that tmux server, or with TMUX set to it; while any of this home's seats still run on "
      + "this daemon's tmux server, a restart keeps it, so stop those seats first. A home on a tmux server of its own "
      + "(terminal.tmux_server isolated) keeps it whatever TMUX says: run rig config set terminal.tmux_server inherit first. "
      + "If OPENRIG_TMUX_SERVER sets isolation where the daemon starts, change it to inherit there instead. "
      + "The session infra-alpha@pair on this "
      + "daemon's tmux server was started by another OpenRig home (/homes/b): rig capture and input by that name reach the other "
      + "home's seat, not this home's, and this home's transcripts leave it out.");
  });

  it("lists a few seats by name and counts the rest", () => {
    const names = ["a@k", "b@k", "c@k", "d@k", "e@k"];
    expect(startupServerMismatchNote({ unseen: names.map((sessionName) => ({ sessionName })), otherHome: [] }))
      .toBe("At this daemon's start, 5 of this home's seats (a@k, b@k, c@k and 2 more) weren't on its tmux server, though their "
        + "processes still ran: they're probably on another tmux server, which this daemon doesn't reach. Restart the daemon "
        + "from inside that tmux server, or with TMUX set to it; while any of this home's seats still run on this daemon's tmux "
        + "server, a restart keeps it, so stop those seats first. A home on a tmux server of its own (terminal.tmux_server "
        + "isolated) keeps it whatever TMUX says: run rig config set terminal.tmux_server inherit first. If OPENRIG_TMUX_SERVER "
        + "sets isolation where the daemon starts, change it to inherit there instead.");
    expect(startupServerMismatchNote({ unseen: [], otherHome: [{ sessionName: "a@k", home: "/h/1" }, { sessionName: "b@k", home: "/h/2" }] }))
      .toBe("The sessions a@k, b@k on this daemon's tmux server were started by another OpenRig home (/h/1, /h/2): rig capture "
        + "and input by those names reach the other home's seats, not this home's, and this home's transcripts leave them out.");
  });

  it("says nothing when every seat was where the daemon looked", () => {
    expect(startupServerMismatchNote({ unseen: [], otherHome: [] })).toBeUndefined();
  });
});
