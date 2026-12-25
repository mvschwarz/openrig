// A running seat's rig command against the daemon's: the rig link its own PATH leads to, the version of the CLI it points
// to, and the state rig ps and rig doctor report. Every fixture is a temp folder with real symlinks, never the real home.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliVersionAt, seatRigCliFromEnv, seatRigCliState } from "../src/domain/seat-rig-cli.js";
import { seatRigLinkPath } from "../src/domain/seat-launch-environment.js";
import { parseClaudeLaunchRecord } from "../src/domain/claude-launch-record.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** A temp OpenRig home and two CLI installs in different folders, an older and a newer one. */
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-seat-rig-")));
  roots.push(root);
  const home = path.join(root, "home");
  const install = (folder: string, version: string): string => {
    const pkg = path.join(root, folder, "cli");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version }));
    // A package.json that isn't the CLI's, as a build folder can carry: the version is read past it.
    fs.writeFileSync(path.join(pkg, "dist", "package.json"), JSON.stringify({ type: "module" }));
    const entry = path.join(pkg, "dist", "index.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
    return entry;
  };
  const OLD = install("old", "0.7.27");
  const NEW = install("new", "0.8.4");
  /** The rig link a seat launch of `cli` makes in the home, as the launch names it. */
  const link = (cli: string): string => {
    const at = seatRigLinkPath(home, cli);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(cli, at);
    return at;
  };
  return { root, home, OLD, NEW, link };
}

const seat = { logicalId: "dev.impl", rigName: "team", runtime: "claude-code" };
const NEXT_STEP = `rig seat restart 'dev.impl@team' --keep-conversation --reason "<why>"`;

describe.skipIf(process.platform === "win32")("a seat's rig command against the daemon's", () => {
  it("is stale when the seat's link points to another install than the daemon's, with both versions and the next step", () => {
    const { home, OLD, NEW, link } = fixture();
    link(OLD);
    expect(seatRigCliState({ seat, recordedCli: OLD, daemonCli: NEW, openrigHome: home })).toEqual({
      state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT_STEP,
    });
    // A runtime without an in-place restart gets a plain step, not a command that would be refused.
    const pi = seatRigCliState({ seat: { ...seat, runtime: "pi" }, recordedCli: OLD, daemonCli: NEW, openrigHome: home });
    expect(pi).toMatchObject({ state: "stale" });
    expect(pi.state === "stale" && pi.nextStep).not.toContain("rig seat restart 'dev.impl@team'");
  });

  it("is broken when the install the seat's link points to was removed", () => {
    const { root, home, OLD, NEW, link } = fixture();
    link(OLD);
    fs.rmSync(path.join(root, "old"), { recursive: true, force: true });
    const state = seatRigCliState({ seat, recordedCli: OLD, daemonCli: NEW, openrigHome: home });
    expect(state).toMatchObject({ state: "broken", seatCli: OLD, daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT_STEP });
    expect(state.state === "broken" && state.why).toContain(`${OLD}, which no longer exists`);
  });

  it("is broken when the seat's link itself was removed", () => {
    const { home, OLD, NEW, link } = fixture();
    const at = link(OLD);
    fs.rmSync(at);
    const state = seatRigCliState({ seat, recordedCli: OLD, daemonCli: NEW, openrigHome: home });
    expect(state).toMatchObject({ state: "broken", seatCli: OLD, nextStep: NEXT_STEP });
    expect(state.state === "broken" && state.why).toContain(at);
  });

  it("is current when the seat's link points to the daemon's own CLI", () => {
    const { home, NEW, link } = fixture();
    link(NEW);
    expect(seatRigCliState({ seat, recordedCli: NEW, daemonCli: NEW, openrigHome: home })).toEqual({ state: "current", cli: NEW, version: "0.8.4" });
  });

  it("is unknown, never current, when nothing names the seat's CLI or the daemon's own can't be found", () => {
    const { home, NEW, link } = fixture();
    link(NEW);
    expect(seatRigCliState({ seat, recordedCli: undefined, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "unknown", why: expect.stringContaining("launch record") });
    expect(seatRigCliState({ seat, recordedCli: NEW, daemonCli: null, openrigHome: home })).toMatchObject({ state: "unknown" });
  });
});

describe.skipIf(process.platform === "win32")("the rig link on a process's own PATH", () => {
  it("is the first PATH entry in this home's seat-bin folder, read through its link", () => {
    const { home, OLD, NEW, link } = fixture();
    const first = link(OLD);
    const second = link(NEW);
    const env = { PATH: ["/usr/local/bin", path.dirname(first), path.dirname(second), "/usr/bin"].join(path.delimiter) };
    expect(seatRigCliFromEnv(env, home)).toEqual({ link: first, cli: OLD });
  });

  it("is null without a seat-bin entry from this home, or when that entry's link can't be read", () => {
    const { root, home, OLD, link } = fixture();
    const at = link(OLD);
    expect(seatRigCliFromEnv({ PATH: ["/usr/local/bin", "/usr/bin"].join(path.delimiter) }, home)).toBeNull();
    expect(seatRigCliFromEnv({ PATH: path.dirname(at) }, path.join(root, "another-home"))).toBeNull();
    expect(seatRigCliFromEnv({}, home)).toBeNull();
    expect(seatRigCliFromEnv(null, home)).toBeNull();
    const empty = path.join(home, "run", "seat-bin", "no-link-here");
    fs.mkdirSync(empty, { recursive: true });
    expect(seatRigCliFromEnv({ PATH: [empty, path.dirname(at)].join(path.delimiter) }, home)).toBeNull();
  });

  it("reads a CLI's version from its own package, past one that isn't the CLI's", () => {
    const { root, OLD } = fixture();
    expect(cliVersionAt(OLD)).toBe("0.7.27");
    expect(cliVersionAt(path.join(root, "nowhere", "dist", "index.js"))).toBeNull();
  });

  it("is kept on a Claude launch record when it's a non-empty path", () => {
    const base = { pid: 1, startedAt: "Fri Jan  1 00:00:00 2100" };
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: "/opt/openrig/cli/dist/index.js" }))?.rigCli).toBe("/opt/openrig/cli/dist/index.js");
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: "" }))).not.toHaveProperty("rigCli");
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: 5 }))).not.toHaveProperty("rigCli");
    expect(parseClaudeLaunchRecord(JSON.stringify(base))).not.toHaveProperty("rigCli");
  });
});
