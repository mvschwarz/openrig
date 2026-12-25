// rig ps --nodes and rig doctor name a running seat whose rig command isn't the daemon's. The inventory reads only the
// seat's launch record and file metadata; doctor's report reads a seat without a record from its processes, and adds the
// link to a Claude record naming that same process. Fixtures are temp folders with real symlinks, never the real home.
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

/** A temp OpenRig home, an older and a newer CLI install, and the daemon reading the newer one as its own. */
function installs() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-seat-rig-inventory-")));
  roots.push(root);
  const home = path.join(root, "home");
  const install = (folder: string, version: string): string => {
    const pkg = path.join(root, folder, "cli");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version }));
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
  setDaemonRigCliForTest({ cli: NEW, openrigHome: home });
  return { home, OLD, NEW, link };
}

function launchRecord(pid: number, rigCli?: string): ClaudeLaunchRecord {
  return { pid, startedAt: STARTED, launcher: null, launcherHow: "test", executable: null, version: null, by: "startup",
    recordedAt: "2100-01-01T00:00:00.000Z", ...(rigCli ? { rigCli } : {}) };
}

/** A rig with running Claude seats: one whose launch recorded an older rig link, one with no launch record, and a stopped
 *  one; `live` adds a running seat whose record names its process but no rig link. */
function rigWithSeats(seatRig: { OLD: string }) {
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
  seat("dev.old", "dev-old@team", "running", launchRecord(1001, seatRig.OLD));
  seat("dev.none", "dev-none@team", "running");
  seat("dev.stopped", "dev-stopped@team", "exited", launchRecord(1002, seatRig.OLD));
  const live = seat("dev.live", "dev-live@team", "running", launchRecord(4242));
  return { rig, sessions, live };
}

const entryOf = (rigId: string, logicalId: string) => getNodeInventory(db!, rigId).find((entry) => entry.logicalId === logicalId)!;

describe.skipIf(process.platform === "win32")("rig ps --nodes: a running seat's rig command", () => {
  it("is stale for a seat whose launch recorded an older install's link, and unknown for one with no record", () => {
    const { OLD, NEW, link } = installs();
    link(OLD);
    const { rig } = rigWithSeats({ OLD });
    expect(entryOf(rig.id, "dev.old").seatRig).toEqual({
      state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4",
      nextStep: `rig seat restart 'dev.old@team' --keep-conversation --reason "<why>"`,
    });
    expect(entryOf(rig.id, "dev.none").seatRig).toEqual({ state: "unknown", why: expect.stringContaining("launch record") });
    // A record whose launch names its process but no rig link is unknown too, never current.
    expect(entryOf(rig.id, "dev.live").seatRig).toMatchObject({ state: "unknown" });
    expect(entryOf(rig.id, "dev.stopped")).not.toHaveProperty("seatRig");
    // The batched path every rig-wide read uses serves the same.
    expect(getNodeInventoryForAllRigs(db!).get(rig.id)).toEqual(getNodeInventory(db!, rig.id));
  });
});

describe.skipIf(process.platform === "win32")("rig doctor's report of each running seat's rig command", () => {
  it("reads a seat without a recorded link from its pane's processes, and adds it to that process's launch record", async () => {
    const { OLD, link } = installs();
    const oldLink = link(OLD);
    const { rig, sessions, live } = rigWithSeats({ OLD });
    // The pane of dev-live@team: its shell (pid 100) and, under it, the Claude its launch recorded (pid 4242).
    const rows: ProcessTableRow[] = [
      { pid: 100, ppid: 1, executableName: "zsh", startedAt: STARTED, command: "-zsh" },
      { pid: 4242, ppid: 100, executableName: "claude", startedAt: STARTED, command: "claude" },
    ];
    const read: number[][] = [];
    const report = await readSeatRigCliReport({
      db: db!, sessionRegistry: sessions,
      tmux: { getPanePid: async (name: string) => name === "dev-live@team" ? 100 : null },
      readProcesses: async () => rows,
      readLaunches: async (pids) => {
        read.push(pids);
        const launches = new Map<number, NativeProcessLaunch>();
        if (pids.includes(4242)) {
          launches.set(4242, { argv: ["claude"], env: { PATH: [path.dirname(oldLink), "/usr/bin"].join(path.delimiter), OTHER_VALUE: "kept-out-of-the-report" } });
        }
        return launches;
      },
    });
    const bySeat = new Map(report.seats.map((seat) => [seat.seat, seat]));
    expect(bySeat.get("dev-live@team")).toMatchObject({ read: "live", state: "stale", seatCli: OLD, seatVersion: "0.7.27" });
    expect(bySeat.get("dev-old@team")).toMatchObject({ read: "launch_record", state: "stale", seatCli: OLD });
    expect(bySeat.get("dev-none@team")).toMatchObject({ read: "none", state: "unknown", why: expect.stringContaining("pane's process") });
    expect(bySeat.has("dev-stopped@team")).toBe(false);
    expect(report.daemon).toMatchObject({ version: "0.8.4" });
    // The agent is read before the pane's shell, in one batch, and nothing else from its environment is reported.
    expect(read).toEqual([[4242, 100]]);
    expect(JSON.stringify(report)).not.toContain("kept-out-of-the-report");
    // The Claude record naming that process gained the link, so rig ps reports the seat from its record from now on.
    expect(sessions.claudeLaunch(live.session.id)).toMatchObject({ pid: 4242, startedAt: STARTED, rigCli: OLD });
    expect(entryOf(rig.id, "dev.live").seatRig).toMatchObject({ state: "stale", seatCli: OLD });
  });
});
