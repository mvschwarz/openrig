// rig ps --nodes and rig doctor name a running seat whose rig command isn't the daemon's. The inventory reads only the
// seat's launch record and file metadata; doctor's report reads a seat without a record from its processes, and adds the
// rig it read to a Claude record naming that same process. Fixtures are temp folders with real symlinks, never the real
// home, and no PATH here names a system folder.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { getNodeInventory, getNodeInventoryForAllRigs } from "../src/domain/node-inventory.js";
import { seatRigLinkPath } from "../src/domain/seat-launch-environment.js";
import { setDaemonRigCliForTest } from "../src/domain/seat-rig-cli.js";
import { readSeatRigCliReport } from "../src/domain/seat-rig-cli-report.js";
import type { ClaudeLaunchRecord } from "../src/domain/claude-launch-record.js";
import type { ProcessTableRow } from "../src/domain/process-table.js";
import type { NativeProcessLaunch } from "../src/domain/native-process-arguments.js";

// The shared process table and a census begun now, as the report reads them when it's given no reader of its own (as the
// daemon's route calls it). A test can stand in for either; otherwise each is the real read.
const processTable = vi.hoisted(() => ({ shared: null as null | (() => ProcessTableRow[]), now: null as null | (() => ProcessTableRow[]) }));
vi.mock("../src/domain/process-table.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/process-table.js")>();
  return {
    ...actual,
    readProcessTable: () => (processTable.shared ? Promise.resolve(processTable.shared()) : actual.readProcessTable()),
    readProcessTableCensusNow: () => (processTable.now ? Promise.resolve({ rows: processTable.now(), permissionHiddenPids: [] }) : actual.readProcessTableCensusNow()),
  };
});

let db: Database.Database | undefined;
const roots: string[] = [];
afterEach(() => {
  processTable.shared = null;
  processTable.now = null;
  setDaemonRigCliForTest();
  db?.close();
  db = undefined;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const STARTED = "Fri Jan  1 00:00:00 2100";

/** A temp OpenRig home, an older and a newer CLI install, an ordinary bin folder whose `rig` links to the older one (as
 *  a managed launch's PATH finds it), a folder with no `rig`, and the daemon reading the newer install as its own. */
function installs() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-seat-rig-inventory-")));
  roots.push(root);
  const home = path.join(root, "home");
  const install = (folder: string, version: string): string => {
    const pkg = path.join(root, folder, "cli");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version, bin: { rig: "dist/index.js" } }));
    const entry = path.join(pkg, "dist", "index.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
    return entry;
  };
  const OLD = install("old", "0.7.27");
  const NEW = install("new", "0.8.4");
  const link = (cli: string): string => {
    const at = seatRigLinkPath(home, cli);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(cli, at);
    return at;
  };
  const oldBin = path.join(root, "tools", "bin");
  fs.mkdirSync(oldBin, { recursive: true });
  fs.symlinkSync(OLD, path.join(oldBin, "rig"));
  // A bin folder whose `rig` leads to the newer install, as an install added to an earlier PATH folder makes one.
  const newBin = path.join(root, "opt-tools", "bin");
  fs.mkdirSync(newBin, { recursive: true });
  fs.symlinkSync(NEW, path.join(newBin, "rig"));
  const noRig = path.join(root, "no-rig");
  fs.mkdirSync(noRig, { recursive: true });
  setDaemonRigCliForTest({ cli: NEW, openrigHome: home });
  return { home, OLD, NEW, link, oldBinRig: path.join(oldBin, "rig"), newBin, noRig };
}

function launchRecord(pid: number, rig: Partial<ClaudeLaunchRecord> = {}): ClaudeLaunchRecord {
  return { pid, startedAt: STARTED, launcher: null, launcherHow: "test", executable: null, version: null, by: "startup",
    recordedAt: "2100-01-01T00:00:00.000Z", ...rig };
}

/** A rig with running Claude seats: one whose launch recorded an older install's seat link, a managed one whose launch
 *  recorded the older install as the first rig on its PATH, one with no launch record, a stopped one, and two whose records
 *  name their process but no rig (`live`, and `bare`, whose PATH has no rig). */
function rigWithSeats(seatRig: { OLD: string; oldBinRig: string }) {
  db = createFullTestDb();
  const rigs = new RigRepository(db);
  const sessions = new SessionRegistry(db);
  const rig = rigs.createRig("team");
  const seat = (logicalId: string, sessionName: string, status: string, record?: ClaudeLaunchRecord, runtime = "claude-code") => {
    const node = rigs.addNode(rig.id, logicalId, { runtime });
    const session = sessions.registerSession(node.id, sessionName);
    sessions.updateStatus(session.id, status);
    if (record) sessions.recordClaudeLaunch(session.id, record);
    return { node, session };
  };
  seat("dev.old", "dev-old@team", "running", launchRecord(1001, { rigCli: seatRig.OLD, rigVia: "seat-link" }));
  const managed = seat("dev.managed", "dev-managed@team", "running", launchRecord(1003, { rigCli: seatRig.OLD, rigVia: "path", rigPath: seatRig.oldBinRig }));
  seat("dev.none", "dev-none@team", "running");
  seat("dev.stopped", "dev-stopped@team", "exited", launchRecord(1002, { rigCli: seatRig.OLD }));
  const live = seat("dev.live", "dev-live@team", "running", launchRecord(4242));
  const bare = seat("dev.bare", "dev-bare@team", "running", launchRecord(4343));
  return { rig, sessions, live, bare, managed, addSeat: seat };
}

const entryOf = (rigId: string, logicalId: string) => getNodeInventory(db!, rigId).find((entry) => entry.logicalId === logicalId)!;
const nextStep = (seat: string) => `rig seat restart '${seat}' --keep-conversation --reason "<why>" --restart-anyway`;

/** One OS process, started at STARTED unless given. */
const proc = (pid: number, ppid: number, executableName: string, command: string, startedAt = STARTED): ProcessTableRow =>
  ({ pid, ppid, executableName, startedAt, command });

/** Doctor's report over a fixture: each pane's process by tmux target (a pane id or a session name), the process table
 *  (and, when given, what a later read of it returns), each process's environment, and which seats are placed in an
 *  environment guest (default: none; null: the check isn't there). `ownReader: false` gives the report no process reader,
 *  as the daemon's route doesn't. Returns each seat's line and every pid whose environment was read. */
async function liveReport(sessions: SessionRegistry, fixture: { panes: Record<string, number>; rows: ProcessTableRow[];
  rowsAfter?: ProcessTableRow[]; environments: Record<number, Record<string, string>>; guest?: ((nodeId: string) => boolean) | null;
  ownReader?: false }) {
  const read: number[] = [];
  let tableReads = 0;
  const guest = fixture.guest === undefined ? () => false : fixture.guest;
  const report = await readSeatRigCliReport({
    db: db!, sessionRegistry: sessions,
    tmux: { getPanePid: async (target: string) => fixture.panes[target] ?? null, ...(guest ? { seatInEnvironmentGuest: guest } : {}) },
    ...(fixture.ownReader === false ? {} : { readProcesses: async () => (tableReads++ > 0 && fixture.rowsAfter ? fixture.rowsAfter : fixture.rows) }),
    readLaunches: async (pids) => {
      read.push(...pids);
      const launches = new Map<number, NativeProcessLaunch>();
      for (const pid of pids) if (fixture.environments[pid]) launches.set(pid, { argv: [], env: fixture.environments[pid]! });
      return launches;
    },
  });
  return { bySeat: new Map(report.seats.map((seat) => [seat.seat, seat])), read };
}

describe.skipIf(process.platform === "win32")("rig ps --nodes: a running seat's rig command", () => {
  it("is stale for a seat whose launch recorded an older install, through its seat link or its PATH, and unknown with no record", () => {
    const { OLD, NEW, link, oldBinRig } = installs();
    link(OLD);
    const { rig } = rigWithSeats({ OLD, oldBinRig });
    const stale = { state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4" };
    expect(entryOf(rig.id, "dev.old").seatRig).toEqual({ ...stale, nextStep: nextStep("dev.old@team") });
    // A managed launch has no seat link: the first rig on its PATH is followed again, and leads to the older install.
    expect(entryOf(rig.id, "dev.managed").seatRig).toEqual({ ...stale, nextStep: nextStep("dev.managed@team") });
    expect(entryOf(rig.id, "dev.none").seatRig).toEqual({ state: "unknown", cause: "not_recorded", why: expect.stringContaining("launch record") });
    // A record whose launch names its process but no rig is unknown too, never current.
    expect(entryOf(rig.id, "dev.live").seatRig).toMatchObject({ state: "unknown", cause: "not_recorded" });
    expect(entryOf(rig.id, "dev.stopped")).not.toHaveProperty("seatRig");
    // The batched path every rig-wide read uses serves the same.
    expect(getNodeInventoryForAllRigs(db!).get(rig.id)).toEqual(getNodeInventory(db!, rig.id));
  });
});

describe.skipIf(process.platform === "win32")("rig doctor's report of each running seat's rig command", () => {
  it("reads a seat without a recorded rig from its agent's own environment, and adds the rig to that process's launch record", async () => {
    const { OLD, link, oldBinRig, noRig } = installs();
    const oldLink = link(OLD);
    const { rig, sessions, live, bare, managed } = rigWithSeats({ OLD, oldBinRig });
    // Each pane: its shell (pid 100, 200, 300) and, under it, the Claude its launch recorded (pid 4242, 4343, 1003).
    const rows: ProcessTableRow[] = [
      { pid: 100, ppid: 1, executableName: "zsh", startedAt: STARTED, command: "-zsh" },
      { pid: 4242, ppid: 100, executableName: "claude", startedAt: STARTED, command: "claude" },
      { pid: 200, ppid: 1, executableName: "bash", startedAt: STARTED, command: "-bash" },
      { pid: 4343, ppid: 200, executableName: "claude", startedAt: STARTED, command: "claude" },
      { pid: 300, ppid: 1, executableName: "zsh", startedAt: STARTED, command: "-zsh" },
      { pid: 1003, ppid: 300, executableName: "claude", startedAt: STARTED, command: "claude" },
    ];
    const panes: Record<string, number> = { "dev-live@team": 100, "dev-bare@team": 200, "dev-managed@team": 300 };
    const environments: Record<number, Record<string, string>> = {
      4242: { PATH: [path.dirname(oldLink), noRig].join(path.delimiter), OTHER_VALUE: "kept-out-of-the-report" },
      4343: { PATH: noRig },
      // The managed seat's PATH still finds the older install first.
      1003: { PATH: path.dirname(oldBinRig) },
      // The panes' shells carry an older install first on their PATH; they're never read as the agent.
      100: { PATH: path.dirname(oldBinRig) }, 200: { PATH: path.dirname(oldBinRig) }, 300: { PATH: path.dirname(oldBinRig) },
    };
    const read: number[][] = [];
    const report = await readSeatRigCliReport({
      db: db!, sessionRegistry: sessions,
      tmux: { getPanePid: async (name: string) => panes[name] ?? null, seatInEnvironmentGuest: () => false },
      readProcesses: async () => rows,
      readLaunches: async (pids) => {
        read.push(pids);
        const launches = new Map<number, NativeProcessLaunch>();
        for (const pid of pids) if (environments[pid]) launches.set(pid, { argv: ["claude"], env: environments[pid]! });
        return launches;
      },
    });
    const bySeat = new Map(report.seats.map((seat) => [seat.seat, seat]));
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD, seatVersion: "0.7.27" });
    expect(bySeat.get("dev-bare@team")).toEqual({ seat: "dev-bare@team", runtime: "claude-code", read: "none", state: "unknown", cause: "no_rig_on_path", why: "no rig on its PATH" });
    expect(bySeat.get("dev-old@team")).toMatchObject({ read: "launch_record", state: "stale", seatCli: OLD });
    // A seat whose launch found its rig on its PATH is read again live: today's lookup, not the launch's.
    expect(bySeat.get("dev-managed@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-none@team")).toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("pane's process") });
    expect(bySeat.has("dev-stopped@team")).toBe(false);
    expect(report.daemon).toMatchObject({ version: "0.8.4" });
    // Only the agents are read, in one batch, and nothing else from an environment is reported.
    expect(read).toHaveLength(1);
    expect([...read[0]!].sort((a, b) => a - b)).toEqual([1003, 4242, 4343]);
    expect(JSON.stringify(report)).not.toContain("kept-out-of-the-report");
    // The Claude record naming the process gained the rig read, so rig ps reports the seat from its record from now on;
    // a process whose PATH had no rig adds nothing, and a record that names a rig already is kept as it was.
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, startedAt: STARTED, rigCli: OLD, rigVia: "seat-link" });
    expect(sessions.claudeLaunch(bare.session.id)).not.toHaveProperty("rigCli");
    expect(sessions.claudeLaunch(managed.session.id)).toMatchObject({ rigCli: OLD, rigVia: "path", rigPath: oldBinRig });
    expect(entryOf(rig.id, "dev.live").seatRig).toMatchObject({ state: "stale", seatCli: OLD });
  });

  it("reads a seat whose launch found its rig on its PATH again live, so a rig added since to an earlier PATH folder is the one it reports", async () => {
    const { OLD, NEW, oldBinRig, newBin } = installs();
    const { rig, sessions, managed } = rigWithSeats({ OLD, oldBinRig });
    // The launch found the older install's rig; the seat's PATH now has the newer one's in a folder before it.
    const { bySeat } = await liveReport(sessions, {
      panes: { "dev-managed@team": 300 },
      rows: [proc(300, 1, "zsh", "-zsh"), proc(1003, 300, "claude", "claude")],
      environments: { 1003: { PATH: [newBin, path.dirname(oldBinRig)].join(path.delimiter) } },
    });
    expect(bySeat.get("dev-managed@team")).toEqual({ seat: "dev-managed@team", runtime: "claude-code", read: "live", state: "current", cli: NEW, version: "0.8.4" });
    // rig ps keeps the launch's lookup, and the record keeps what the launch found.
    expect(entryOf(rig.id, "dev.managed").seatRig).toMatchObject({ state: "stale", seatCli: OLD });
    expect(sessions.claudeLaunch(managed.session.id)).toMatchObject({ rigCli: OLD, rigVia: "path", rigPath: oldBinRig });
  });

  it("reads a seat live when the record rig ps reports it from found its rig on its PATH, though an earlier session's record is timed later", async () => {
    const { OLD, NEW, link, oldBinRig, newBin } = installs();
    link(OLD);
    const { rig, sessions, addSeat } = rigWithSeats({ OLD, oldBinRig });
    // The seat's earlier session: its launch recorded its seat link at 12:00.
    const seat = addSeat("dev.clock", "dev-clock@team", "exited", launchRecord(5001, { rigCli: OLD, rigVia: "seat-link", recordedAt: "2100-01-01T12:00:00.000Z" }));
    // Its newer session, launched after the clock was set back: a managed launch that found the older install first on its PATH.
    const newer = sessions.registerSession(seat.node.id, "dev-clock@team");
    sessions.updateStatus(newer.id, "running");
    sessions.recordClaudeLaunch(newer.id, launchRecord(5002, { rigCli: OLD, rigVia: "path", rigPath: oldBinRig, recordedAt: "2100-01-01T11:59:00.000Z" }));
    const { bySeat } = await liveReport(sessions, {
      panes: { "dev-clock@team": 700 },
      rows: [proc(700, 1, "zsh", "-zsh"), proc(5002, 700, "claude", "claude")],
      environments: { 5002: { PATH: [newBin, path.dirname(oldBinRig)].join(path.delimiter) } },
    });
    // rig ps reports the seat from its newest session's record, a PATH lookup, so doctor reads the seat's PATH again today.
    expect(entryOf(rig.id, "dev.clock").seatRig).toMatchObject({ state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-clock@team")).toEqual({ seat: "dev-clock@team", runtime: "claude-code", read: "live", state: "current", cli: NEW, version: "0.8.4" });
  });

  it("reads the seat's own bound pane, not the pane its session has active", async () => {
    const { OLD, NEW, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const newLink = link(NEW);
    const { sessions, live } = rigWithSeats({ OLD, oldBinRig });
    sessions.updateBinding(live.node.id, { attachmentType: "tmux", tmuxSession: "dev-live@team", tmuxPane: "%7" });
    // The seat's pane (%7) runs its Claude (4242); another pane of the same session, the active one, runs another (4500).
    const { bySeat } = await liveReport(sessions, {
      panes: { "%7": 100, "dev-live@team": 500 },
      rows: [proc(100, 1, "zsh", "-zsh"), proc(4242, 100, "claude", "claude"), proc(500, 1, "zsh", "-zsh"), proc(4500, 500, "claude", "claude")],
      environments: { 4242: { PATH: path.dirname(oldLink) }, 4500: { PATH: path.dirname(newLink) } },
    });
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, rigCli: OLD, rigVia: "seat-link" });
  });

  it("leaves a seat placed in an environment guest unknown, without reading its processes on this host", async () => {
    const { OLD, NEW, link, oldBinRig } = installs();
    const newLink = link(NEW);
    const { sessions, addSeat } = rigWithSeats({ OLD, oldBinRig });
    const guest = addSeat("dev.guest", "dev-guest@team", "running", undefined, "openshell-claude");
    // Its pane runs the viewer that replaced its shell; the agent itself runs in the guest.
    const { bySeat, read } = await liveReport(sessions, {
      panes: { "dev-guest@team": 600 },
      rows: [proc(600, 1, "node", "node /opt/tools/bin/rig environment connect env-1 --generation g-1")],
      environments: { 600: { PATH: path.dirname(newLink) } },
      guest: (nodeId) => nodeId === guest.node.id,
    });
    expect(bySeat.get("dev-guest@team")).toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("environment guest") });
    expect(read).not.toContain(600);
  });

  it("leaves a seat it would read live unknown, reading no process, when the environment-guest check isn't there", async () => {
    const { OLD, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const { sessions, live } = rigWithSeats({ OLD, oldBinRig });
    // Without the check, the seat's pane could be a guest's viewer, so its processes aren't taken for its agent.
    const { bySeat, read } = await liveReport(sessions, {
      panes: { "dev-live@team": 100 },
      rows: [proc(100, 1, "zsh", "-zsh"), proc(4242, 100, "claude", "claude")],
      environments: { 4242: { PATH: path.dirname(oldLink) } },
      guest: null,
    });
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("environment guest couldn't be read") });
    expect(read).toEqual([]);
    expect(sessions.claudeLaunch(live.session.id)).not.toHaveProperty("rigCli");
    // A seat whose launch recorded its seat link is still reported from that record.
    expect(bySeat.get("dev-old@team")).toMatchObject({ read: "launch_record", state: "stale", seatCli: OLD });
  });

  it("reads only a process it can identify as the seat's agent: a helper beside it is passed over, and a pane with none is unknown", async () => {
    const { OLD, NEW, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const newLink = link(NEW);
    const { sessions, live, addSeat } = rigWithSeats({ OLD, oldBinRig });
    addSeat("dev.codex", "dev-codex@team", "running", undefined, "codex");
    addSeat("dev.runner", "dev-runner@team", "running", undefined, "pi");
    const { bySeat, read } = await liveReport(sessions, {
      panes: { "dev-live@team": 100, "dev-bare@team": 200, "dev-codex@team": 300, "dev-runner@team": 400 },
      rows: [
        // A helper the pane's shell started first, then the seat's Claude, run by node from its npm package.
        proc(100, 1, "zsh", "-zsh"), proc(150, 100, "node", "node /opt/tools/watch.js"),
        proc(4242, 100, "node", "node /opt/tools/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume t"),
        // A pane whose shell runs only a helper.
        proc(200, 1, "bash", "-bash"), proc(250, 200, "sleep", "sleep 600"),
        // A Codex seat's helper, then its Codex.
        proc(300, 1, "zsh", "-zsh"), proc(350, 300, "node", "node /opt/tools/watch.js"), proc(360, 300, "codex", "codex resume t"),
        // A Pi seat: the pane runs its runner itself.
        proc(400, 1, "node", "node /opt/tools/runner.js"),
      ],
      environments: {
        150: { PATH: path.dirname(newLink) }, 4242: { PATH: path.dirname(oldLink) },
        250: { PATH: path.dirname(newLink) },
        350: { PATH: path.dirname(newLink) }, 360: { PATH: path.dirname(oldLink) },
        400: { PATH: path.dirname(oldLink) },
      },
    });
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-bare@team")).toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("identified as its agent") });
    expect(bySeat.get("dev-codex@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-runner@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(read).not.toContain(150);
    expect(read).not.toContain(250);
    expect(read).not.toContain(350);
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, rigCli: OLD });
  });

  it("passes over a helper that only names the agent: node running another script with claude among its arguments, or a process whose name starts with codex", async () => {
    const { OLD, NEW, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const newLink = link(NEW);
    const { sessions, live, addSeat } = rigWithSeats({ OLD, oldBinRig });
    addSeat("dev.codex", "dev-codex@team", "running", undefined, "codex");
    const { bySeat, read } = await liveReport(sessions, {
      panes: { "dev-live@team": 100, "dev-codex@team": 300 },
      rows: [
        // A watcher the pane's shell started first, naming Claude's executable and entry script among its own arguments,
        // then the seat's Claude, run by node from its npm package.
        proc(100, 1, "zsh", "-zsh"),
        proc(150, 100, "node", "node /opt/tools/watch.js /usr/local/bin/claude /opt/tools/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
        proc(4242, 100, "node", "node /opt/tools/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume t"),
        // A Codex seat's helper whose name starts with codex, then its Codex.
        proc(300, 1, "zsh", "-zsh"), proc(350, 300, "codex-helper", "codex-helper --watch"), proc(360, 300, "codex", "codex resume t"),
      ],
      environments: {
        150: { PATH: path.dirname(newLink) }, 4242: { PATH: path.dirname(oldLink) },
        350: { PATH: path.dirname(newLink) }, 360: { PATH: path.dirname(oldLink) },
      },
    });
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-codex@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(read).not.toContain(150);
    expect(read).not.toContain(350);
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, rigCli: OLD });
  });

  it("takes node running Claude itself: npm's claude bin link as its script, or Claude Code's entry script under a node the OS names MainThread", async () => {
    const { OLD, NEW, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const newLink = link(NEW);
    const { sessions, live, bare } = rigWithSeats({ OLD, oldBinRig });
    const { bySeat, read } = await liveReport(sessions, {
      panes: { "dev-live@team": 100, "dev-bare@team": 200 },
      rows: [
        // A helper the pane's shell started first, then the seat's Claude, run by node through npm's bin link.
        proc(100, 1, "zsh", "-zsh"), proc(150, 100, "node", "node /opt/tools/watch.js"),
        proc(4242, 100, "node", "node /usr/local/bin/claude --resume t"),
        // Claude Code's entry script, under a node the OS names MainThread (Linux, Node 24).
        proc(200, 1, "bash", "-bash"),
        proc(4343, 200, "MainThread", "node /opt/tools/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume u"),
      ],
      environments: { 150: { PATH: path.dirname(newLink) }, 4242: { PATH: path.dirname(oldLink) }, 4343: { PATH: path.dirname(oldLink) } },
    });
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-bare@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(read).not.toContain(150);
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, rigCli: OLD });
    expect(sessions.claudeLaunch(bare.session.id)).toMatchObject({ pid: 4343, rigCli: OLD });
  });

  it("is unknown, and adds nothing to the record, when the agent's pid is another process's after its environment was read", async () => {
    const { OLD, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const { sessions, live } = rigWithSeats({ OLD, oldBinRig });
    const { bySeat } = await liveReport(sessions, {
      panes: { "dev-live@team": 100 },
      rows: [proc(100, 1, "zsh", "-zsh"), proc(4242, 100, "claude", "claude")],
      // Read again after the environment: pid 4242 now has another start time, so it's another process.
      rowsAfter: [proc(100, 1, "zsh", "-zsh"), proc(4242, 100, "claude", "claude", "Sat Jan  1 00:00:00 2101")],
      environments: { 4242: { PATH: path.dirname(oldLink) } },
    });
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("same process") });
    expect(sessions.claudeLaunch(live.session.id)).not.toHaveProperty("rigCli");
  });

  // With no reader of its own, the report confirms the agent by a census begun after its environment was read. A shared read
  // already under way may have listed the processes before the pid was reused: here it still shows pid 4242's first start
  // time, while the census shows the process that took the pid.
  it("with no process reader of its own, confirms the agent by a census begun after its environment was read, not a shared read", async () => {
    const { OLD, link, oldBinRig } = installs();
    const oldLink = link(OLD);
    const { sessions, live } = rigWithSeats({ OLD, oldBinRig });
    const rows = [proc(100, 1, "zsh", "-zsh"), proc(4242, 100, "claude", "claude")];
    const fixture = { panes: { "dev-live@team": 100 }, rows, environments: { 4242: { PATH: path.dirname(oldLink) } }, ownReader: false as const };
    processTable.shared = () => rows;
    processTable.now = () => [rows[0]!, proc(4242, 100, "claude", "claude", "Sat Jan  1 00:00:00 2101")];
    expect((await liveReport(sessions, fixture)).bySeat.get("dev-live@team"))
      .toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("same process") });
    expect(sessions.claudeLaunch(live.session.id)).not.toHaveProperty("rigCli");
    // The census shows the same process: the read counts, and the record gains the rig.
    processTable.now = () => rows;
    expect((await liveReport(sessions, fixture)).bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD });
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, rigCli: OLD, rigVia: "seat-link" });
  });
});
