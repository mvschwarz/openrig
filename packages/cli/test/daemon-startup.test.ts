// Starting at login: `rig daemon status` says whether a launchd agent (macOS) or systemd user unit (Linux) starts this
// install's daemon for this home, and `rig daemon startup --print` prints that file. The probe answers below are in the
// formats launchctl (macOS 15) and systemctl, systemd-analyze and loginctl (systemd 259) print; paths and labels are
// placeholders. A probe that fails, or answers in a way that can't be read, must read as unknown, never as "not set up".
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import path from "node:path";
import { DAEMON_STATE_BY_LAUNCHER_ENV, DAEMON_SUPERVISOR_ENV } from "@openrig/daemon/daemon-shutdown";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import {
  EARLIER_STARTUP_NAMES,
  LAUNCHD_ENVIRONMENT_WRAPPER,
  compareToInstall,
  environmentFileHolds,
  notCarriedGroups,
  readEnvironmentFile,
  renderEnvironmentFile,
  startupEnvironmentFile,
  readExecStart,
  readStartupRegistration,
  realStartupProbeDeps,
  renderLaunchdPlist,
  renderStartupFile,
  renderSystemdUnit,
  splitSystemdItems,
  startupInstall,
  startupNames,
  startupStatusLines,
  type ProbeRun,
  type StartupInstall,
  type StartupProbeDeps,
} from "../src/daemon-startup.js";
import { buildDaemonEnv, OPENRIG_DIR, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import * as lifecycle from "../src/daemon-lifecycle.js";
import { daemonCommand } from "../src/commands/daemon.js";

const MAC_HOME = "/Users/you";
const LINUX_HOME = "/home/you";
const ok = (stdout: string, code = 0, stderr = ""): ProbeRun => ({ code, stdout, stderr });
/** Text for a RegExp, every metacharacter escaped. */
const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function install(userHome: string, over: Partial<StartupInstall> = {}): StartupInstall {
  const home = path.join(userHome, ".openrig");
  const prefix = userHome === MAC_HOME ? "/opt/homebrew" : "/usr";
  return startupInstall({
    daemonEnv: buildDaemonEnv({ PATH: `${prefix}/bin:/usr/bin:/bin`, CODEX_HOME: path.join(userHome, ".codex") }, { port: 7433, db: path.join(home, "openrig.sqlite") }),
    node: `${prefix}/bin/node`,
    entry: `${prefix}/lib/node_modules/@openrig/cli/daemon/dist/index.js`,
    home,
    ...over,
  });
}

/** A probe runner that answers only the commands a test names; any other command fails the test. */
function scripted(answers: Record<string, ProbeRun>): StartupProbeDeps["exec"] & { calls: string[] } {
  const calls: string[] = [];
  const exec = (async (file: string, args: string[]) => {
    const key = [file, ...args].join(" ");
    calls.push(key);
    const answer = answers[key];
    if (!answer) throw new Error(`unexpected probe: ${key}`);
    return answer;
  }) as StartupProbeDeps["exec"] & { calls: string[] };
  exec.calls = calls;
  return exec;
}

function probeDeps(platform: NodeJS.Platform, exec: StartupProbeDeps["exec"], files: Record<string, "present" | "missing" | { failure: string }> = {}, over: Partial<StartupProbeDeps> = {}): StartupProbeDeps {
  const userHome = platform === "darwin" ? MAC_HOME : LINUX_HOME;
  return {
    platform, exec, userHome, uid: 501, user: "you",
    fileState: (file) => files[file] ?? "missing",
    realpath: (file) => file,
    install: install(userHome),
    ...over,
  };
}

// ── launchd ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const MAC = install(MAC_HOME);
const LABEL = startupNames(MAC.home).label;
const AGENT_FILE = `${MAC_HOME}/Library/LaunchAgents/${LABEL}.plist`;
const EARLIER_FILE = `${MAC_HOME}/Library/LaunchAgents/${EARLIER_STARTUP_NAMES.label}.plist`;

const launchctlPrint = (label: string, state: "running" | "not running", file: string) => ok([
  `gui/501/${label} = {`,
  "\tactive count = 1",
  `\tpath = ${file}`,
  "\ttype = LaunchAgent",
  `\tstate = ${state}`,
  "",
  `\tprogram = ${MAC.node}`,
  "\targuments = {",
  `\t\t${MAC.node}`,
  `\t\t${MAC.entry}`,
  "\t}",
  "",
  "\tdefault environment = {",
  "\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin",
  "\t}",
  "",
  "\tenvironment = {",
  `\t\tXPC_SERVICE_NAME => ${label}`,
  "\t}",
  "",
  "\tdomain = gui/501 [100003]",
  "\truns = 1",
  ...(state === "running" ? ["\tpid = 4242"] : []),
  "\tlast exit code = (never exited)",
  "}",
  "",
].join("\n"));
const notLoaded = (label: string) => ok("", 113, `Bad request.\nCould not find service "${label}" in domain for user gui: 501\n`);
const disabledList = (entries: Record<string, string>) => ok([
  "\tdisabled services = {",
  '\t\t"com.apple.Siri.agent" => disabled',
  ...Object.entries(entries).map(([label, state]) => `\t\t"${label}" => ${state}`),
  "\t}",
  "",
].join("\n"));
/** plutil -convert json's answer for an agent running `program entry` with `env`. */
const plutil = (program: string, entry: string, env: Record<string, string>, extra: Record<string, unknown> = { RunAtLoad: true, KeepAlive: { SuccessfulExit: false, Crashed: true } }) =>
  ok(JSON.stringify({ Label: LABEL, ProgramArguments: [program, entry], EnvironmentVariables: env, ...extra }));
const ownEnv = Object.fromEntries([[DAEMON_SUPERVISOR_ENV, "launchd"], ...MAC.env]);

describe("rig daemon status on macOS: the launchd agent for this home", () => {
  it("registered, loaded and running, for this install: yes, matches yes", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: launchctlPrint(LABEL, "running", AGENT_FILE),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg).toMatchObject({ manager: "launchd", name: LABEL, registered: true, startsAtLogin: "yes", file: AGENT_FILE, now: "running (pid 4242)" });
    expect(reg.matches).toEqual({ verdict: "yes", differences: [] });
    const lines = startupStatusLines(reg);
    expect(lines[0]).toBe(`Starts at login: yes (launchd agent ${LABEL}); matches this install: yes`);
    expect(lines).toContain("  Now: running (pid 4242)");
  });

  it("not registered (no file, launchctl print exits 113): no, with the command that prints one", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`launchctl print gui/501/${EARLIER_STARTUP_NAMES.label}`]: notLoaded(EARLIER_STARTUP_NAMES.label),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec));
    expect(reg).toMatchObject({ registered: false, startsAtLogin: "no", name: LABEL });
    expect(startupStatusLines(reg)).toEqual(["Starts at login: no (no launchd agent for this home). Turn it on with: rig daemon startup on"]);
  });

  it("a file in LaunchAgents that isn't loaded yet still starts at login, and status says how to load it now", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg.startsAtLogin).toBe("yes");
    expect(reg.now).toBe(`not loaded now; it loads at the next login, or now with: launchctl bootstrap gui/501 ${AGENT_FILE}`);
  });

  it("an agent for another install's node and entry: matches no, naming each difference", async () => {
    const otherNode = "/Users/you/.nvm/versions/node/v24.1.0/bin/node";
    const otherEntry = "/Users/you/.nvm/versions/node/v24.1.0/lib/node_modules/@openrig/cli/daemon/dist/index.js";
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: launchctlPrint(LABEL, "running", AGENT_FILE),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(otherNode, otherEntry, { ...ownEnv, OPENRIG_PORT: "7500" }),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg.startsAtLogin).toBe("yes");
    expect(reg.matches?.verdict).toBe("no");
    expect(reg.matches?.differences).toEqual([
      `node: it runs ${otherNode}; this install runs ${MAC.node}`,
      `daemon entry: it runs ${otherEntry}; this install's is ${MAC.entry}`,
      "port: it uses 7500; this home's daemon.port is 7433",
    ]);
    const lines = startupStatusLines(reg);
    expect(lines[0]).toBe(`Starts at login: yes (launchd agent ${LABEL}); matches this install: no`);
    expect(lines).toContain("  Update it to this install with: rig daemon startup on");
  });

  it("the same files reached by another path (a symlink) match by real path", async () => {
    const linkedNode = "/usr/local/bin/node";
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: launchctlPrint(LABEL, "running", AGENT_FILE),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(linkedNode, MAC.entry, ownEnv),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }, { realpath: (file) => (file === linkedNode ? MAC.node : file) }));
    expect(reg.matches?.verdict).toBe("yes");
  });

  it("disabled in launchd: no, with the command that turns it on", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv),
      "launchctl print-disabled gui/501": disabledList({ [LABEL]: "disabled" }),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg).toMatchObject({ startsAtLogin: "no", reason: "launchd has it disabled", turnOn: `launchctl enable gui/501/${LABEL}` });
    expect(startupStatusLines(reg)[0]).toBe(`Starts at login: no (launchd agent ${LABEL}: launchd has it disabled); matches this install: yes`);
  });

  it("a plist that plutil can't read: unknown, never no", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: launchctlPrint(LABEL, "running", AGENT_FILE),
      [`plutil -convert json -o - ${AGENT_FILE}`]: ok("", 1, `${AGENT_FILE}: Property List error: Unexpected character x at line 1\n`),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg.startsAtLogin).toBe("unknown");
    expect(reg.matches?.verdict).toBe("unknown");
    expect(startupStatusLines(reg)[0]).toMatch(/^Starts at login: unknown \(.*plutil exited 1: .*Property List error.*\)\..* This isn't evidence that it isn't set up\.$/);
  });

  it("a disabled list launchctl can't give, or gives in a shape that can't be read: unknown", async () => {
    for (const answer of [ok("", 5, "Could not print disabled services\n"), ok("some other shape\n"), { code: null, stdout: "", stderr: "", failure: "launchctl timed out after 5 s" }]) {
      const exec = scripted({
        [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
        [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv),
        "launchctl print-disabled gui/501": answer,
      });
      const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
      expect(reg.startsAtLogin, JSON.stringify(answer)).toBe("unknown");
      expect(reg.reason).toMatch(/^whether launchd has it disabled couldn't be read/);
    }
  });

  it("a launchctl print that fails or can't be read leaves loaded-now unknown; the file still decides login", async () => {
    for (const answer of [{ code: null, stdout: "", stderr: "", failure: "launchctl isn't installed" }, ok("something else entirely\n"), ok("", 125, "Domain does not support specified action\n")]) {
      const exec = scripted({
        [`launchctl print gui/501/${LABEL}`]: answer,
        [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv),
        "launchctl print-disabled gui/501": disabledList({}),
      });
      const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
      expect(reg.startsAtLogin).toBe("yes");
      expect(reg.now).toMatch(/^unknown \(/);
    }
  });

  it("a LaunchAgents folder that can't be read: unknown", async () => {
    const exec = scripted({ [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL) });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: { failure: "EACCES" } }));
    expect(reg).toMatchObject({ startsAtLogin: "unknown", reason: `${AGENT_FILE} couldn't be read: EACCES` });
  });

  it("a job loaded from outside a LaunchAgents folder doesn't come back at login", async () => {
    const elsewhere = "/tmp/agent.plist";
    const exec = scripted({ [`launchctl print gui/501/${LABEL}`]: launchctlPrint(LABEL, "running", elsewhere) });
    const reg = await readStartupRegistration(probeDeps("darwin", exec));
    expect(reg).toMatchObject({ registered: true, startsAtLogin: "no", now: "running (pid 4242)" });
    expect(startupStatusLines(reg)[0]).toMatch(/^Starts at login: no \(launchd agent .*: it is loaded now from \/tmp\/agent\.plist, but no LaunchAgents folder holds its file/);
  });

  it("a file with neither RunAtLoad nor KeepAlive loads at login without starting: no", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv, {}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg.startsAtLogin).toBe("no");
    expect(reg.reason).toMatch(/neither RunAtLoad nor KeepAlive/);
  });

  it("the earlier samples' fixed label, for this home: read as this home's agent", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`launchctl print gui/501/${EARLIER_STARTUP_NAMES.label}`]: launchctlPrint(EARLIER_STARTUP_NAMES.label, "running", EARLIER_FILE),
      [`plutil -convert json -o - ${EARLIER_FILE}`]: plutil(MAC.node, MAC.entry, { PATH: "/opt/homebrew/bin:/usr/bin:/bin" }),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [EARLIER_FILE]: "present" }));
    expect(reg).toMatchObject({ name: EARLIER_STARTUP_NAMES.label, earlierName: true, startsAtLogin: "yes", matches: { verdict: "yes" } });
    expect(startupStatusLines(reg)[0]).toBe(`Starts at login: yes (launchd agent ${EARLIER_STARTUP_NAMES.label}, the name the earlier samples used); matches this install: yes`);
  });

  it("the earlier fixed label for another home isn't this home's: no, and status names it", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`launchctl print gui/501/${EARLIER_STARTUP_NAMES.label}`]: notLoaded(EARLIER_STARTUP_NAMES.label),
      [`plutil -convert json -o - ${EARLIER_FILE}`]: plutil(MAC.node, MAC.entry, { OPENRIG_HOME: "/Users/you/other-home" }),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [EARLIER_FILE]: "present" }));
    expect(reg).toMatchObject({ registered: false, startsAtLogin: "no", name: LABEL });
    expect(startupStatusLines(reg)[0]).toBe(`Starts at login: no (no launchd agent for this home; launchd agent ${EARLIER_STARTUP_NAMES.label}, the name the earlier samples used, is there for OPENRIG_HOME=/Users/you/other-home). Turn it on with: rig daemon startup on`);
  });
});

// ── systemd ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const LINUX = install(LINUX_HOME);
const UNIT = startupNames(LINUX.home).unit;
const UNIT_FILE = `${LINUX_HOME}/.config/systemd/user/${UNIT}`;
const SHOW = `systemctl --user show ${UNIT} -p LoadState -p ActiveState -p SubState -p MainPID -p FragmentPath -p NeedDaemonReload -p ExecStart -p Environment -p EnvironmentFiles`;
const BUS_FAILURE = ok("", 1, "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined (consider using --machine=<user>@.host --user to connect to bus of other user)\n");
const execStart = (program: string, entry: string) =>
  `ExecStart={ path=${program} ; argv[]=${program} ${entry} ; ignore_errors=no ; start_time=[Sun 2026-12-20 04:18:34 UTC] ; stop_time=[n/a] ; pid=4242 ; code=(null) ; status=0/0 }`;
const show = (over: { program?: string; entry?: string; environment?: string; active?: string; envFiles?: string; load?: string; reload?: string } = {}) => ok([
  `LoadState=${over.load ?? "loaded"}`,
  `ActiveState=${over.active ?? "active"}`,
  `SubState=${over.active === "inactive" ? "dead" : "running"}`,
  `MainPID=${over.active === "inactive" ? 0 : 4242}`,
  `FragmentPath=${UNIT_FILE}`,
  `NeedDaemonReload=${over.reload ?? "no"}`,
  execStart(over.program ?? LINUX.node, over.entry ?? LINUX.entry),
  `Environment=${over.environment ?? "OPENRIG_HOME=/home/you/.openrig OPENRIG_PORT=7433 OPENRIG_DB=/home/you/.openrig/openrig.sqlite OPENRIG_TRANSCRIPTS_ENABLED=true PATH=/usr/bin:/bin \"CODEX_HOME=/home/you/codex home\""}`,
  `EnvironmentFiles=${over.envFiles ?? ""}`,
  "",
].join("\n"));

describe("rig daemon status on Linux: the systemd user unit for this home", () => {
  it("enabled, running, for this install, with linger on: yes, matches yes, at boot yes", async () => {
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"),
      [SHOW]: show(),
      "loginctl show-user 501 -p Linger": ok("Linger=yes\n"),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg).toMatchObject({ manager: "systemd", name: UNIT, registered: true, startsAtLogin: "yes", file: UNIT_FILE, now: "running (pid 4242)", linger: { verdict: "yes" } });
    expect(reg.matches).toEqual({ verdict: "yes", differences: [] });
    expect(startupStatusLines(reg, "you")).toEqual([
      `Starts at login: yes (systemd user unit ${UNIT}); matches this install: yes`,
      `  File: ${UNIT_FILE}`,
      "  Now: running (pid 4242)",
      "  At boot, with no login: yes (linger is on)",
    ]);
  });

  it("not registered (is-enabled prints not-found, exit 4, for both names): no", async () => {
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("not-found\n", 4),
      [`systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]: ok("not-found\n", 4),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg).toMatchObject({ registered: false, startsAtLogin: "no" });
    expect(startupStatusLines(reg)).toEqual(["Starts at login: no (no systemd user unit for this home). Turn it on with: rig daemon startup on"]);
  });

  // systemd 253 added not-found. Through 252 (Ubuntu 22.04, Debian 12, RHEL 8 and 9), is-enabled prints nothing for a
  // missing unit, exits 1, and says why on stderr, where 253 prints not-found for the same answer.
  const missingBefore253 = (unit: string) => ok("", 1, `Failed to get unit file state for ${unit}: No such file or directory\n`);

  it("not registered on systemd 252 or earlier (is-enabled prints nothing, exits 1: No such file or directory, for both names): no, as for not-found", async () => {
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: missingBefore253(UNIT),
      [`systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]: missingBefore253(EARLIER_STARTUP_NAMES.unit),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg).toMatchObject({ registered: false, startsAtLogin: "no" });
    expect(startupStatusLines(reg)).toEqual(["Starts at login: no (no systemd user unit for this home). Turn it on with: rig daemon startup on"]);
  });

  it("systemd 252 or earlier failing to get the unit file state for another reason, with this home's unit file there: unknown, and the earlier name isn't tried", async () => {
    for (const why of ["Access denied", "Connection timed out"]) {
      const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: ok("", 1, `Failed to get unit file state for ${UNIT}: ${why}\n`) });
      const reg = await readStartupRegistration(probeDeps("linux", exec, { [UNIT_FILE]: "present" }));
      expect(reg.startsAtLogin, why).toBe("unknown");
      expect(exec.calls, why).toEqual([`systemctl --user is-enabled ${UNIT}`]);
    }
  });

  it("a user manager that can't be reached, with this home's unit file there: unknown, never no, and the earlier name isn't tried as if this one were absent", async () => {
    const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: BUS_FAILURE });
    const reg = await readStartupRegistration(probeDeps("linux", exec, { [UNIT_FILE]: "present" }));
    expect(reg).toMatchObject({ startsAtLogin: "unknown", file: UNIT_FILE });
    expect(exec.calls).toEqual([`systemctl --user is-enabled ${UNIT}`]);
    expect(startupStatusLines(reg)[0]).toBe(`Starts at login: unknown (systemd user unit ${UNIT}: systemctl --user is-enabled exited 1: Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined (consider using --machine=<user>@.host --user to connect to bus of other user)). This isn't evidence that it isn't set up.`);
  });

  it("is-enabled that isn't installed, times out or prints a word it doesn't document, with this home's unit file there: unknown", async () => {
    for (const answer of [{ code: null, stdout: "", stderr: "", failure: "systemctl isn't installed" }, { code: null, stdout: "", stderr: "", failure: "systemctl timed out after 5 s" }, ok("maybe\n")]) {
      const reg = await readStartupRegistration(probeDeps("linux", scripted({ [`systemctl --user is-enabled ${UNIT}`]: answer }), { [UNIT_FILE]: "present" }));
      expect(reg.startsAtLogin, JSON.stringify(answer)).toBe("unknown");
    }
  });

  // A container, WSL without systemd, a `sudo -u` shell or CI: systemctl can't answer, and no unit file for this home is in
  // the user's unit folder, so there's no unit here to read as this home's.
  it("no answer from systemctl and no unit file for either name in the user's unit folder: no, with why", async () => {
    for (const answer of [BUS_FAILURE, { code: null, stdout: "", stderr: "", failure: "systemctl isn't installed" }]) {
      const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: answer, [`systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]: answer });
      const reg = await readStartupRegistration(probeDeps("linux", exec));
      expect(reg, JSON.stringify(answer)).toMatchObject({ registered: false, startsAtLogin: "no" });
      expect(startupStatusLines(reg)[0]).toMatch(new RegExp(`^Starts at login: no \\(no systemd user unit for this home; systemctl --user is-enabled.+, and ${literally(UNIT_FILE)} isn't there\\)\\. Turn it on with: rig daemon startup on$`));
      expect(exec.calls).toEqual([`systemctl --user is-enabled ${UNIT}`, `systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]);
    }
    // XDG_CONFIG_HOME moves the folder, as it moves where on writes the unit.
    const xdgUnit = `/srv/you-config/systemd/user/${UNIT}`;
    const reg = await readStartupRegistration(probeDeps("linux", scripted({ [`systemctl --user is-enabled ${UNIT}`]: BUS_FAILURE }), { [xdgUnit]: "present" }, { xdgConfigHome: "/srv/you-config" }));
    expect(reg).toMatchObject({ registered: true, startsAtLogin: "unknown", file: xdgUnit });
    // A folder that can't be read stays unknown, with why.
    const unread = await readStartupRegistration(probeDeps("linux", scripted({ [`systemctl --user is-enabled ${UNIT}`]: BUS_FAILURE }), { [UNIT_FILE]: { failure: "EACCES" } }));
    expect(unread).toMatchObject({ registered: true, startsAtLogin: "unknown" });
    expect(unread.reason).toContain(`and ${UNIT_FILE} couldn't be read (EACCES)`);
  });

  it("the earlier samples' unit whose state systemctl can't give, with its file there: unknown, and flagged as a home that couldn't be read", async () => {
    const EARLIER_UNIT_FILE = `${LINUX_HOME}/.config/systemd/user/${EARLIER_STARTUP_NAMES.unit}`;
    const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: BUS_FAILURE, [`systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]: BUS_FAILURE });
    const reg = await readStartupRegistration(probeDeps("linux", exec, { [EARLIER_UNIT_FILE]: "present" }));
    expect(reg).toMatchObject({ name: EARLIER_STARTUP_NAMES.unit, earlierName: true, homeUnknown: true, startsAtLogin: "unknown" });
    expect(reg.reason).toMatch(/^whether it runs this home's daemon couldn't be read \(systemctl --user is-enabled exited 1: Failed to connect/);
  });

  it("a unit for another install (another node, another entry, another home): matches no", async () => {
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"),
      [SHOW]: show({ program: "/home/you/.nvm/versions/node/v24.1.0/bin/node", entry: "/home/you/.nvm/versions/node/v24.1.0/lib/node_modules/@openrig/cli/daemon/dist/index.js", environment: "OPENRIG_HOME=/srv/other OPENRIG_DB=/srv/other/openrig.sqlite" }),
      "loginctl show-user 501 -p Linger": ok("Linger=no\n"),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg.matches?.verdict).toBe("no");
    expect(reg.matches?.differences).toEqual([
      `node: it runs /home/you/.nvm/versions/node/v24.1.0/bin/node; this install runs ${LINUX.node}`,
      `daemon entry: it runs /home/you/.nvm/versions/node/v24.1.0/lib/node_modules/@openrig/cli/daemon/dist/index.js; this install's is ${LINUX.entry}`,
      `OPENRIG_HOME: it uses /srv/other; this home is ${LINUX.home}`,
      `database: it uses /srv/other/openrig.sqlite; this home's db.path is ${LINUX.db}`,
    ]);
    expect(startupStatusLines(reg, "you")).toContain("  At boot, with no login: no (linger is off: it starts when you log in and stops when you log out). Turn it on with: loginctl enable-linger you");
  });

  it("disabled: no, with the command that enables it; linger isn't asked", async () => {
    const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: ok("disabled\n", 1), [SHOW]: show({ active: "inactive" }) });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg).toMatchObject({ startsAtLogin: "no", reason: "it is disabled", turnOn: `systemctl --user enable --now ${UNIT}`, now: "not running (inactive, dead)" });
    expect(reg.linger).toBeUndefined();
    expect(startupStatusLines(reg)[0]).toBe(`Starts at login: no (systemd user unit ${UNIT}: it is disabled); matches this install: yes`);
  });

  it("linger that loginctl can't give: unknown", async () => {
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"),
      [SHOW]: show(),
      "loginctl show-user 501 -p Linger": ok("", 1, "Failed to look up user 501: No such process\n"),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg.linger).toEqual({ verdict: "unknown", reason: "loginctl show-user exited 1: Failed to look up user 501: No such process" });
    expect(startupStatusLines(reg)).toContain("  At boot, with no login: unknown (loginctl show-user exited 1: Failed to look up user 501: No such process)");
  });

  it("an EnvironmentFile= that may set OPENRIG_HOME: matches unknown, not yes", async () => {
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"),
      [SHOW]: show({ environment: "PATH=/usr/bin:/bin", envFiles: "/home/you/.config/openrig.env (ignore_errors=no)" }),
      "loginctl show-user 501 -p Linger": ok("Linger=yes\n"),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg.matches?.verdict).toBe("unknown");
    expect(reg.matches?.reason).toMatch(/OPENRIG_HOME.*couldn't be read \(its EnvironmentFile= may set them\)/);
  });

  it("a unit systemd hasn't loaded yet (show reads not-found, or a reload is due): matches unknown, with the command", async () => {
    for (const over of [{ load: "not-found" }, { reload: "yes" }]) {
      const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"), [SHOW]: show(over), "loginctl show-user 501 -p Linger": ok("Linger=yes\n") });
      const reg = await readStartupRegistration(probeDeps("linux", exec));
      expect(reg.matches?.verdict, JSON.stringify(over)).toBe("unknown");
      expect(reg.matches?.reason).toMatch(/systemctl --user daemon-reload/);
    }
  });

  it("show that fails leaves matches and now unknown, while is-enabled still decides login", async () => {
    const exec = scripted({ [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"), [SHOW]: BUS_FAILURE, "loginctl show-user 501 -p Linger": ok("Linger=yes\n") });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg.startsAtLogin).toBe("yes");
    expect(reg.matches?.verdict).toBe("unknown");
    expect(reg.now).toMatch(/^unknown \(systemctl --user show exited 1/);
  });

  it("the earlier samples' fixed unit, with no OPENRIG_HOME (the default home): this home's unit", async () => {
    const earlierShow = SHOW.replace(UNIT, EARLIER_STARTUP_NAMES.unit);
    const exec = scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("not-found\n", 4),
      [`systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]: ok("enabled\n"),
      [earlierShow]: show({ environment: "PATH=/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin" }),
      "loginctl show-user 501 -p Linger": ok("Linger=yes\n"),
    });
    const reg = await readStartupRegistration(probeDeps("linux", exec));
    expect(reg).toMatchObject({ name: EARLIER_STARTUP_NAMES.unit, earlierName: true, startsAtLogin: "yes", matches: { verdict: "yes" } });
  });

  it("reads show's quoting: quoted items, C escapes, a value with spaces", () => {
    // As systemd 259 prints Environment= set from: "A0_SPACE=a b" "A0_PCT=50%%" A0_PLAIN=x "A0_QUOTE=say \"hi\"" "A0_BACKSLASH=c:\\d"
    expect(splitSystemdItems('"A0_SPACE=a b" A0_PCT=50% A0_PLAIN=x "A0_QUOTE=say \\"hi\\"" "A0_BACKSLASH=c:\\\\d"'))
      .toEqual(["A0_SPACE=a b", "A0_PCT=50%", "A0_PLAIN=x", 'A0_QUOTE=say "hi"', "A0_BACKSLASH=c:\\d"]);
    const spaced = "/opt/my tools/node";
    expect(readExecStart(execStart(spaced, "/opt/my tools/lib/index.js"), "/opt/my tools/lib/index.js")).toEqual({ program: spaced, entry: "/opt/my tools/lib/index.js" });
    expect(readExecStart(execStart("/usr/bin/node", "/x/index.js --ignored"), "/x/index.js")).toEqual({ program: "/usr/bin/node", entry: "/x/index.js" });
    expect(readExecStart("garbage", "/x/index.js")).toEqual({});
  });

  it("a unit whose ExecStart can't be read: matches unknown", () => {
    const matches = compareToInstall({ env: new Map([["OPENRIG_HOME", LINUX.home]]) }, { realpath: (file) => file, userHome: LINUX_HOME, install: LINUX });
    expect(matches).toEqual({ verdict: "unknown", differences: [], reason: "its program, its daemon entry couldn't be read" });
  });
});

describe("rig daemon status on another system", () => {
  it("says it isn't checked, and runs no probe", async () => {
    const exec = scripted({});
    const reg = await readStartupRegistration(probeDeps("win32", exec));
    expect(reg).toMatchObject({ manager: null, startsAtLogin: "not-checked" });
    expect(exec.calls).toEqual([]);
    expect(startupStatusLines(reg)).toEqual(["Starts at login: not checked on this system (rig reads launchd agents on macOS and systemd user units on Linux)."]);
  });
});

// ── The file `rig daemon startup --print` prints ────────────────────────────────────────────────────────────────────

describe("the names: one registration per home", () => {
  it("are sha256 of the resolved home, 12 hex characters, in the label and the unit", () => {
    const id = createHash("sha256").update("/home/you/.openrig").digest("hex").slice(0, 12);
    expect(startupNames("/home/you/.openrig")).toEqual({ label: `dev.openrig.daemon.${id}`, unit: `openrig-daemon-${id}.service` });
    expect(startupNames("/home/you/.openrig/")).toEqual(startupNames("/home/you/.openrig"));
    expect(startupNames("/home/you/second-home").unit).not.toBe(startupNames("/home/you/.openrig").unit);
  });
});

describe("the environment the file carries: a deliberate subset of what rig daemon start gives its child", () => {
  const base = {
    PATH: "/opt/node/bin:/usr/bin:/bin", CODEX_HOME: "/home/you/.codex", CLAUDE_CONFIG_DIR: "/home/you/.claude-work", LANG: "en_US.UTF-8",
    TERM: "xterm-256color", SSH_AUTH_SOCK: "/tmp/ssh-agent.sock", OPENRIG_URL: "http://127.0.0.1:7433", OPENRIG_SESSION_NAME: "seat@rig",
    OPENRIG_AUTH_BEARER_TOKEN: "op-secret-value", GITHUB_TOKEN: "gh-secret-value", CODEX_API_KEY: "codex-secret-value",
  };
  const daemonEnv = buildDaemonEnv(base, { port: 7500, host: "127.0.0.1", db: "/data/openrig.sqlite", transcriptsEnabled: false, transcriptsPath: "/data/transcripts" });
  const made = startupInstall({ daemonEnv, node: "/opt/node/bin/node", entry: "/opt/node/lib/node_modules/@openrig/cli/daemon/dist/index.js", home: "/home/you/.openrig" });

  it("carries start's daemon settings, PATH and the agents' sign-in folders, and nothing of the session", () => {
    expect(made.env).toEqual([
      ["OPENRIG_HOME", "/home/you/.openrig"],
      ["OPENRIG_PORT", "7500"],
      ["OPENRIG_DB", "/data/openrig.sqlite"],
      ["OPENRIG_BIND_HOST", "127.0.0.1"],
      ["OPENRIG_HOST", "127.0.0.1"],
      ["OPENRIG_TRANSCRIPTS_ENABLED", "false"],
      ["OPENRIG_TRANSCRIPTS_PATH", "/data/transcripts"],
      ["PATH", "/opt/node/bin:/usr/bin:/bin"],
      ["CODEX_HOME", "/home/you/.codex"],
      ["CLAUDE_CONFIG_DIR", "/home/you/.claude-work"],
      ["LANG", "en_US.UTF-8"],
    ]);
    expect(daemonEnv[DAEMON_STATE_BY_LAUNCHER_ENV], "the launcher's marker is in start's child environment").toBe("1");
  });

  it("never carries the launcher's marker or a secret, and names the secrets it left out (never their values)", () => {
    for (const content of [renderSystemdUnit(made, "x.service"), renderLaunchdPlist(made, "x", "/home/you")]) {
      expect(content).not.toContain(DAEMON_STATE_BY_LAUNCHER_ENV);
      for (const secret of ["op-secret-value", "gh-secret-value", "codex-secret-value", "OPENRIG_URL", "SSH_AUTH_SOCK", "OPENRIG_SESSION_NAME", "TERM="]) expect(content).not.toContain(secret);
    }
    // CODEX_API_KEY is scrubbed by buildDaemonEnv (CODEX_*), so start never gives it to the daemon either.
    expect(made.secretsLeftOut).toEqual(["GITHUB_TOKEN", "OPENRIG_AUTH_BEARER_TOKEN"]);
    const file = renderStartupFile(made, { platform: "linux", userHome: "/home/you", uid: 1000, user: "you", xdgConfigHome: undefined, homeExists: true });
    expect(file.guidance).toContain("  Secret by their names: GITHUB_TOKEN, OPENRIG_AUTH_BEARER_TOKEN");
    expect(file.guidance).toContain("  Others: OPENRIG_SESSION_NAME, OPENRIG_URL");
    expect(file.guidance).toContain("Not listed: this terminal's and login's own (SSH_AUTH_SOCK, TERM), which the manager gives the daemon itself or a daemon doesn't need.");
    expect(file.guidance.join("\n")).not.toContain("secret-value");
  });
});

describe("the systemd user unit", () => {
  const unit = renderSystemdUnit(LINUX, UNIT);
  const lines = unit.split("\n");

  it("runs this install's node and daemon entry, with this home's environment", () => {
    expect(lines).toContain(`ExecStart=${LINUX.node} ${LINUX.entry}`);
    expect(lines).toContain(`Environment="OPENRIG_HOME=${LINUX.home}"`);
    expect(lines).toContain('Environment="OPENRIG_PORT=7433"');
    expect(lines).toContain(`Environment="OPENRIG_DB=${LINUX.db}"`);
    expect(lines).toContain('Environment="PATH=/usr/bin:/usr/bin:/bin"');
    expect(lines).toContain(`Environment="CODEX_HOME=${LINUX_HOME}/.codex"`);
    expect(unit).not.toContain(DAEMON_SUPERVISOR_ENV);
    expect(lines).toContain(`StandardOutput=append:${LINUX.home}/daemon.log`);
    expect(lines).toContain(`StandardError=append:${LINUX.home}/daemon.log`);
    expect(lines).toContain("WantedBy=default.target");
    expect(lines).toContain("Type=exec");
  });

  it("restarts after a failure but not after exit 69, and stops the daemon alone (KillMode=mixed)", () => {
    expect(lines).toContain("Restart=on-failure");
    expect(lines).toContain("RestartPreventExitStatus=69");
    expect(lines).toContain("KillMode=mixed");
    expect(unit).not.toMatch(/^KillMode=process/m);
  });

  it("writes %, $, quotes and spaces so systemd reads them back exactly", () => {
    const odd = install(LINUX_HOME, { node: "/opt/my tools/node", entry: "/opt/50%/$HOME/index.js" });
    const oddUnit = renderSystemdUnit({ ...odd, home: "/home/you/100%", logFile: "/home/you/100%/daemon.log", env: [["OPENRIG_HOME", "/home/you/100%"], ["PATH", 'a "b" c\\d']] }, "x.service").split("\n");
    expect(oddUnit).toContain('ExecStart="/opt/my tools/node" /opt/50%%/$$HOME/index.js');
    expect(oddUnit).toContain('Environment="OPENRIG_HOME=/home/you/100%%"');
    expect(oddUnit).toContain('Environment="PATH=a \\"b\\" c\\\\d"');
    expect(oddUnit).toContain("StandardOutput=append:/home/you/100%%/daemon.log");
    expect(oddUnit).toContain("Description=OpenRig daemon for /home/you/100%%");
  });

  it("refuses a value with a control character rather than write a file systemd would read differently", () => {
    expect(() => renderSystemdUnit({ ...LINUX, env: [...LINUX.env, ["LANG", "en\nUS"]] }, UNIT)).toThrow(/LANG holds a control character/);
  });
});

describe("the launchd agent", () => {
  const plist = renderLaunchdPlist(MAC, LABEL, MAC_HOME);
  const flat = plist.replace(/\n\s*/g, "");

  it("runs this install's node and daemon entry, with this home's environment and launchd named as the supervisor", () => {
    expect(flat).toContain(`<key>Label</key><string>${LABEL}</string>`);
    expect(flat).toContain(`<key>ProgramArguments</key><array><string>${MAC.node}</string><string>${MAC.entry}</string></array>`);
    expect(flat).toContain(`<key>${DAEMON_SUPERVISOR_ENV}</key><string>launchd</string>`);
    expect(flat).toContain(`<key>OPENRIG_HOME</key><string>${MAC.home}</string>`);
    expect(flat).toContain("<key>OPENRIG_PORT</key><string>7433</string>");
    expect(flat).toContain(`<key>OPENRIG_DB</key><string>${MAC.db}</string>`);
    expect(flat).toContain("<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>");
    expect(flat).toContain(`<key>CODEX_HOME</key><string>${MAC_HOME}/.codex</string>`);
    expect(flat).toContain(`<key>StandardOutPath</key><string>${MAC.home}/daemon.log</string>`);
    expect(flat).toContain(`<key>StandardErrorPath</key><string>${MAC.home}/daemon.log</string>`);
    expect(flat).toContain(`<key>WorkingDirectory</key><string>${MAC_HOME}</string>`);
  });

  it("is kept alive after a crash or a failure, not after a clean exit (a failed bind under launchd); keeps the seats; isn't throttled", () => {
    expect(flat).toContain("<key>RunAtLoad</key><true/>");
    expect(flat).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/><key>Crashed</key><true/></dict>");
    expect(flat).toContain("<key>AbandonProcessGroup</key><true/>");
    expect(flat).toContain("<key>ProcessType</key><string>Interactive</string>");
  });

  it("escapes XML in values", () => {
    const odd = renderLaunchdPlist({ ...MAC, env: [["PATH", "/a&b/<c>"]] }, LABEL, MAC_HOME);
    expect(odd).toContain("<string>/a&amp;b/&lt;c&gt;</string>");
  });

  it("is the plist status reads back as this install's", async () => {
    const env = Object.fromEntries([...plist.matchAll(/<key>([A-Z_]+)<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => [m[1]!, m[2]!]).filter(([key]) => key !== "Label" ));
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, env),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }));
    expect(reg).toMatchObject({ startsAtLogin: "yes", matches: { verdict: "yes" } });
  });
});

describe("renderStartupFile: where the file goes and how to load it", () => {
  it("macOS: the per-user LaunchAgents folder and launchctl bootstrap in the person's GUI domain", () => {
    const file = renderStartupFile(MAC, { platform: "darwin", userHome: MAC_HOME, uid: 501, user: "you", xdgConfigHome: undefined, homeExists: true });
    expect(file).toMatchObject({ manager: "launchd", name: LABEL, path: AGENT_FILE });
    expect(file.guidance).toContain(`  rig daemon startup --print > ${AGENT_FILE}`);
    expect(file.guidance).toContain(`  launchctl bootstrap gui/501 ${AGENT_FILE}`);
  });

  it("Linux: the systemd user folder (XDG_CONFIG_HOME when set), enable --now, and linger", () => {
    const file = renderStartupFile(LINUX, { platform: "linux", userHome: LINUX_HOME, uid: 1000, user: "you", xdgConfigHome: "/home/you/cfg", homeExists: false });
    expect(file.path).toBe(`/home/you/cfg/systemd/user/${UNIT}`);
    expect(file.guidance).toContain(`  systemctl --user enable --now ${UNIT}`);
    expect(file.guidance).toContain("To start it at boot and keep it running after you log out: loginctl enable-linger you");
    expect(file.guidance.join("\n")).toContain(`mkdir -p ${LINUX.home}`);
  });

  it("another system: a plain refusal, no file", () => {
    expect(() => renderStartupFile(LINUX, { platform: "win32", userHome: "C:\\Users\\you", uid: undefined, user: "you", xdgConfigHome: undefined, homeExists: true }))
      .toThrow("rig daemon startup --print prints a launchd agent (macOS) or a systemd user unit (Linux); this system is win32.");
  });
});

// ── The commands ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe("the rig daemon commands", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const refused: LifecycleDeps["fetch"] = async () => {
    const error = new Error("fetch failed") as Error & { cause?: { code: string } };
    error.cause = { code: "ECONNREFUSED" };
    throw error;
  };
  const stoppedDeps = (over: Partial<LifecycleDeps> = {}): LifecycleDeps => ({
    spawn: vi.fn() as unknown as LifecycleDeps["spawn"], fetch: vi.fn(refused), kill: vi.fn(() => true),
    readFile: vi.fn(() => null), writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 0), isProcessAlive: vi.fn(() => false), sleep: async () => {}, ...over,
  });
  const output = () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    return () => log.mock.calls.map((call) => String(call[0]));
  };

  it("rig daemon status prints the startup lines after the daemon's own, whatever its state", async () => {
    const lines = output();
    const registration = { manager: "systemd" as const, registered: true, name: UNIT, startsAtLogin: "yes" as const, matches: { verdict: "yes" as const, differences: [] } };
    await daemonCommand(stoppedDeps({ startupRegistration: async () => registration })).parseAsync(["status"], { from: "user" });
    const printed = lines();
    expect(printed.at(-1)).toBe(`Starts at login: yes (systemd user unit ${UNIT}); matches this install: yes`);
    expect(printed.findIndex((line) => line.startsWith("Starts at login"))).toBeGreaterThan(0);
  });

  it("rig daemon status says unknown when the read itself throws", async () => {
    const lines = output();
    await daemonCommand(stoppedDeps({ startupRegistration: async () => { throw new Error("config unreadable"); } })).parseAsync(["status"], { from: "user" });
    expect(lines().at(-1)).toBe("Starts at login: unknown (it couldn't be read: config unreadable). This isn't evidence that it isn't set up.");
  });

  it("rig daemon status with no startup read (older test doubles) prints the daemon's lines only", async () => {
    const lines = output();
    await daemonCommand(stoppedDeps()).parseAsync(["status"], { from: "user" });
    expect(lines().some((line) => line.startsWith("Starts at login"))).toBe(false);
  });

  it("rig daemon startup --print writes this platform's file for this home to stdout and the steps to stderr, and nothing else", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    await daemonCommand(stoppedDeps()).parseAsync(["startup", "--print"], { from: "user" });
    const printed = stdout.mock.calls.map((call) => String(call[0])).join("");
    const steps = stderr.mock.calls.map((call) => String(call[0])).join("\n");
    const names = startupNames(OPENRIG_DIR);
    if (process.platform === "linux") {
      expect(process.exitCode).toBeUndefined();
      expect(printed).toMatch(/^# The OpenRig daemon for OPENRIG_HOME=/);
      expect(printed).toContain(`Environment="OPENRIG_HOME=${path.resolve(OPENRIG_DIR)}"`);
      expect(printed).toContain("KillMode=mixed");
      expect(printed).toContain(process.execPath.replace(/%/g, "%%"));
      expect(printed).toMatch(/ExecStart=.* \S*daemon\/dist\/index\.js"?$/m);
      expect(steps).toContain(`systemctl --user enable --now ${names.unit}`);
      expect(steps).toContain("Nothing was written or enabled.");
    } else if (process.platform === "darwin") {
      expect(printed).toContain(`<string>${names.label}</string>`);
      expect(steps).toContain("launchctl bootstrap gui/");
    } else {
      expect(process.exitCode).toBe(1);
      expect(printed).toBe("");
    }
  });

  it("rig daemon startup without --print says how to use it, and fails", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await daemonCommand(stoppedDeps()).parseAsync(["startup"], { from: "user" });
    expect(process.exitCode).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls[0]?.[0])).toContain("rig daemon startup --print");
  });
});

// ── r1: status says less when it can't know ──────────────────────────────────────────────────────────────────────────

describe("an EnvironmentFile= status can't read may set what it would otherwise compare (systemd gives the file precedence)", () => {
  const unreadFile = "/home/you/.config/openrig.env (ignore_errors=no)";
  const linux = (showAnswer: ProbeRun, linger = "Linger=yes\n") => scripted({
    [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"), [SHOW]: showAnswer, "loginctl show-user 501 -p Linger": ok(linger),
  });

  it("every visible value matching, plus an unread file: matches unknown, not yes", async () => {
    const reg = await readStartupRegistration(probeDeps("linux", linux(show({ envFiles: unreadFile }))));
    // A compares the bind host too, so an unread file may set that as well.
    expect(reg.matches).toEqual({ verdict: "unknown", differences: [], reason: "OPENRIG_HOME, OPENRIG_PORT, OPENRIG_DB, OPENRIG_BIND_HOST couldn't be read (its EnvironmentFile= may set them)" });
  });

  it("a visible port that differs, plus an unread file: unknown, since the file may set it back", async () => {
    const environment = "OPENRIG_HOME=/home/you/.openrig OPENRIG_PORT=7500 OPENRIG_DB=/home/you/.openrig/openrig.sqlite PATH=/usr/bin:/bin";
    const reg = await readStartupRegistration(probeDeps("linux", linux(show({ environment, envFiles: unreadFile }))));
    expect(reg.matches?.verdict).toBe("unknown");
    expect(reg.matches?.differences).toEqual([]);
  });

  it("a node and entry that differ stay a definite no, with only those differences", async () => {
    const reg = await readStartupRegistration(probeDeps("linux", linux(show({ program: "/opt/other/node", entry: "/opt/other/index.js", envFiles: unreadFile }))));
    expect(reg.matches).toEqual({ verdict: "no", differences: [
      `node: it runs /opt/other/node; this install runs ${LINUX.node}`,
      `daemon entry: it runs /opt/other/index.js; this install's is ${LINUX.entry}`,
    ] });
  });

  it("the earlier samples' unit with an unread file: whether it runs this home's daemon is unknown, whichever home it shows", async () => {
    const earlierShow = SHOW.replace(UNIT, EARLIER_STARTUP_NAMES.unit);
    for (const environment of ["OPENRIG_HOME=/home/you/.openrig PATH=/usr/bin:/bin", "OPENRIG_HOME=/srv/other PATH=/usr/bin:/bin"]) {
      const exec = scripted({
        [`systemctl --user is-enabled ${UNIT}`]: ok("not-found\n", 4),
        [`systemctl --user is-enabled ${EARLIER_STARTUP_NAMES.unit}`]: ok("enabled\n"),
        [earlierShow]: show({ environment, envFiles: unreadFile }),
        "loginctl show-user 501 -p Linger": ok("Linger=yes\n"),
      });
      const reg = await readStartupRegistration(probeDeps("linux", exec));
      expect(reg, environment).toMatchObject({ registered: true, earlierName: true, name: EARLIER_STARTUP_NAMES.unit, startsAtLogin: "unknown",
        reason: "whether it runs this home's daemon couldn't be read (its EnvironmentFile= may set OPENRIG_HOME)" });
      expect(startupStatusLines(reg)[0]).toMatch(/^Starts at login: unknown \(systemd user unit openrig-daemon\.service, the name the earlier samples used: whether it runs this home's daemon couldn't be read/);
    }
  });
});

describe("a launchd agent's own Disabled key, with launchctl's override on top", () => {
  const disabledByDefault = { RunAtLoad: true, KeepAlive: { SuccessfulExit: false, Crashed: true }, Disabled: true };
  const read = (extra: Record<string, unknown>, overrides: Record<string, string>) => readStartupRegistration(probeDeps("darwin", scripted({
    [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
    [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv, extra),
    "launchctl print-disabled gui/501": disabledList(overrides),
  }), { [AGENT_FILE]: "present" }));

  it("disabled by its file, with no override: no, with the command that enables it", async () => {
    const reg = await read(disabledByDefault, {});
    expect(reg).toMatchObject({ startsAtLogin: "no", reason: "its file sets Disabled, and launchd has no override for it", turnOn: `launchctl enable gui/501/${LABEL}` });
  });

  it("disabled by its file but enabled with launchctl enable: yes", async () => {
    expect((await read(disabledByDefault, { [LABEL]: "enabled" })).startsAtLogin).toBe("yes");
  });

  it("disabled with launchctl disable, whatever the file says: no", async () => {
    for (const extra of [{ ...disabledByDefault, Disabled: false }, { RunAtLoad: true }]) {
      expect(await read(extra, { [LABEL]: "disabled" }), JSON.stringify(extra)).toMatchObject({ startsAtLogin: "no", reason: "launchd has it disabled" });
    }
  });

  it("a Disabled key that isn't true or false: unknown", async () => {
    expect((await read({ RunAtLoad: true, Disabled: "yes" }, {})).startsAtLogin).toBe("unknown");
  });
});

describe("a unit enabled only until this machine restarts doesn't start at boot, linger or not", () => {
  const runtime = (linger: string) => readStartupRegistration(probeDeps("linux", scripted({
    [`systemctl --user is-enabled ${UNIT}`]: ok("enabled-runtime\n"), [SHOW]: show(), "loginctl show-user 501 -p Linger": ok(linger),
  })));

  it("with linger on: at boot, no, and how to keep it enabled", async () => {
    const lines = startupStatusLines(await runtime("Linger=yes\n"), "you");
    expect(lines).toContain(`  At boot, with no login: no (it's enabled only until this machine restarts). Keep it enabled with: systemctl --user enable ${UNIT}`);
    expect(lines).not.toContain("  At boot, with no login: yes (linger is on)");
  });

  it("with linger off: no, and both commands", async () => {
    expect(startupStatusLines(await runtime("Linger=no\n"), "you"))
      .toContain(`  At boot, with no login: no (it's enabled only until this machine restarts, and linger is off). Keep it enabled with: systemctl --user enable ${UNIT}; then turn linger on with: loginctl enable-linger you`);
  });

  it("enabled to last: linger decides, as before", async () => {
    const lasting = (linger: string) => readStartupRegistration(probeDeps("linux", scripted({
      [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"), [SHOW]: show(), "loginctl show-user 501 -p Linger": ok(linger),
    })));
    expect(startupStatusLines(await lasting("Linger=yes\n"), "you")).toContain("  At boot, with no login: yes (linger is on)");
    expect(startupStatusLines(await lasting("Linger=no\n"), "you").some((line) => line.startsWith("  At boot, with no login: no (linger is off"))).toBe(true);
  });
});

describe("the printed steps can be copied as they are", () => {
  const spacedHome = "/home/you/my rig's home";
  const spaced = startupInstall({ daemonEnv: buildDaemonEnv({ PATH: "/usr/bin:/bin" }, { port: 7433, db: `${spacedHome}/openrig.sqlite` }), node: LINUX.node, entry: LINUX.entry, home: spacedHome });
  const spacedUnit = startupNames(spacedHome).unit;

  it("Linux: paths with a space or a quote are quoted, the folder is made before the redirect, and the home before the manager starts", () => {
    const file = renderStartupFile(spaced, { platform: "linux", userHome: "/home/you", uid: 1000, user: "you", xdgConfigHome: "/home/you/my config", homeExists: false });
    const steps = file.guidance;
    const at = (line: string) => { const found = steps.indexOf(line); expect(found, line).toBeGreaterThanOrEqual(0); return found; };
    const home = at("  mkdir -p '/home/you/my rig'\\''s home'");
    const dir = at("  mkdir -p '/home/you/my config/systemd/user'");
    const save = at(`  rig daemon startup --print > '/home/you/my config/systemd/user/${spacedUnit}'`);
    const start = at(`  systemctl --user enable --now ${spacedUnit}`);
    expect(home < start && dir < save && save < start).toBe(true);
  });

  it("macOS: LaunchAgents is made before the redirect into it, and the bootstrap path is quoted", () => {
    const file = renderStartupFile(MAC, { platform: "darwin", userHome: "/Users/you me", uid: 501, user: "you", xdgConfigHome: undefined, homeExists: true });
    const plist = `'/Users/you me/Library/LaunchAgents/${LABEL}.plist'`;
    const dir = file.guidance.indexOf("  mkdir -p '/Users/you me/Library/LaunchAgents'");
    const save = file.guidance.indexOf(`  rig daemon startup --print > ${plist}`);
    expect(dir).toBeGreaterThanOrEqual(0);
    expect(save).toBeGreaterThan(dir);
    expect(file.guidance).toContain(`  launchctl bootstrap gui/501 ${plist}`);
  });

  it("status's load-now command quotes the file too", async () => {
    const home = "/Users/you me";
    const file = `${home}/Library/LaunchAgents/${LABEL}.plist`;
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
      [`plutil -convert json -o - ${file}`]: plutil(MAC.node, MAC.entry, ownEnv),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [file]: "present" }, { userHome: home }));
    expect(reg.now).toBe(`not loaded now; it loads at the next login, or now with: launchctl bootstrap gui/501 '${file}'`);
  });

  it("the stop-first step says what the manager's start does while the port is held: exit 69 under systemd, exit 0 under launchd, neither restarted", () => {
    const linux = renderStartupFile(LINUX, { platform: "linux", userHome: LINUX_HOME, uid: 1000, user: "you", xdgConfigHome: undefined, homeExists: true });
    const mac = renderStartupFile(MAC, { platform: "darwin", userHome: MAC_HOME, uid: 501, user: "you", xdgConfigHome: undefined, homeExists: true });
    expect(linux.guidance).toContain("First stop a daemon you started yourself (rig daemon stop): while it holds the port, the unit's start ends with exit 69, which systemd doesn't restart. The seats keep running.");
    expect(mac.guidance).toContain("First stop a daemon you started yourself (rig daemon stop): while it holds the port, the agent's daemon ends with exit 0, which launchd doesn't restart. The seats keep running.");
    expect(mac.guidance.join("\n")).not.toContain("exit 69");
  });
});

describe("what the file leaves out is named, all of it, never by value", () => {
  it("every variable a hand start would pass that the file doesn't carry, and which of those look like secrets (_KEY included)", () => {
    const daemonEnv = buildDaemonEnv({
      PATH: "/usr/bin:/bin", HTTPS_PROXY: "http://proxy.example:3128", NODE_EXTRA_CA_CERTS: "/etc/corp-ca.pem", ANTHROPIC_BASE_URL: "https://gateway.example",
      AWS_SECRET_ACCESS_KEY: "aws-secret-value", MY_SERVICE_KEY: "service-key-value",
    }, { port: 7433, db: LINUX.db });
    const made = startupInstall({ daemonEnv, node: LINUX.node, entry: LINUX.entry, home: LINUX.home }) as StartupInstall & { notCarried?: string[] };
    expect(made.notCarried).toEqual(["ANTHROPIC_BASE_URL", "AWS_SECRET_ACCESS_KEY", "HTTPS_PROXY", "MY_SERVICE_KEY", "NODE_EXTRA_CA_CERTS"]);
    expect(made.secretsLeftOut).toEqual(["AWS_SECRET_ACCESS_KEY", "MY_SERVICE_KEY"]);
    const steps = renderStartupFile(made, { platform: "linux", userHome: LINUX_HOME, uid: 1000, user: "you", xdgConfigHome: undefined, homeExists: true }).guidance.join("\n");
    // Provider settings first (a seat that loses one fails quietly), then the secret-looking names.
    const provider = steps.indexOf("  Proxy, CA and provider settings: ANTHROPIC_BASE_URL, HTTPS_PROXY, NODE_EXTRA_CA_CERTS");
    const secret = steps.indexOf("  Secret by their names: AWS_SECRET_ACCESS_KEY, MY_SERVICE_KEY");
    expect(steps).toContain("A daemon you start by hand (rig daemon start) would also get these from this shell; the file leaves them out (names only, never values):");
    expect(provider).toBeGreaterThan(0);
    expect(secret).toBeGreaterThan(provider);
    for (const value of ["proxy.example", "corp-ca", "gateway.example", "aws-secret-value", "service-key-value"]) expect(steps).not.toContain(value);
  });

  it("the file carries every variable buildDaemonEnv sets from a start's options, as buildDaemonEnv itself names them", () => {
    const named = (lifecycle as Record<string, unknown>)["DAEMON_ENV_FROM_OPTIONS"] as readonly string[] | undefined;
    expect(named).toBeDefined();
    const every = buildDaemonEnv({}, { port: 7500, host: "127.0.0.1", db: "/data/openrig.sqlite", transcriptsEnabled: true, transcriptsPath: "/data/t",
      transcriptsLines: 50, transcriptsPollIntervalSeconds: 5, skipKernelBoot: true, allowDbConflict: true });
    expect(Object.keys(every).filter((key) => key !== DAEMON_STATE_BY_LAUNCHER_ENV).sort()).toEqual([...named!].sort());
    const made = startupInstall({ daemonEnv: every, node: LINUX.node, entry: LINUX.entry, home: LINUX.home, platform: "linux" });
    const carried = made.env.map(([key]) => key);
    // All of them but one start's own choices, --no-kernel and --allow-db-conflict: a login registration never takes those
    // from a shell, and says so by name.
    const oneStart = ["OPENRIG_NO_KERNEL", "OPENRIG_ALLOW_DB_CONFLICT"];
    for (const name of named!) expect(carried.includes(name), name).toBe(!oneStart.includes(name));
    for (const name of oneStart) {
      expect(made.privateEnv.map(([key]) => key)).not.toContain(name);
      expect(made.leftOut).toContainEqual({ name, why: "one start's choice, from rig daemon start --no-kernel or --allow-db-conflict, never a login registration's" });
    }
  });

  it("the per-home id is the daemon's own, from the daemon package", async () => {
    // Not a literal: vite resolves a literal import() when it loads the file, and a missing export would fail every test in it.
    const specifier = "@openrig/daemon/home-instance-id";
    const { homeInstanceId } = await import(/* @vite-ignore */ specifier) as { homeInstanceId: (home: string) => string };
    for (const home of ["/home/you/.openrig", "/home/you/.openrig/", "/srv/rig/../rig/home"]) expect(startupNames(home).unit).toBe(`openrig-daemon-${homeInstanceId(home)}.service`);
  });
});

// ── rig daemon startup on: the environment it records, and what status reads back ───────────────────────────────────

describe("the environment rig daemon startup on records: what rig daemon start gives its child, less this terminal's own", () => {
  const odd = `x${String.fromCharCode(0xfeff)}y`;
  const shell: Record<string, string> = {
    PATH: "/opt/node/bin:/usr/bin:/bin", HOME: "/home/you", USER: "you", LANG: "en_US.UTF-8", TZ: "Pacific/Kiritimati",
    OPENAI_API_KEY: "sk-test-secret-value", GH_TOKEN: "gh-test-secret-value", OPENRIG_AUTH_BEARER_TOKEN: "op-test-secret-value",
    A_TEST_VAR: "a b 'c' $HOME %h \\ \n second line", B_TEST_VAR: 'say "hi" and `date` \\',
    TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3", TMUX_TMPDIR: "/home/you/.tmux-tmp", TERM: "tmux-256color",
    SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1", SSH_CONNECTION: "1 2 3 4", PWD: "/home/you/project", OLDPWD: "/", SHLVL: "2", _: "/usr/bin/rig",
    XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", INVOCATION_ID: "abc",
    OPENRIG_NODE_ID: "node-1", OPENRIG_SESSION_NAME: "seat@rig", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s",
    "BASH_FUNC_greet%%": "() {  echo hi\n}", KITTY_WINDOW_ID: "1", VSCODE_IPC_HOOK_CLI: "/tmp/v.sock", ODD_VALUE: odd,
  };
  const daemonEnv = buildDaemonEnv(shell, { port: 7500, db: "/home/you/.openrig/openrig.sqlite" });
  const made = startupInstall({ daemonEnv, node: "/opt/node/bin/node", entry: "/opt/node/lib/node_modules/@openrig/cli/daemon/dist/index.js", home: "/home/you/.openrig", platform: "linux" });
  const SECRETS = ["sk-test-secret-value", "gh-test-secret-value", "op-test-secret-value"];

  it("records the rest of start's environment, secrets included, in name order, and nothing the unit or agent sets", () => {
    expect(made.privateEnv.map(([name]) => name)).toEqual(["A_TEST_VAR", "B_TEST_VAR", "GH_TOKEN", "HOME", "OPENAI_API_KEY", "OPENRIG_AUTH_BEARER_TOKEN", "TMUX", "TZ", "USER"]);
    // TMUX is the seats' tmux server under terminal.tmux_server inherit: its socket is kept, its client and session ids aren't.
    expect(Object.fromEntries(made.privateEnv)["TMUX"]).toBe("/tmp/tmux-1000/default");
    expect(Object.fromEntries(made.privateEnv)).toMatchObject({ OPENAI_API_KEY: "sk-test-secret-value", A_TEST_VAR: shell["A_TEST_VAR"] });
    expect(made.env).toContainEqual(["TMUX_TMPDIR", "/home/you/.tmux-tmp"]);
    expect(made.privateEnv.map(([name]) => name)).not.toContain(DAEMON_STATE_BY_LAUNCHER_ENV);
    expect(made.leftOut.map(({ name }) => name)).not.toContain(DAEMON_STATE_BY_LAUNCHER_ENV);
  });

  it("leaves out by name what belongs to this terminal, login, shell, seat or agent session, or can't be carried, and says why", () => {
    expect(Object.fromEntries(made.leftOut.map(({ name, why }) => [name, why]))).toEqual({
      TMUX_PANE: "the terminal this command runs in", TERM: "the terminal this command runs in",
      KITTY_WINDOW_ID: "the terminal this command runs in", VSCODE_IPC_HOOK_CLI: "the terminal this command runs in",
      SSH_AUTH_SOCK: "this login", SSH_CONNECTION: "this login", XDG_RUNTIME_DIR: "this login", DBUS_SESSION_BUS_ADDRESS: "this login",
      PWD: "this shell", OLDPWD: "this shell", SHLVL: "this shell", _: "this shell",
      INVOCATION_ID: "the service manager that started this shell",
      OPENRIG_NODE_ID: "the seat this command runs in", OPENRIG_SESSION_NAME: "the seat this command runs in",
      CLAUDECODE: "the agent session this command runs in (the daemon drops it at start too)",
      CLAUDE_CODE_SESSION_ID: "the agent session this command runs in (the daemon drops it at start too)",
      "BASH_FUNC_greet%%": "not a name the manager can carry",
      ODD_VALUE: "a value the environment file can't hold",
    });
  });

  it("writes a private file that reads back exactly: quotes, backticks, newlines, $, % and backslashes, with no expansion", () => {
    const text = renderEnvironmentFile(made.privateEnv, "2026-12-20T05:00:00.000Z");
    expect(text).toContain("A_TEST_VAR=\"a b 'c' \\$HOME %h \\\\ \n second line\"\n");
    expect(text).toContain('B_TEST_VAR="say \\"hi\\" and \\`date\\` \\\\"\n');
    expect(readEnvironmentFile(text)).toEqual({ env: new Map(made.privateEnv), recordedAt: "2026-12-20T05:00:00.000Z" });
    expect(environmentFileHolds(text, made.privateEnv)).toBe(true);
    expect(environmentFileHolds(text, [...made.privateEnv, ["MORE", "x"]])).toBe(false);
    expect(readEnvironmentFile("FOO=bar\n")).toEqual({ unread: "it isn't a file rig daemon startup on wrote" });
    expect(text).toContain('TZ="Pacific/Kiritimati"\n');
    expect("unread" in readEnvironmentFile(text.replace('TZ="Pacific/Kiritimati"', "TZ=Pacific/Kiritimati"))).toBe(true);
    expect(startupEnvironmentFile("/home/you/.openrig/")).toBe("/home/you/.openrig/daemon-startup.env");
  });

  it.skipIf(process.platform === "win32")("the launchd agent's /bin/sh reads the file back exactly and execs the program; a missing file is said and skipped", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-env-"));
    try {
      const file = path.join(dir, "daemon-startup.env");
      fs.writeFileSync(file, renderEnvironmentFile(made.privateEnv, "2026-12-20T05:00:00.000Z"), { mode: 0o600 });
      const read = (envFile: string) => spawnSync("/bin/sh", ["-c", LAUNCHD_ENVIRONMENT_WRAPPER, envFile, process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"],
        { env: { PATH: "/usr/bin:/bin", KEPT: "from launchd" }, encoding: "utf8" });
      const ran = read(file);
      expect(ran.status).toBe(0);
      const seen = JSON.parse(ran.stdout) as Record<string, string>;
      for (const [name, value] of made.privateEnv) expect(seen[name], name).toBe(value);
      expect(seen["KEPT"]).toBe("from launchd");
      const missing = read(path.join(dir, "gone.env"));
      expect(missing.status).toBe(0);
      expect(missing.stderr).toContain("is missing, so the daemon starts without the environment rig daemon startup on recorded");
      expect(JSON.parse(missing.stdout)["KEPT"]).toBe("from launchd");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the unit names the file (a missing one doesn't stop the start), the agent's /bin/sh reads it, and neither holds a secret", () => {
    const file = startupEnvironmentFile(made.home);
    const unit = renderSystemdUnit(made, "x.service", { environmentFile: file });
    expect(unit.split("\n")).toContain("EnvironmentFile=-/home/you/.openrig/daemon-startup.env");
    expect(unit.split("\n")[0]).toBe("# The OpenRig daemon for OPENRIG_HOME=/home/you/.openrig, from: rig daemon startup on");
    const plist = renderLaunchdPlist(made, "x", "/home/you", { environmentFile: file }).replace(/\n\s*/g, "");
    const xmlText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    expect(plist).toContain(`<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${xmlText(LAUNCHD_ENVIRONMENT_WRAPPER)}</string>`
      + `<string>${file}</string><string>${made.node}</string><string>${made.entry}</string></array>`);
    for (const content of [unit, plist, renderSystemdUnit(made, "x.service"), renderLaunchdPlist(made, "x", "/home/you")]) {
      for (const secret of [...SECRETS, "A_TEST_VAR", "TZ="]) expect(content).not.toContain(secret);
    }
    // --print is unchanged: no file, and the plist runs node itself.
    expect(renderSystemdUnit(made, "x.service")).not.toContain("EnvironmentFile");
    expect(renderLaunchdPlist(made, "x", "/home/you").replace(/\n\s*/g, "")).toContain(`<array><string>${made.node}</string><string>${made.entry}</string></array>`);
  });

  it("--print's steps point to rig daemon startup on, which carries the rest", () => {
    const file = renderStartupFile(made, { platform: "linux", userHome: "/home/you", uid: 1000, user: "you", xdgConfigHome: undefined, homeExists: true });
    expect(file.guidance.at(-1)).toBe("Or run rig daemon startup on, which does all of this and also records the rest of this shell's environment, secrets included, in a private file the daemon reads.");
    for (const secret of SECRETS) expect(file.guidance.join("\n")).not.toContain(secret);
  });
});

describe("rig daemon status reads what rig daemon startup on wrote", () => {
  const home = path.join(LINUX_HOME, ".openrig");
  // Written out, not computed: the file's place is part of what's tested, and nothing new runs while the file is collected.
  const ENV_FILE = `${home}/daemon-startup.env`;
  const daemonEnv = (shell: Record<string, string>) => buildDaemonEnv({ PATH: "/usr/bin:/bin", ...shell }, { port: 7433, db: `${home}/openrig.sqlite` });
  const onLinux = (shell: Record<string, string> = { TZ: "UTC", OPENAI_API_KEY: "sk-x" }) => startupInstall({ daemonEnv: daemonEnv(shell), node: LINUX.node, entry: LINUX.entry, home, platform: "linux" });
  const recorded = onLinux();
  const fileText = () => renderEnvironmentFile(recorded.privateEnv, "2026-12-20T05:00:00.000Z");
  const unitEnvironment = recorded.env.map(([key, value]) => `${key}=${value}`).join(" ");
  const linuxExec = (envFiles: string) => scripted({
    [`systemctl --user is-enabled ${UNIT}`]: ok("enabled\n"),
    [SHOW]: show({ environment: unitEnvironment, envFiles }),
    "loginctl show-user 501 -p Linger": ok("Linger=yes\n"),
  });
  const read = (install: StartupInstall, text: string | null | { failure: string }, envFiles = `${ENV_FILE} (ignore_errors=yes)`) =>
    readStartupRegistration(probeDeps("linux", linuxExec(envFiles), {}, { install, readText: (file) => (file === ENV_FILE ? text : null) }));

  it("systemd: its own environment file is read, so matches is yes (not unknown) and the environment is this shell's", async () => {
    const reg = await read(recorded, fileText());
    expect(reg.matches).toEqual({ verdict: "yes", differences: [] });
    expect(reg).toMatchObject({ nowPid: 4242, environment: { file: ENV_FILE, state: "current", recordedAt: "2026-12-20T05:00:00.000Z" } });
    expect(startupStatusLines(reg, "you")).toContain("  Environment: as rig daemon startup on recorded it at 2026-12-20T05:00:00.000Z, the same as this shell's");
  });

  it("a shell whose environment changed since: names what differs (never values), and says how to record it", async () => {
    const reg = await read(onLinux({ TZ: "Europe/Lisbon", OPENAI_API_KEY: "sk-x", NEW_ONE: "1" }), fileText());
    expect(reg.environment).toMatchObject({ state: "differs", names: ["NEW_ONE", "TZ"] });
    const line = startupStatusLines(reg, "you").find((text) => text.startsWith("  Environment:"));
    expect(line).toBe("  Environment: as rig daemon startup on recorded it at 2026-12-20T05:00:00.000Z; this shell's differs in 2 (NEW_ONE, TZ). The daemon keeps the recorded one; to give it this shell's, run rig daemon startup on");
    expect(line).not.toContain("Lisbon");
  });

  it("a missing file: the daemon starts without it, and status says so; a file that can't be read leaves matches unknown", async () => {
    const missing = await read(recorded, null);
    expect(missing.environment).toEqual({ file: ENV_FILE, state: "missing" });
    expect(missing.matches?.verdict).toBe("yes");
    expect(startupStatusLines(missing, "you")).toContain(`  Environment: ${ENV_FILE} is missing, so the daemon starts without the environment rig daemon startup on recorded. Record it again with: rig daemon startup on`);
    const unreadable = await read(recorded, { failure: "EACCES" });
    expect(unreadable.matches?.verdict).toBe("unknown");
    expect(unreadable.environment).toMatchObject({ state: "unread", reason: "EACCES" });
    // Someone else's EnvironmentFile= is still not read, as before.
    const other = await read(recorded, fileText(), "/home/you/other.env (ignore_errors=no)");
    expect(other.matches?.verdict).toBe("unknown");
    expect(other.environment).toBeUndefined();
  });

  it("launchd: the agent on wrote (/bin/sh, the file, node, the entry) is this install's, with its file read", async () => {
    const macHome = path.join(MAC_HOME, ".openrig");
    const macFile = startupEnvironmentFile(macHome);
    const onMac = startupInstall({ daemonEnv: buildDaemonEnv({ PATH: "/opt/homebrew/bin:/usr/bin:/bin", TZ: "UTC" }, { port: 7433, db: `${macHome}/openrig.sqlite` }), node: MAC.node, entry: MAC.entry, home: macHome });
    const env = Object.fromEntries([[DAEMON_SUPERVISOR_ENV, "launchd"], ...onMac.env]);
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: launchctlPrint(LABEL, "running", AGENT_FILE),
      [`plutil -convert json -o - ${AGENT_FILE}`]: ok(JSON.stringify({ Label: LABEL, ProgramArguments: ["/bin/sh", "-c", LAUNCHD_ENVIRONMENT_WRAPPER, macFile, MAC.node, MAC.entry], EnvironmentVariables: env, RunAtLoad: true, KeepAlive: { SuccessfulExit: false, Crashed: true } })),
      "launchctl print-disabled gui/501": disabledList({}),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec, { [AGENT_FILE]: "present" }, {
      install: onMac, readText: (file) => (file === macFile ? renderEnvironmentFile(onMac.privateEnv, "2026-12-20T05:00:00.000Z") : null),
    }));
    expect(reg).toMatchObject({ startsAtLogin: "yes", matches: { verdict: "yes" }, nowPid: 4242, environment: { state: "current" } });
  });

  it("a daemon running beside the registration, started by hand, is named, with how to hand it to the manager", async () => {
    const reg = await read(recorded, fileText());
    expect(startupStatusLines(reg, "you", { pid: 999 })).toContain(`  The daemon running now (pid 999) wasn't started by the systemd user unit, so it won't come back after a crash. rig daemon restart hands it to the systemd user unit.`);
    expect(startupStatusLines(reg, "you", { pid: 4242 }).some((line) => line.includes("wasn't started by"))).toBe(false);
  });

  it("a registration that binds elsewhere than this home's config doesn't match", () => {
    const matches = compareToInstall({ program: LINUX.node, entry: LINUX.entry, env: new Map([["OPENRIG_HOME", LINUX.home], ["OPENRIG_BIND_HOST", "0.0.0.0"]]) },
      { realpath: (file) => file, userHome: LINUX_HOME, install: LINUX });
    expect(matches).toEqual({ verdict: "no", differences: ["bind host: it binds 0.0.0.0; this home's binds loopback and the tailnet (the default)"] });
  });
});

describe("a relative db.path: the manager's daemon opens the file a start from this directory would", () => {
  let root: string;
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; fs.rmSync(root, { recursive: true, force: true }); });
  /** Two folders with a database file of the same relative name, each holding its own words: the directory a command runs
   *  in, and the user's home, where launchd's WorkingDirectory and a systemd user unit's default start the daemon. */
  const sentinels = () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-db-"));
    const cliDir = path.join(root, "project");
    const userHome = path.join(root, "home");
    for (const [dir, words] of [[cliDir, "the project's database"], [userHome, "the home's database"]] as const) {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "openrig.sqlite"), words);
    }
    return { cliDir, userHome };
  };
  const recordedDb = (printed: string) => (printed.match(/^Environment="OPENRIG_DB=([^"]*)"$/m) ?? printed.match(/<key>OPENRIG_DB<\/key>\s*<string>([^<]*)<\/string>/))?.[1];

  it("the file rig daemon startup writes names the database from where it runs, so the manager opens that one from the user's home", async () => {
    const { cliDir, userHome } = sentinels();
    vi.stubEnv("OPENRIG_DB", "data/openrig.sqlite");
    vi.spyOn(process, "cwd").mockReturnValue(cliDir);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const quiet: LifecycleDeps = {
      spawn: vi.fn() as unknown as LifecycleDeps["spawn"], fetch: vi.fn(), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(),
      removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 0), isProcessAlive: vi.fn(() => false),
    };
    await daemonCommand(quiet).parseAsync(["startup", "--print"], { from: "user" });
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const recorded = recordedDb(stdout.mock.calls.map((call) => String(call[0])).join(""));
    expect(recorded).toBeDefined();
    // The manager starts the daemon in the user's home; whatever the file says is opened from there.
    expect(fs.readFileSync(path.resolve(userHome, recorded!), "utf8")).toBe("the project's database");
  });

  it("status reads a registration that recorded it relative from the user's home, where the manager opens it", () => {
    const { cliDir, userHome } = sentinels();
    vi.spyOn(process, "cwd").mockReturnValue(cliDir);
    const projectDb = path.join(cliDir, "data", "openrig.sqlite");
    const here = startupInstall({ daemonEnv: buildDaemonEnv({ PATH: "/usr/bin:/bin" }, { port: 7433, db: projectDb }), node: "/usr/bin/node", entry: "/usr/lib/openrig/daemon/dist/index.js", home: path.join(userHome, ".openrig") });
    const registered = (db: string) => compareToInstall({ program: here.node, entry: here.entry, env: new Map([["OPENRIG_HOME", here.home], ["OPENRIG_DB", db]]) },
      { realpath: (file) => file, userHome, install: here });
    const homeDb = path.join(userHome, "data", "openrig.sqlite");
    expect(fs.readFileSync(homeDb, "utf8")).not.toBe(fs.readFileSync(projectDb, "utf8"));
    expect(registered("data/openrig.sqlite")).toEqual({ verdict: "no", differences: [`database: it uses data/openrig.sqlite (it opens ${homeDb}, from the user's home, where the manager starts it); this home's db.path is ${projectDb}`] });
    expect(registered(projectDb)).toEqual({ verdict: "yes", differences: [] });
  });

  it(":memory: stays :memory: on both sides", () => {
    const { userHome } = sentinels();
    const memory = startupInstall({ daemonEnv: buildDaemonEnv({ PATH: "/usr/bin:/bin" }, { port: 7433, db: ":memory:" }), node: "/usr/bin/node", entry: "/usr/lib/openrig/daemon/dist/index.js", home: path.join(userHome, ".openrig") });
    expect(compareToInstall({ program: memory.node, entry: memory.entry, env: new Map([["OPENRIG_HOME", memory.home], ["OPENRIG_DB", ":memory:"]]) },
      { realpath: (file) => file, userHome, install: memory })).toEqual({ verdict: "yes", differences: [] });
  });
});

describe("rig daemon startup: on, off or --print", () => {
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });
  const deps = (): LifecycleDeps => ({
    spawn: vi.fn() as unknown as LifecycleDeps["spawn"], fetch: vi.fn(), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(),
    removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 0), isProcessAlive: vi.fn(() => false),
  });

  it("with neither names all three, and fails; with another word, says what it takes", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    await daemonCommand(deps()).parseAsync(["startup"], { from: "user" });
    expect(process.exitCode).toBe(1);
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(/rig daemon startup on .*rig daemon startup off .*rig daemon startup --print/);
    process.exitCode = undefined;
    await daemonCommand(deps()).parseAsync(["startup", "sideways"], { from: "user" });
    expect(process.exitCode).toBe(1);
    expect(String(stderr.mock.calls[1]?.[0])).toBe('rig daemon startup takes on, off or --print, not "sideways".');
  });
});

describe("--print's list of what it leaves out: the useful names first, a name nobody thought of still shown", () => {
  it("groups provider settings, then secret-looking names, then the rest, and counts only known terminal and login names apart", () => {
    expect(notCarriedGroups(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "https_proxy", "NO_PROXY", "SSL_CERT_DIR",
      "SOME_TOOL_SETTING", "TMUX", "HOME", "TERM_PROGRAM", "SSH_AUTH_SOCK", "XDG_SESSION_TYPE", "_"])).toEqual({
      provider: ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "https_proxy", "NO_PROXY", "SSL_CERT_DIR"],
      secret: ["ANTHROPIC_API_KEY"],
      other: ["SOME_TOOL_SETTING", "TMUX"],
      hidden: ["HOME", "TERM_PROGRAM", "SSH_AUTH_SOCK", "XDG_SESSION_TYPE", "_"],
    });
  });
});

describe("a launchd agent that isn't loaded says it loads at the next login only when it does", () => {
  it("disabled, by launchctl or by its own file: not loaded now, with the command that enables it, never 'loads at the next login'", async () => {
    for (const [extra, overrides] of [[{ RunAtLoad: true }, { [LABEL]: "disabled" }], [{ RunAtLoad: true, Disabled: true }, {}]] as Array<[Record<string, unknown>, Record<string, string>]>) {
      const reg = await readStartupRegistration(probeDeps("darwin", scripted({
        [`launchctl print gui/501/${LABEL}`]: notLoaded(LABEL),
        [`plutil -convert json -o - ${AGENT_FILE}`]: plutil(MAC.node, MAC.entry, ownEnv, extra),
        "launchctl print-disabled gui/501": disabledList(overrides),
      }), { [AGENT_FILE]: "present" }));
      expect(reg, JSON.stringify(extra)).toMatchObject({ startsAtLogin: "no", now: "not loaded now", turnOn: `launchctl enable gui/501/${LABEL}` });
    }
  });
});

describe("the database a registration opens, as the system resolves its path", () => {
  const here = startupInstall({ daemonEnv: buildDaemonEnv({ PATH: "/usr/bin:/bin" }, { port: 7433, db: "/project/db.sqlite" }), node: "/usr/bin/node", entry: "/usr/lib/openrig/daemon/dist/index.js", home: "/home/you/.openrig" });
  const compare = (db: string, realpath: (file: string) => string) => compareToInstall({ program: here.node, entry: here.entry, env: new Map([["OPENRIG_HOME", here.home], ["OPENRIG_DB", db]]) },
    { realpath, userHome: "/home/you", install: here });

  it("a '..' after a symbolic link goes up from where the link points: another file, so no match, and the message names that file", () => {
    // /project/link points to /other/child, so /project/link/../db.sqlite opens /other/db.sqlite.
    const real: Record<string, string> = { "/project/link/../db.sqlite": "/other/db.sqlite", "/project/db.sqlite": "/project/db.sqlite" };
    const realpath = (file: string) => real[file] ?? file;
    // This home's db.path is shown as the install holds it, which is native on each platform.
    expect(compare("/project/link/../db.sqlite", realpath)).toEqual({ verdict: "no", differences: [`database: it uses /project/link/../db.sqlite (it opens /other/db.sqlite); this home's db.path is ${here.db}`] });
    expect(compare("/project/db.sqlite", realpath)).toEqual({ verdict: "yes", differences: [] });
  });

  it("a database not created yet is compared by its folder, as the system resolves that", () => {
    const real: Record<string, string> = { "/project/link/..": "/other", "/project": "/project" };
    const realpath = (file: string) => real[file] ?? file;
    const fresh = startupInstall({ daemonEnv: buildDaemonEnv({ PATH: "/usr/bin:/bin" }, { port: 7433, db: "/project/new.sqlite" }), node: "/usr/bin/node", entry: "/usr/lib/openrig/daemon/dist/index.js", home: "/home/you/.openrig" });
    const run = (db: string) => compareToInstall({ program: fresh.node, entry: fresh.entry, env: new Map([["OPENRIG_HOME", fresh.home], ["OPENRIG_DB", db]]) }, { realpath, userHome: "/home/you", install: fresh });
    expect(run("/project/link/../new.sqlite").verdict).toBe("no");
    expect(run("/project/new.sqlite")).toEqual({ verdict: "yes", differences: [] });
  });

  it.skipIf(process.platform === "win32")("the probe's own realpath follows the link before its '..', as the system opens the path", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "startup-db-")));
    try {
      fs.mkdirSync(path.join(dir, "other", "child"), { recursive: true });
      fs.mkdirSync(path.join(dir, "project"));
      fs.symlinkSync(path.join(dir, "other", "child"), path.join(dir, "project", "link"));
      fs.writeFileSync(path.join(dir, "other", "db.sqlite"), "other");
      fs.writeFileSync(path.join(dir, "db.sqlite"), "project");
      const linked = `${path.join(dir, "project", "link")}${path.sep}..${path.sep}db.sqlite`;
      expect(realStartupProbeDeps(here).realpath(linked)).toBe(path.join(dir, "other", "db.sqlite"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("launchd, when launchctl print can't answer and no LaunchAgents folder holds the agent's file", () => {
  it("no, since launchd loads an agent at login only from one of those folders, and status says why", async () => {
    const exec = scripted({
      [`launchctl print gui/501/${LABEL}`]: ok("", 125, "Domain does not support specified action\n"),
      [`launchctl print gui/501/${EARLIER_STARTUP_NAMES.label}`]: notLoaded(EARLIER_STARTUP_NAMES.label),
    });
    const reg = await readStartupRegistration(probeDeps("darwin", exec));
    expect(reg).toMatchObject({ registered: false, startsAtLogin: "no" });
    expect(startupStatusLines(reg)[0]).toMatch(new RegExp(`^Starts at login: no \\(no launchd agent for this home; launchctl print.+Domain does not support specified action.*, and no LaunchAgents folder holds ${literally(LABEL)}\\.plist\\)\\. Turn it on with: rig daemon startup on$`));
  });
});
