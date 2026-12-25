// rig ps --nodes and rig doctor name a running seat whose rig command isn't the daemon's. The inventory reads only the
// seat's launch record and file metadata; doctor's report reads a seat without a record from its processes, and adds the
// rig it read to a Claude record naming that same process. Fixtures are temp folders with real symlinks, never the real
// home, and no PATH here names a system folder.
import { afterEach, describe, expect, it } from "vitest";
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

let db: Database.Database | undefined;
const roots: string[] = [];
afterEach(() => {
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
  const noRig = path.join(root, "no-rig");
  fs.mkdirSync(noRig, { recursive: true });
  setDaemonRigCliForTest({ cli: NEW, openrigHome: home });
  return { home, OLD, NEW, link, oldBinRig: path.join(oldBin, "rig"), noRig };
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
  const seat = (logicalId: string, sessionName: string, status: string, record?: ClaudeLaunchRecord) => {
    const node = rigs.addNode(rig.id, logicalId, { runtime: "claude-code" });
    const session = sessions.registerSession(node.id, sessionName);
    sessions.updateStatus(session.id, status);
    if (record) sessions.recordClaudeLaunch(session.id, record);
    return { node, session };
  };
  seat("dev.old", "dev-old@team", "running", launchRecord(1001, { rigCli: seatRig.OLD, rigVia: "seat-link" }));
  seat("dev.managed", "dev-managed@team", "running", launchRecord(1003, { rigCli: seatRig.OLD, rigVia: "path", rigPath: seatRig.oldBinRig }));
  seat("dev.none", "dev-none@team", "running");
  seat("dev.stopped", "dev-stopped@team", "exited", launchRecord(1002, { rigCli: seatRig.OLD }));
  const live = seat("dev.live", "dev-live@team", "running", launchRecord(4242));
  const bare = seat("dev.bare", "dev-bare@team", "running", launchRecord(4343));
  return { rig, sessions, live, bare };
}

const entryOf = (rigId: string, logicalId: string) => getNodeInventory(db!, rigId).find((entry) => entry.logicalId === logicalId)!;
const nextStep = (seat: string) => `rig seat restart '${seat}' --keep-conversation --reason "<why>"`;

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
    const { rig, sessions, live, bare } = rigWithSeats({ OLD, oldBinRig });
    // Each pane: its shell (pid 100, 200) and, under it, the Claude its launch recorded (pid 4242, 4343).
    const rows: ProcessTableRow[] = [
      { pid: 100, ppid: 1, executableName: "zsh", startedAt: STARTED, command: "-zsh" },
      { pid: 4242, ppid: 100, executableName: "claude", startedAt: STARTED, command: "claude" },
      { pid: 200, ppid: 1, executableName: "bash", startedAt: STARTED, command: "-bash" },
      { pid: 4343, ppid: 200, executableName: "claude", startedAt: STARTED, command: "claude" },
    ];
    const panes: Record<string, number> = { "dev-live@team": 100, "dev-bare@team": 200 };
    const environments: Record<number, Record<string, string>> = {
      4242: { PATH: [path.dirname(oldLink), noRig].join(path.delimiter), OTHER_VALUE: "kept-out-of-the-report" },
      4343: { PATH: noRig },
      // The panes' shells carry an older install first on their PATH; they're never read as the agent.
      100: { PATH: path.dirname(oldBinRig) }, 200: { PATH: path.dirname(oldBinRig) },
    };
    const read: number[][] = [];
    const report = await readSeatRigCliReport({
      db: db!, sessionRegistry: sessions,
      tmux: { getPanePid: async (name: string) => panes[name] ?? null },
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
    expect(bySeat.get("dev-managed@team")).toMatchObject({ read: "launch_record", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-none@team")).toMatchObject({ read: "none", state: "unknown", cause: "unreadable", why: expect.stringContaining("pane's process") });
    expect(bySeat.has("dev-stopped@team")).toBe(false);
    expect(report.daemon).toMatchObject({ version: "0.8.4" });
    // Only the agents are read, in one batch, and nothing else from an environment is reported.
    expect(read).toHaveLength(1);
    expect([...read[0]!].sort()).toEqual([4242, 4343]);
    expect(JSON.stringify(report)).not.toContain("kept-out-of-the-report");
    // The Claude record naming the process gained the rig read, so rig ps reports the seat from its record from now on;
    // a process whose PATH had no rig adds nothing.
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, startedAt: STARTED, rigCli: OLD, rigVia: "seat-link" });
    expect(sessions.claudeLaunch(bare.session.id)).not.toHaveProperty("rigCli");
    expect(entryOf(rig.id, "dev.live").seatRig).toMatchObject({ state: "stale", seatCli: OLD });
  });
});
