import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { SeatLaunchEnvironment, seatRigLinkPath } from "../src/domain/seat-launch-environment.js";
import { seatRigCliFromEnv } from "../src/domain/seat-rig-cli.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";

// A Claude seat with a permission mode set (Manual or Auto) starts through the managed launch, which builds its own
// environment. Every other seat launch puts the seat rig link first on the agent's PATH ($OPENRIG_HOME/run/seat-bin/<hash>/rig,
// pointing to the daemon's own CLI), so the seat's `rig` is the daemon's by construction. A managed launch now gets the same
// link, first on the PATH Claude is given; everything else about the launch stays as it was: Claude's executable and the
// capability query still resolve on the daemon's PATH. When the link can't be made, the launch keeps today's PATH and starts.
// Synthetic files only; the fake claude prints what it received.
const exec = promisify(execFile);
const cleanup: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const f of cleanup.splice(0)) f(); });

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-seat-rig-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"), cwd = path.join(root, "work"), home = path.join(root, "openrig-home");
  for (const dir of [bin, cwd, home]) mkdirSync(dir);
  // The daemon's paired CLI, in an @openrig/cli package, and another rig that the daemon's PATH finds first.
  const pkg = path.join(root, "openrig", "cli"), cli = path.join(pkg, "dist", "index.js");
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "0.8.5", bin: { rig: "dist/index.js" } }));
  writeFileSync(cli, "#!/bin/sh\necho daemon-rig\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "rig"), "#!/bin/sh\necho other-rig\n", { mode: 0o755 });
  const probePath = path.join(root, "probe-path");
  writeFileSync(path.join(bin, "claude"), `#!/bin/sh
if [ "$1" = --help ]; then printf '%s' "$PATH" > ${JSON.stringify(probePath)}; printf '%s\\n' '--permission-mode <mode> (choices: "acceptEdits", "auto", "default", "manual", "plan")'; exit 0; fi
printf '%s|%s' "$PATH" "$(rig)"
`, { mode: 0o700 });
  const daemonPath = `${bin}:/usr/bin:/bin`;
  const sessionEnv = { PATH: daemonPath, HOME: root, OPENRIG_HOME: home };
  const db: Database.Database = createFullTestDb();
  cleanup.push(() => db.close());
  const { rigRepo } = createTestApp(db);
  const rig = rigRepo.createRig("managed-link");
  const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code", cwd });
  const managed = () => new ClaudeManagedLaunch(db, sessionEnv, {}, async () => undefined);
  const seatEnv = () => new SeatLaunchEnvironment(new TmuxAdapter(async () => ""), sessionEnv, root, cli);
  const run = async (launch: ClaudeManagedLaunch) => {
    const prepared = await launch.prepare({ nodeId: node.id }, "auto");
    const command = prepared.command(["--permission-mode", "auto"]);
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: { PATH: "/usr/bin:/bin" }, timeout: 5000 });
    const [PATH, rigSays] = stdout.split("|");
    return { prepared, command, PATH: PATH!, rigSays, probePath: readFileSync(probePath, "utf8") };
  };
  return { root, bin, home, cli, daemonPath, managed, seatEnv, run };
}

describe.skipIf(process.platform === "win32")("a managed Claude launch gets the seat rig link", () => {
  it("puts the daemon's seat rig link first on the PATH Claude gets, so its rig is the daemon's, and changes nothing else", async () => {
    const f = fixture();
    const plain = await f.run(f.managed());
    const launch = f.managed();
    launch.seatRigBin = () => f.seatEnv().seatRigBin();
    const linked = await f.run(launch);
    const seatBin = path.dirname(seatRigLinkPath(f.home, f.cli));
    expect(linked.PATH).toBe(`${seatBin}:${f.daemonPath}`);
    expect(linked.rigSays).toBe("daemon-rig");
    expect(plain.rigSays).toBe("other-rig");
    // The report reads the seat's rig through its seat link, as a classic launch's.
    expect(seatRigCliFromEnv({ PATH: linked.PATH }, f.home)).toEqual({ via: "seat-link", rig: path.join(seatBin, "rig"), cli: f.cli });
    // Claude's executable and the capability query still use the daemon's PATH, exactly as before.
    expect(linked.prepared.executable).toBe(plain.prepared.executable);
    expect(linked.probePath).toBe(f.daemonPath);
    expect(linked.command.replace(`${seatBin}:`, "")).toBe(plain.command);
  });

  it.each([
    ["can't be made", () => null],
    ["throws", () => { throw new Error("synthetic link failure"); }],
  ])("when the link %s, the launch keeps today's PATH and starts, with one plain warning", async (_name, seatRigBin) => {
    const f = fixture();
    const plain = await f.run(f.managed());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const launch = f.managed();
    launch.seatRigBin = seatRigBin;
    const kept = await f.run(launch);
    expect(kept.command).toBe(plain.command);
    expect(kept.PATH).toBe(f.daemonPath);
    expect(kept.rigSays).toBe("other-rig");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toBe("[claude managed launch] Seat rig link unavailable; the launch keeps its PATH.");
  });

  it("when the link's folder holds the PATH separator, the launch keeps today's PATH and starts, with the same warning", async () => {
    const f = fixture();
    const plain = await f.run(f.managed());
    // An OpenRig home whose path holds the separator: the link is made, but put first on PATH its folder reads as two entries.
    const home = path.join(f.root, `openrig${path.delimiter}home`);
    const seatEnv = new SeatLaunchEnvironment(new TmuxAdapter(async () => ""), { PATH: f.daemonPath, OPENRIG_HOME: home }, f.root, f.cli);
    expect(seatEnv.seatRigBin()).toContain(path.delimiter);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const launch = f.managed();
    launch.seatRigBin = () => seatEnv.seatRigBin();
    const kept = await f.run(launch);
    expect(kept.command).toBe(plain.command);
    expect(kept.PATH).toBe(f.daemonPath);
    expect(kept.rigSays).toBe("other-rig");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toBe("[claude managed launch] Seat rig link unavailable; the launch keeps its PATH.");
  });
});

describe.skipIf(process.platform === "win32")("SeatLaunchEnvironment.seatRigBin", () => {
  it("makes the folder every seat launch puts first, holding only a rig link to the paired CLI", () => {
    const f = fixture();
    const bin = f.seatEnv().seatRigBin();
    expect(bin).toBe(path.dirname(seatRigLinkPath(f.home, f.cli)));
    expect(readdirSync(bin!)).toEqual(["rig"]);
    expect(readlinkSync(path.join(bin!, "rig"))).toBe(f.cli);
  });

  it("is null, never a throw, when the link can't be made", () => {
    const f = fixture();
    expect(new SeatLaunchEnvironment(new TmuxAdapter(async () => ""), { PATH: f.daemonPath }, f.root, f.cli).seatRigBin()).toBeNull();
    // A folder that holds something besides the rig link isn't one OpenRig made, so nothing is linked there.
    const bin = path.dirname(seatRigLinkPath(f.home, f.cli));
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "stray"), "");
    expect(f.seatEnv().seatRigBin()).toBeNull();
  });
});
