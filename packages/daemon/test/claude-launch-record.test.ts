// #3766 slice 03 — which launcher a Claude process went through, read from its own command line and PATH, against real
// files: the daemon's own PATH never decides it.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isCustomLauncherScript, isRunningFileItself, isVersionFile, launcherTarget, parseClaudeLaunchRecord, resolveClaudeLauncher, runningClaudeFile, runsUnchangedFile } from "../src/domain/claude-launch-record.js";
import { reconstructedLauncher } from "../src/domain/claude-restart-in-place.js";
import { readClassicLookup } from "../src/domain/startup-orchestrator.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function tree() {
  const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-launcher-")));
  roots.push(root);
  const file = (path: string, body: string, mode = 0o755) => {
    const at = nodePath.join(root, path);
    fs.mkdirSync(nodePath.dirname(at), { recursive: true });
    fs.writeFileSync(at, body, { mode });
    return at;
  };
  const link = (path: string, to: string) => {
    const at = nodePath.join(root, path);
    fs.mkdirSync(nodePath.dirname(at), { recursive: true });
    fs.symlinkSync(to, at);
    return at;
  };
  return { root, file, link, at: (path: string) => nodePath.join(root, path) };
}

describe("resolveClaudeLauncher", () => {
  it("several installations: the process's own PATH decides, not the daemon's", () => {
    const t = tree();
    const a = t.file("a/claude", "\x7fELF a");
    const b = t.file("b/claude", "\x7fELF b");
    const daemonPath = process.env.PATH;
    process.env.PATH = `${nodePath.dirname(a)}:${daemonPath ?? ""}`;
    try {
      expect(resolveClaudeLauncher({ argv: ["claude", "--resume", "x"], env: { PATH: `${nodePath.dirname(b)}:${nodePath.dirname(a)}` }, cwd: t.root, executablePath: null }))
        .toEqual({ launcher: b, file: null, how: "`claude` looked up on its own PATH" });
    } finally { process.env.PATH = daemonPath; }
  });

  it("a launch that typed a bare `claude`: its PATH decides before an absolute argv[0] (a wrapper that exec'd a pinned Claude)", () => {
    const t = tree();
    const pinned = t.file("pinned/2.1.300", "\x7fELF");
    const wrapper = t.file("wrap/claude", `#!/bin/sh\nexec ${pinned} "$@"\n`);
    const input = { argv: [pinned, "--resume", "x"], env: { PATH: nodePath.dirname(wrapper) }, cwd: t.root, executablePath: pinned };
    expect(resolveClaudeLauncher({ ...input, typed: "claude" })).toEqual({ launcher: wrapper, file: null, how: "the launch typed `claude`, looked up on its own PATH" });
    expect(resolveClaudeLauncher(input)).toMatchObject({ launcher: null, file: pinned });
    // Nothing on PATH: the argv rules apply as before.
    expect(resolveClaudeLauncher({ ...input, env: { PATH: "/nonexistent" }, typed: "claude" })).toMatchObject({ launcher: null, file: pinned });
  });

  it("skips PATH entries without an executable claude, and resolves relative entries against the process's folder", () => {
    const t = tree();
    t.file("plain/claude", "not executable", 0o644);
    t.file("dir/claude/.keep", "");
    const rel = t.file("rel/claude", "\x7fELF rel");
    expect(resolveClaudeLauncher({ argv: ["claude"], env: { PATH: `${t.at("plain")}:${t.at("dir")}:rel` }, cwd: t.root, executablePath: null }).launcher).toBe(rel);
  });

  it("npm: a script its runtime runs is the launcher", () => {
    expect(resolveClaudeLauncher({ argv: ["node", "/opt/homebrew/bin/claude", "--resume", "x"], env: null, cwd: null, executablePath: "/opt/homebrew/bin/node" }))
      .toMatchObject({ launcher: "/opt/homebrew/bin/claude" });
  });

  it("an absolute argv[0] is the launcher; a version-specific one, or only the OS's file, is no launcher, just the file", () => {
    expect(resolveClaudeLauncher({ argv: ["/home/u/.local/bin/claude"], env: null, cwd: null, executablePath: "/x" }).launcher).toBe("/home/u/.local/bin/claude");
    expect(resolveClaudeLauncher({ argv: ["/v/2.1.300", "--resume", "t"], env: null, cwd: null, executablePath: "/v/2.1.300" }))
      .toMatchObject({ launcher: null, file: "/v/2.1.300", how: expect.stringContaining("only the file it runs") });
    expect(resolveClaudeLauncher({ argv: ["claude"], env: { PATH: "/nonexistent" }, cwd: null, executablePath: "/v/2.1.300" }))
      .toMatchObject({ launcher: null, file: "/v/2.1.300", how: expect.stringContaining("not a launcher") });
    expect(resolveClaudeLauncher({ argv: ["claude"], env: null, cwd: null, executablePath: null })).toMatchObject({ launcher: null, file: null });
  });

  // The re-checks' shared must: "file, not launcher" decided by structure, not by a version-shaped name.
  it("Homebrew's cask: its resolved file (named claude) run as argv[0] is the file, not a launcher; its bin link is the launcher", () => {
    const t = tree();
    const cask = t.file("Caskroom/claude-code/2.1.300/claude", "\x7fELF cask");
    const link = t.link("bin/claude", cask);
    expect(resolveClaudeLauncher({ argv: [cask, "--resume", "x"], env: null, cwd: null, executablePath: cask }))
      .toMatchObject({ launcher: null, file: cask, how: expect.stringContaining("only the file it runs") });
    expect(resolveClaudeLauncher({ argv: [link, "--resume", "x"], env: null, cwd: null, executablePath: cask })).toMatchObject({ launcher: link });
    // The OS not naming the running file leaves it a launcher (the name backstop applies only to version files).
    expect(resolveClaudeLauncher({ argv: [cask], env: null, cwd: null, executablePath: null })).toMatchObject({ launcher: cask });
  });

  it("the running file itself: plain, the OS's own file; never a symlink, a script, or another file", () => {
    const t = tree();
    const cask = t.file("Caskroom/claude-code/2.1.300/claude", "\x7fELF cask");
    const other = t.file("opt/claude", "\x7fELF other");
    const wrapper = t.file("wrap/claude", `#!/bin/sh\nexec ${cask} "$@"\n`);
    expect(isRunningFileItself(cask, cask)).toBe(true);
    expect(isRunningFileItself(t.link("bin/claude", cask), cask)).toBe(false);
    expect(isRunningFileItself(wrapper, cask)).toBe(false);
    expect(isRunningFileItself(other, cask)).toBe(false);
    expect(isRunningFileItself(cask, null)).toBe(false);
    expect(isRunningFileItself("/v/2.1.300", null), "the version-file name is a backstop").toBe(true);
  });

  it("a native version file is recognized by its name", () => {
    for (const name of ["2.1.300", "2.1.300-beta.1", "10.0.0+build"]) expect(isVersionFile(`/v/${name}`), name).toBe(true);
    for (const name of ["claude", "cli.js", "claude-2.1.300", "2.1"]) expect(isVersionFile(`/v/${name}`), name).toBe(false);
  });
});

describe("a launcher's target and a custom script", () => {
  it("a native launcher repointed at a new version, the old one still there: its target is the new version", () => {
    const t = tree();
    const v300 = t.file("versions/2.1.300", "\x7fELF 300");
    const v301 = t.file("versions/2.1.301", "\x7fELF 301");
    const stable = t.link("bin/claude", v300);
    expect(launcherTarget(stable)).toBe(v300);
    fs.unlinkSync(stable);
    fs.symlinkSync(v301, stable);
    expect(launcherTarget(stable)).toBe(v301);
    expect(launcherTarget(t.at("bin/missing"))).toBeNull();
  });

  it("a custom wrapper script is custom; Claude itself and npm's cli.js aren't", () => {
    const t = tree();
    expect(isCustomLauncherScript(t.file("bin/claude", "#!/bin/sh\nexec /opt/claude/2.1.300 \"$@\"\n"))).toBe(true);
    expect(isCustomLauncherScript(t.file("lib/@anthropic-ai/claude-code/cli.js", "#!/usr/bin/env node\n"))).toBe(false);
    expect(isCustomLauncherScript(t.file("versions/2.1.301", "\x7fELF"))).toBe(false);
  });

  it("the file a process runs, unchanged since its start: the OS's file itself, or a script under its runtime", () => {
    const t = tree();
    const v300 = t.file("versions/2.1.300", "\x7fELF");
    const v301 = t.file("versions/2.1.301", "\x7fELF");
    const after = "Fri Jan  1 00:00:00 2100", before = "Tue Dec  1 00:00:00 2026";
    expect(runsUnchangedFile(v300, { executablePath: v300, startedAt: after })).toBe(true);
    expect(runsUnchangedFile(t.link("bin/claude", v300), { executablePath: v300, startedAt: after })).toBe(true);
    expect(runsUnchangedFile(v301, { executablePath: v300, startedAt: after })).toContain(`the process runs ${v300}`);
    expect(runsUnchangedFile(v300, { executablePath: v300, startedAt: before })).toContain("changed after the process started");
    expect(runsUnchangedFile(v300, { executablePath: null, startedAt: after })).toContain("didn't name");
    const cli = t.file("lib/claude-code/cli.js", "#!/usr/bin/env node\n");
    expect(runsUnchangedFile(cli, { executablePath: "/usr/local/bin/node", startedAt: after })).toBe(true);
    expect(runsUnchangedFile(cli, { executablePath: "/usr/local/bin/node", startedAt: before })).toContain("changed after the process started");
  });

  it("a reconstructed launcher says it is one, and is never retained", () => {
    expect(reconstructedLauncher({ launcher: "/b/claude", how: "`claude` looked up on its own PATH" }, { target: "/b/claude", customScript: false }))
      .toMatchObject({ launcher: "/b/claude", retained: false, target: "/b/claude", detail: expect.stringContaining("so this is a reconstruction") });
    expect(reconstructedLauncher({ launcher: null, how: "nothing" }, null)).toMatchObject({ launcher: null, retained: false, target: null });
    // Only the running file: it is relaunched, with no launcher (so the plan can't see an update and says so).
    expect(reconstructedLauncher({ launcher: null, file: "/v/2.1.300", how: "only the OS's name" }, { target: "/v/2.1.300", customScript: false }))
      .toMatchObject({ launcher: null, retained: false, target: "/v/2.1.300", detail: expect.stringContaining("couldn't be established") });
  });
});

describe("parseClaudeLaunchRecord", () => {
  it("reads a record, and refuses one that names no process", () => {
    expect(parseClaudeLaunchRecord(JSON.stringify({ pid: 3, startedAt: "x", launcher: "/l", launcherHow: "h", executable: "/e", version: "2.1.300", by: "startup", recordedAt: "t" })))
      .toEqual({ pid: 3, startedAt: "x", launcher: "/l", launcherHow: "h", executable: "/e", version: "2.1.300", by: "startup", recordedAt: "t" });
    expect(parseClaudeLaunchRecord(JSON.stringify({ pid: 3, startedAt: "x", launcher: null, version: null, versionNote: "why" })))
      .toMatchObject({ launcher: null, version: null, versionNote: "why" });
    expect(parseClaudeLaunchRecord(JSON.stringify({ launcher: "/l" }))).toBeNull();
    expect(parseClaudeLaunchRecord("not json")).toBeNull();
    expect(parseClaudeLaunchRecord(null)).toBeNull();
  });
});

// The file a running Claude runs, for its version: never a script runtime, whose version is the runtime's, not Claude's.
describe("runningClaudeFile", () => {
  it.each([
    ["a native executable", "/home/u/.local/share/claude/versions/2.1.330", ["claude", "--resume", "x"], "/home/u/.local/share/claude/versions/2.1.330"],
    ["node running npm's script", "/usr/bin/node", ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--resume", "x"], "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"],
    ["node whose command line was renamed", "/usr/bin/node", ["claude"], null],
    ["node with a relative script", "/usr/bin/node", ["node", "cli.js"], null],
    ["bun", "/opt/bun/bin/bun", ["bun", "/opt/claude/cli.js"], "/opt/claude/cli.js"],
    ["nothing read", null, ["claude"], null],
  ] as const)("%s", (_label, executable, argv, expected) => {
    expect(runningClaudeFile(executable, argv)).toBe(expected);
  });
});

// #4488: what a classic launch's pane shell wrote about its `claude` lookup, read back for the launch's record.
describe("readClassicLookup", () => {
  it.each([
    ["/home/u/.local/bin/claude\n", { kind: "path", path: "/home/u/.local/bin/claude" }],
    ["alias\n", { kind: "alias" }],
    ["function\n", { kind: "function" }],
    ["none\n", null],
    ["", null],
    ["claude\n", null],
  ] as const)("%j", (text, expected) => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "claude-lookup-")); roots.push(root);
    const file = nodePath.join(root, "lookup");
    fs.writeFileSync(file, text);
    expect(readClassicLookup(file)).toEqual(expected);
  });
  it("a file the shell never wrote reads as no lookup", () => {
    expect(readClassicLookup(nodePath.join(os.tmpdir(), `no-such-lookup-${process.pid}`))).toBeNull();
  });
  it("a record keeps the pane shell's kind of lookup, and drops an unknown one", () => {
    const base = { pid: 1, startedAt: "s", launcher: null, launcherHow: "h", executable: null, version: null, by: "startup" };
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, paneShell: "alias" }))).toMatchObject({ paneShell: "alias" });
    expect(parseClaudeLaunchRecord(JSON.stringify({ ...base, paneShell: "other" }))).not.toHaveProperty("paneShell");
  });
});

// #4488: the start path a seat's next launch reuses is its newest record on any of its rows, a predecessor's included.
describe("SessionRegistry.latestClaudeLaunch", () => {
  it("returns the node's newest record across its rows, and nothing for another node", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
      const rig = rigs.createRig("r");
      const node = rigs.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: "/work" });
      const other = rigs.addNode(rig.id, "dev.other", { runtime: "claude-code", cwd: "/work" });
      const at = (recordedAt: string, launcher: string) => ({ pid: 1, startedAt: "s", launcher, launcherHow: "h", executable: launcher, version: null, by: "startup" as const, recordedAt });
      const older = sessions.registerSession(node.id, "dev-claude@r");
      sessions.recordClaudeLaunch(older.id, at("2026-12-01T00:00:00.000Z", "/newer/claude"));
      const newer = sessions.registerSession(node.id, "dev-claude@r");
      sessions.recordClaudeLaunch(newer.id, at("2026-11-01T00:00:00.000Z", "/older/claude"));
      expect(sessions.latestClaudeLaunch(node.id)?.launcher, "by the record's own time, not the row's").toBe("/newer/claude");
      expect(sessions.latestClaudeLaunch(other.id)).toBeNull();
    } finally { db.close(); }
  });

  it("leaves out one session's record when asked, so a resume reads the launch before its own", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
      const node = rigs.addNode(rigs.createRig("r").id, "dev.claude", { runtime: "claude-code", cwd: "/work" });
      const at = (recordedAt: string, launcher: string) => ({ pid: 1, startedAt: "s", launcher, launcherHow: "h", executable: launcher, version: null, by: "startup" as const, recordedAt });
      const before = sessions.registerSession(node.id, "dev-claude@r");
      sessions.recordClaudeLaunch(before.id, at("2026-12-01T00:00:00.000Z", "/before/claude"));
      const resumed = sessions.registerSession(node.id, "dev-claude@r");
      sessions.recordClaudeLaunch(resumed.id, at("2026-12-02T00:00:00.000Z", "/resumed/claude"));
      expect(sessions.latestClaudeLaunch(node.id)?.launcher).toBe("/resumed/claude");
      expect(sessions.latestClaudeLaunch(node.id, { excludeSessionId: resumed.id })?.launcher).toBe("/before/claude");
    } finally { db.close(); }
  });
});
