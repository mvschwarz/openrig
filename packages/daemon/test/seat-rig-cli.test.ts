// A running seat's rig command against the daemon's: the first `rig` on its own PATH (a seat link its launch put there, or
// for a managed launch an ordinary `rig` the daemon's PATH found), the OpenRig CLI it leads to, and the state rig ps and rig
// doctor report. Every fixture is a temp folder with real symlinks, never the real home, and no PATH here names a system
// folder, so a `rig` installed on the machine running the tests is never found.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliVersionAt, launchRigOf, seatRigCliFromEnv, seatRigCliState, seatRigNextStep } from "../src/domain/seat-rig-cli.js";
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
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version, bin: { rig: "dist/index.js" } }));
    // A package.json that isn't the CLI's, as a build folder can carry: the package is found past it.
    fs.writeFileSync(path.join(pkg, "dist", "package.json"), JSON.stringify({ type: "module" }));
    const entry = path.join(pkg, "dist", "index.js");
    fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
    return entry;
  };
  const OLD = install("old", "0.7.27");
  const NEW = install("new", "0.8.4");
  /** The seat link a seat launch of `cli` makes in the home, as the launch names it. */
  const link = (cli: string): string => {
    const at = seatRigLinkPath(home, cli);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(cli, at);
    return at;
  };
  /** An ordinary bin folder whose `rig` links to `target`, as a package manager's bin folder does. */
  const bin = (name: string, target: string): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(target, path.join(dir, "rig"));
    return dir;
  };
  /** A folder with no `rig` in it. */
  const empty = (name: string): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { root, home, OLD, NEW, link, bin, empty };
}

const seat = { logicalId: "dev.impl", rigName: "team", runtime: "claude-code" };
const NEXT_STEP = `rig seat restart 'dev.impl@team' --keep-conversation --reason "<why>" --restart-anyway`;
const PATHS = (...dirs: string[]) => ({ PATH: dirs.join(path.delimiter) });

describe.skipIf(process.platform === "win32")("a seat's rig command against the daemon's", () => {
  it("is stale when the seat's link points to another install than the daemon's, with both versions and the next step", () => {
    const { home, OLD, NEW, link } = fixture();
    link(OLD);
    const stale = { state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT_STEP };
    expect(seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home })).toEqual(stale);
    // A record from before the way was kept is a seat link's.
    expect(seatRigCliState({ seat, launchRig: { rigCli: OLD }, daemonCli: NEW, openrigHome: home })).toEqual(stale);
    // A runtime without an in-place restart gets a plain step, not a command that would be refused.
    const pi = seatRigCliState({ seat: { ...seat, runtime: "pi" }, launchRig: { rigCli: OLD }, daemonCli: NEW, openrigHome: home });
    expect(pi).toMatchObject({ state: "stale" });
    expect(pi.state === "stale" && pi.nextStep).not.toContain("rig seat restart 'dev.impl@team'");
  });

  it("is broken when the install the seat's link points to was removed", () => {
    const { root, home, OLD, NEW, link } = fixture();
    link(OLD);
    fs.rmSync(path.join(root, "old"), { recursive: true, force: true });
    const state = seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home });
    expect(state).toMatchObject({ state: "broken", seatCli: OLD, daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT_STEP });
    expect(state.state === "broken" && state.why).toContain(`${OLD}, which no longer exists`);
  });

  it("is broken when the seat's link itself was removed", () => {
    const { home, OLD, NEW, link } = fixture();
    const at = link(OLD);
    fs.rmSync(at);
    const state = seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home });
    expect(state).toMatchObject({ state: "broken", seatCli: OLD, nextStep: NEXT_STEP });
    expect(state.state === "broken" && state.why).toContain(at);
  });

  it("is current when the seat's link points to the daemon's own CLI", () => {
    const { home, NEW, link } = fixture();
    link(NEW);
    expect(seatRigCliState({ seat, launchRig: { rigCli: NEW, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "current", cli: NEW, version: "0.8.4" });
  });

  it("reads the link as it is now: one made for an earlier install that the daemon's start pointed at its CLI is current", () => {
    const { home, OLD, NEW, link } = fixture();
    const at = link(OLD);
    fs.rmSync(at); fs.symlinkSync(NEW, at);
    expect(seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "current", cli: NEW, version: "0.8.4" });
    // A link made for the later install, pointed at the earlier one (a rollback), reads stale against the later daemon,
    // naming where it leads now.
    const later = link(NEW);
    fs.rmSync(later); fs.symlinkSync(OLD, later);
    expect(seatRigCliState({ seat, launchRig: { rigCli: NEW, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home }))
      .toMatchObject({ state: "stale", seatCli: OLD, seatVersion: "0.7.27" });
  });

  it("reads a seat's live link where it is: one made for an earlier install, pointed at the daemon's CLI, is current, not a missing link", () => {
    const { home, OLD, NEW, link } = fixture();
    const at = link(OLD);
    fs.rmSync(at); fs.symlinkSync(NEW, at);
    // No seat was launched with the later install, so it has no folder of its own.
    expect(fs.existsSync(seatRigLinkPath(home, NEW))).toBe(false);
    const read = seatRigCliFromEnv(PATHS(path.dirname(at)), home);
    expect(launchRigOf(read)).toEqual({ rigCli: NEW, rigVia: "seat-link", rigPath: at });
    expect(seatRigCliState({ seat, launchRig: launchRigOf(read), daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "current", cli: NEW, version: "0.8.4" });
  });

  it("never reads a seat link replaced by something else as the CLI its launch recorded", () => {
    const { home, OLD, link } = fixture();
    const at = link(OLD);
    // An executable file in its place runs instead: OpenRig can't follow it to a version.
    fs.rmSync(at); fs.writeFileSync(at, "#!/bin/sh\necho custom-rig\n", { mode: 0o755 });
    expect(seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: OLD, openrigHome: home }))
      .toMatchObject({ state: "unknown", cause: "launcher" });
    // A folder in its place can't run at all.
    fs.rmSync(at); fs.mkdirSync(at);
    const state = seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: OLD, openrigHome: home });
    expect(state).toMatchObject({ state: "broken", seatCli: at });
  });

  it("is unknown, never current, when nothing names the seat's CLI or the daemon's own can't be found", () => {
    const { home, NEW, link } = fixture();
    link(NEW);
    expect(seatRigCliState({ seat, launchRig: undefined, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "unknown", cause: "not_recorded", why: expect.stringContaining("launch record") });
    expect(seatRigCliState({ seat, launchRig: { rigCli: NEW }, daemonCli: null, openrigHome: home })).toMatchObject({ state: "unknown", cause: "no_daemon_cli" });
  });

  it("reads a managed seat's first rig on its PATH, an ordinary bin link, as stale into another OpenRig CLI and current into the daemon's", () => {
    const { home, OLD, NEW, bin, empty } = fixture();
    const oldBin = bin("old-bin", OLD);
    const newBin = bin("new-bin", NEW);
    const read = seatRigCliFromEnv(PATHS(empty("no-rig-here"), oldBin, newBin), home);
    expect(read).toEqual({ via: "path", rig: path.join(oldBin, "rig"), cli: OLD });
    expect(seatRigCliState({ seat, launchRig: launchRigOf(read), daemonCli: NEW, openrigHome: home })).toEqual({
      state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT_STEP,
    });
    const current = seatRigCliFromEnv(PATHS(newBin, oldBin), home);
    expect(seatRigCliState({ seat, launchRig: launchRigOf(current), daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "current", cli: NEW, version: "0.8.4" });
  });

  it("is unknown when the first rig on its PATH is a launcher OpenRig can't follow, never stale or current", () => {
    const { root, home, NEW, bin } = fixture();
    // A wrapper script outside any OpenRig CLI package, as someone's own `rig` that runs the real one.
    const wrapper = path.join(root, "wrap", "rig");
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec node ${NEW} "$@"\n`, { mode: 0o755 });
    const read = seatRigCliFromEnv(PATHS(path.dirname(wrapper)), home);
    expect(read).toEqual({ via: "path", rig: wrapper, cli: wrapper });
    const state = seatRigCliState({ seat, launchRig: launchRigOf(read), daemonCli: NEW, openrigHome: home });
    expect(state).toEqual({ state: "unknown", cause: "launcher", why: `its rig is a launcher OpenRig can't follow (${wrapper})` });
    // A script inside an OpenRig CLI package that isn't the package's own rig entry is one too.
    const inside = path.join(root, "new", "cli", "scripts", "rig");
    fs.mkdirSync(path.dirname(inside), { recursive: true });
    fs.writeFileSync(inside, `#!/bin/sh\nexec node ${NEW} "$@"\n`, { mode: 0o755 });
    const linked = bin("inside-bin", inside);
    const insideState = seatRigCliState({ seat, launchRig: launchRigOf(seatRigCliFromEnv(PATHS(linked), home)), daemonCli: NEW, openrigHome: home });
    expect(insideState).toMatchObject({ state: "unknown", cause: "launcher" });
    expect(insideState.state === "unknown" && insideState.why).toContain(`${path.join(linked, "rig")}, which leads to ${inside}`);
  });

  it("follows a recorded PATH rig again: repointed to the daemon's CLI it reads current, and leading nowhere it reads unknown, not broken", () => {
    const { home, OLD, NEW, bin } = fixture();
    const dir = bin("tools-bin", OLD);
    const rig = path.join(dir, "rig");
    const recorded = { rigCli: OLD, rigVia: "path" as const, rigPath: rig };
    expect(seatRigCliState({ seat, launchRig: recorded, daemonCli: NEW, openrigHome: home })).toMatchObject({ state: "stale", seatCli: OLD });
    // An upgrade repointed the same bin link: the seat's shell finds the new CLI there now.
    fs.rmSync(rig);
    fs.symlinkSync(NEW, rig);
    expect(seatRigCliState({ seat, launchRig: recorded, daemonCli: NEW, openrigHome: home })).toEqual({ state: "current", cli: NEW, version: "0.8.4" });
    // The bin link now leads nowhere: the shell may find another rig on its PATH, so OpenRig can't tell which.
    fs.rmSync(rig);
    fs.symlinkSync(path.join(dir, "gone", "index.js"), rig);
    expect(seatRigCliState({ seat, launchRig: recorded, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "unknown", cause: "rig_gone", why: expect.stringContaining(`(${rig}) no longer leads to a file`) });
  });

  it("names a restart that runs even when only the rig changed (--restart-anyway), for a Claude Code and a Codex seat", () => {
    expect(seatRigNextStep(seat)).toBe(`rig seat restart 'dev.impl@team' --keep-conversation --reason "<why>" --restart-anyway`);
    expect(seatRigNextStep({ ...seat, runtime: "codex" })).toBe(`rig seat restart 'dev.impl@team' --keep-conversation --reason "<why>" --restart-anyway`);
    // A runtime without an in-place restart keeps the plain step.
    expect(seatRigNextStep({ ...seat, runtime: "pi" })).not.toContain("rig seat restart 'dev.impl@team'");
  });

  it("is unknown, never stale or current, when a recorded PATH rig is no longer a file its shell can run", () => {
    const { home, OLD, NEW, bin } = fixture();
    const rig = path.join(bin("tools-bin", OLD), "rig");
    const recorded = { rigCli: OLD, rigVia: "path" as const, rigPath: rig };
    // It still leads to the same real file, which can no longer be executed: the shell passes over it.
    fs.chmodSync(OLD, 0o644);
    expect(seatRigCliState({ seat, launchRig: recorded, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "unknown", cause: "rig_gone", why: expect.stringContaining(`(${rig}) is no longer a file it can run`) });
  });

  it("is broken when the file the seat's link points to is no longer an executable file", () => {
    const { home, OLD, NEW, link } = fixture();
    link(OLD);
    fs.chmodSync(OLD, 0o644);
    const state = seatRigCliState({ seat, launchRig: { rigCli: OLD, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home });
    expect(state).toMatchObject({ state: "broken", seatCli: OLD, daemonCli: NEW, nextStep: NEXT_STEP });
    expect(state.state === "broken" && state.why).toBe(`its rig link points to ${OLD}, which is no longer an executable file`);
  });

  it("follows a seat link through another link to the file it ends at: through an alias to the daemon's CLI it is current", () => {
    const { root, home, NEW } = fixture();
    const alias = path.join(root, "alias-rig");
    fs.symlinkSync(NEW, alias);
    const at = seatRigLinkPath(home, NEW);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(alias, at);
    expect(seatRigCliState({ seat, launchRig: { rigCli: NEW, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home }))
      .toEqual({ state: "current", cli: NEW, version: "0.8.4" });
  });

  it("reads a seat link to another file in an OpenRig CLI's package than its rig entry as a launcher, not as that CLI", () => {
    const { home, OLD, NEW } = fixture();
    const wrapper = path.join(path.dirname(OLD), "custom.sh");
    fs.writeFileSync(wrapper, "#!/bin/sh\necho custom\n", { mode: 0o755 });
    const at = seatRigLinkPath(home, NEW);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(wrapper, at);
    expect(seatRigCliState({ seat, launchRig: { rigCli: NEW, rigVia: "seat-link" }, daemonCli: NEW, openrigHome: home }))
      .toMatchObject({ state: "unknown", cause: "launcher" });
  });
});

describe.skipIf(process.platform === "win32")("the rig on a process's own PATH", () => {
  it("is read through this home's seat link when that comes first", () => {
    const { home, OLD, NEW, link } = fixture();
    const first = link(OLD);
    const second = link(NEW);
    expect(seatRigCliFromEnv(PATHS(path.dirname(first), path.dirname(second)), home)).toEqual({ via: "seat-link", rig: first, cli: OLD });
  });

  it("reads a seat link through an alias as the CLI it ends at, keeping the link's own path, and one to a removed file as written", () => {
    const { root, home, NEW } = fixture();
    const alias = path.join(root, "alias-rig");
    fs.symlinkSync(NEW, alias);
    const at = seatRigLinkPath(home, NEW);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(alias, at);
    const read = seatRigCliFromEnv(PATHS(path.dirname(at)), home);
    expect(read).toEqual({ via: "seat-link", rig: at, cli: NEW });
    // What a launch records, so a later notice compares the CLI itself with the daemon's, not the alias's path.
    expect(launchRigOf(read)).toEqual({ rigCli: NEW, rigVia: "seat-link", rigPath: at });
    // A link to a file that's gone keeps the path it names: the seat's rig reads broken, as before.
    const gone = path.join(root, "removed", "dist", "index.js");
    fs.unlinkSync(at);
    fs.symlinkSync(gone, at);
    expect(seatRigCliFromEnv(PATHS(path.dirname(at)), home)).toEqual({ via: "seat-link", rig: at, cli: gone });
  });

  it("is the first PATH entry with a rig: a seat link before an ordinary bin wins, and an ordinary bin before a seat link wins too", () => {
    const { home, OLD, NEW, link, bin } = fixture();
    const seatLink = link(OLD);
    const ordinary = bin("tools-bin", NEW);
    expect(seatRigCliFromEnv(PATHS(path.dirname(seatLink), ordinary), home)).toEqual({ via: "seat-link", rig: seatLink, cli: OLD });
    expect(seatRigCliFromEnv(PATHS(ordinary, path.dirname(seatLink)), home)).toEqual({ via: "path", rig: path.join(ordinary, "rig"), cli: NEW });
  });

  it("passes over a folder whose rig is missing or leads nowhere, as a shell does, and is none when no folder has one", () => {
    const { root, home, OLD, link, bin, empty } = fixture();
    const at = link(OLD);
    const seatFolderWithoutLink = path.join(home, "run", "seat-bin", "no-link-here");
    fs.mkdirSync(seatFolderWithoutLink, { recursive: true });
    const nowhere = bin("dangling-bin", path.join(root, "gone", "index.js"));
    expect(seatRigCliFromEnv(PATHS(empty("no-rig"), seatFolderWithoutLink, nowhere, path.dirname(at)), home)).toEqual({ via: "seat-link", rig: at, cli: OLD });
    expect(seatRigCliFromEnv(PATHS(empty("no-rig"), nowhere), home)).toEqual({ via: "none", cause: "no_rig_on_path", why: "no rig on its PATH" });
    expect(seatRigCliFromEnv({}, home)).toMatchObject({ via: "none", cause: "no_rig_on_path" });
    expect(seatRigCliFromEnv(null, home)).toMatchObject({ via: "none", cause: "no_rig_on_path" });
    // Another home's seat folder is an ordinary folder here: its rig is followed to its file.
    expect(seatRigCliFromEnv(PATHS(path.dirname(at)), path.join(root, "another-home"))).toEqual({ via: "path", rig: at, cli: OLD });
  });

  it("reads an executable file put in place of a seat link as that file, as the shell runs it, not a later rig", () => {
    const { home, OLD, NEW, link, bin } = fixture();
    const at = link(OLD);
    fs.rmSync(at); fs.writeFileSync(at, "#!/bin/sh\necho custom-rig\n", { mode: 0o755 });
    expect(seatRigCliFromEnv(PATHS(path.dirname(at), bin("new-bin", NEW)), home)).toEqual({ via: "path", rig: at, cli: at });
  });

  it("is none (unreadable), not a later rig, when a relative or empty PATH entry comes before any rig", () => {
    const { home, NEW, bin, empty } = fixture();
    const newBin = bin("new-bin", NEW);
    // The shell looks `rig` up in the process's own folder first; that folder isn't read, so the later rig isn't certified.
    expect(seatRigCliFromEnv(PATHS(empty("no-rig"), ".", newBin), home)).toEqual({ via: "none", cause: "unreadable",
      why: "its PATH has a relative entry (.) before any rig, which its shell looks up from its own folder, so OpenRig can't tell which rig it runs" });
    expect(seatRigCliFromEnv(PATHS("tools", newBin), home)).toMatchObject({ via: "none", cause: "unreadable", why: expect.stringContaining("a relative entry (tools)") });
    expect(seatRigCliFromEnv(PATHS("", newBin), home)).toMatchObject({ via: "none", cause: "unreadable", why: expect.stringContaining("an empty entry") });
    // After the first rig, a relative entry changes nothing.
    expect(seatRigCliFromEnv(PATHS(newBin, "."), home)).toEqual({ via: "path", rig: path.join(newBin, "rig"), cli: NEW });
  });

  it("reads a CLI's version from its own package, past one that isn't the CLI's", () => {
    const { root, OLD } = fixture();
    expect(cliVersionAt(OLD)).toBe("0.7.27");
    expect(cliVersionAt(path.join(root, "nowhere", "dist", "index.js"))).toBeNull();
  });

  it("is kept on a Claude launch record with how it was found", () => {
    const base = { pid: 1, startedAt: "Fri Jan  1 00:00:00 2100" };
    const cli = "/opt/openrig/lib/node_modules/@openrig/cli/dist/index.js";
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: cli }))).toMatchObject({ rigCli: cli });
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: cli }))).not.toHaveProperty("rigVia");
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: cli, rigVia: "path", rigPath: "/opt/openrig/bin/rig" })))
      .toMatchObject({ rigCli: cli, rigVia: "path", rigPath: "/opt/openrig/bin/rig" });
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: cli, rigVia: "elsewhere" }))).not.toHaveProperty("rigVia");
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: "" }))).not.toHaveProperty("rigCli");
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, rigCli: 5 }))).not.toHaveProperty("rigCli");
    expect(parseClaudeLaunchRecord(JSON.stringify(base))).not.toHaveProperty("rigCli");
  });
});
