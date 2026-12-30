import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectTmuxServer, psmuxDataDir, selectTmuxServer } from "../src/domain/tmux-server-selection.js";
import * as execution from "../src/adapters/tmux-exec.js";

const PINNED_MARKER = "openrig-tmux-pinned-v1\n";
// The isolated socket lands under the root (<root>/tmux-1000/openrig-<20 hex>), which a Unix socket path caps
// at 108 bytes on Linux and 104 on macOS. A root under the caller's TMPDIR fails every isolation case once that
// TMPDIR is long enough, so on POSIX the root is a short private folder under /tmp instead, unless the run keeps
// its TMPDIR exactly (OPENRIG_TEST_KEEP_TMPDIR=1, as in the shared hermetic setup) or /tmp is not writable.
// Resolved like the setup's TMPDIR: on macOS /tmp is a symlink to /private/tmp, and the selector reads paths canonically.
function makeFixtureRoot(): string {
  // On Windows the selector reads the physical spelling (realpathSync.native), e.g. C:\Windows\Temp for TEMP=C:\Windows\TEMP.
  const underTmpdir = () => (process.platform === "win32" ? fs.realpathSync.native : fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), "t")));
  if (process.platform === "win32" || process.env.OPENRIG_TEST_KEEP_TMPDIR === "1") return underTmpdir();
  try { return fs.realpathSync(fs.mkdtempSync("/tmp/ors-")); }
  catch { return underTmpdir(); }
}

describe("durable tmux server selection", () => {
  let root: string;
  let home: string;
  let oldSocket: string;
  beforeEach(() => {
    root = makeFixtureRoot();
    home = path.join(root, "home");
    oldSocket = path.join(root, "personal.sock");
    inspect.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const inspect = vi.fn(async () => ({ state: "absent" as const }));
  const options = () => ({
    home, mode: "inherit" as const, registeredSessions: [] as string[],
    platform: "linux" as const, uid: 1000,
    env: { TMUX: `${oldSocket},44,0`, TMUX_TMPDIR: root }, inspect,
  });

  it("leaves inherited execution unchanged while preserving attachment metadata", async () => {
    const cases = [
      { env: {}, serverArgs: [] },
      { env: { TMUX: "/tmp/tmux-1000/default,1,0" }, serverArgs: [] },
      { env: { TMUX: "/tmp/tmux-1000/personal,1,0" }, serverArgs: ["-L", "personal"] },
      { env: { TMUX: `${oldSocket},1,0`, TMUX_TMPDIR: root }, serverArgs: ["-S", oldSocket] },
      { env: { TMUX_TMPDIR: root }, serverArgs: ["-S", path.join(fs.realpathSync(root), "tmux-1000", "default")] },
    ];
    for (const { env, serverArgs } of cases) {
      expect(await selectTmuxServer({ ...options(), env })).toMatchObject({
        mode: "inherit", requestedMode: "inherit", executionArgs: [], serverArgs, migrationPending: false,
      });
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
  });

  // A daemon restarted from inside another home's tmux session inherits that home's server from TMUX. Every home names its
  // seats' sessions the same way, so following it there would read, record and type into the other home's seats.
  it("keeps the server its seats still run on when it restarts inside another home's tmux session", async () => {
    await selectTmuxServer(options());
    const otherHome = path.join(root, "other-home");
    const otherServer = path.join(root, "other-home.sock");
    const observer = vi.fn(async (socket: string) => ({ state: "available" as const,
      sessions: [{ name: "infra-alpha@pair", home: socket === oldSocket ? home : otherHome }, { name: "personal" }] }));
    const kept = await selectTmuxServer({ ...options(), registeredSessions: ["infra-alpha@pair"], inspect: observer,
      env: { TMUX: `${otherServer},7,0`, TMUX_TMPDIR: root } });
    expect(kept).toMatchObject({ requestedMode: "inherit", mode: "inherit", socketPath: oldSocket,
      executionArgs: ["-S", oldSocket], serverArgs: ["-S", oldSocket], migrationPending: true, blockingSessions: ["infra-alpha@pair"] });
    expect(observer).toHaveBeenCalledWith(oldSocket);
    expect(kept.note).toContain(oldSocket);
    expect(kept.note).toContain(otherServer);
    // Inheritance stays advisory: the kept server is recorded, without a pin a later boot would have to honour.
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8")))
      .toMatchObject({ mode: "inherit", pinned: false, socketPath: oldSocket });
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);

    // The next restart from the same place keeps it again, and one from the seats' own server is ordinary again.
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["infra-alpha@pair"], inspect: observer,
      env: { TMUX: `${otherServer},7,0`, TMUX_TMPDIR: root } })).toMatchObject({ socketPath: oldSocket, migrationPending: true });
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["infra-alpha@pair"], inspect: observer }))
      .toMatchObject({ mode: "inherit", socketPath: oldSocket, executionArgs: [], migrationPending: false });
    expect(observer).toHaveBeenCalledTimes(2);
  });

  // The other way round (TMUX-RESTART): a daemon first started inside a tmux session, as an agent that installs OpenRig does,
  // then restarted from a plain shell. Without TMUX it would inherit the default server, where none of its seats are.
  it("keeps the tmux server it was first started inside when it restarts from a plain shell", async () => {
    await selectTmuxServer(options());
    const observer = vi.fn(async () => ({ state: "available" as const, sessions: [{ name: "advisor-lead@kernel", home }] }));
    const plain = { TMUX_TMPDIR: root };
    const restarted = await selectTmuxServer({ ...options(), registeredSessions: ["advisor-lead@kernel"], inspect: observer, env: plain });
    const defaultServer = path.join(root, "tmux-1000", "default");
    expect(restarted).toMatchObject({ requestedMode: "inherit", mode: "inherit", socketPath: oldSocket,
      executionArgs: ["-S", oldSocket], serverArgs: ["-S", oldSocket], migrationPending: true, blockingSessions: ["advisor-lead@kernel"] });
    expect(observer).toHaveBeenCalledWith(oldSocket);
    expect(restarted.note).toContain(oldSocket);
    expect(restarted.note).toContain(defaultServer);
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8")))
      .toMatchObject({ mode: "inherit", pinned: false, socketPath: oldSocket });
    // Once its seats are stopped, a plain-shell restart moves it to the default server, as before.
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["advisor-lead@kernel"], env: plain,
      inspect: async () => ({ state: "available" as const, sessions: [] }) }))
      .toMatchObject({ mode: "inherit", socketPath: defaultServer, executionArgs: [], migrationPending: false });
  });

  it("then still defers a switch to isolation while those seats run on the kept server", async () => {
    await selectTmuxServer(options());
    const otherHome = path.join(root, "other-home");
    const otherServer = path.join(root, "other-home.sock");
    const observer = vi.fn(async (socket: string) => ({ state: "available" as const,
      sessions: [{ name: "infra-alpha@pair", home: socket === oldSocket ? home : otherHome }] }));
    const elsewhere = { TMUX: `${otherServer},7,0`, TMUX_TMPDIR: root };
    await selectTmuxServer({ ...options(), registeredSessions: ["infra-alpha@pair"], inspect: observer, env: elsewhere });
    expect(await selectTmuxServer({ ...options(), mode: "isolated", registeredSessions: ["infra-alpha@pair"], inspect: observer,
      env: elsewhere })).toMatchObject({ requestedMode: "isolated", mode: "inherit", socketPath: oldSocket,
      executionArgs: ["-S", oldSocket], migrationPending: true, blockingSessions: ["infra-alpha@pair"] });
    expect(observer).toHaveBeenLastCalledWith(oldSocket);
  });

  it.each([
    ["the old server is gone", { state: "absent" as const }],
    ["only another home's namesakes are left on it", { state: "available" as const, sessions: [{ name: "owned", home: "/elsewhere/home" }] }],
    ["the old server can't be inspected", { state: "unavailable" as const }],
  ])("follows a new launching environment in inherit when %s", async (_label, observation) => {
    await selectTmuxServer(options());
    const socket = path.join(root, "different.sock");
    const observer = vi.fn(async () => observation);
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["owned"], inspect: observer,
      env: { TMUX: `${socket},1,0` } })).toMatchObject({
      mode: "inherit", socketPath: socket, executionArgs: [], serverArgs: ["-S", socket], migrationPending: false,
    });
    expect(observer).toHaveBeenCalledWith(oldSocket);
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8"))).toMatchObject({ pinned: false, socketPath: socket });
  });

  it("follows a new launching environment in inherit with no registered seats, without inspecting the old server", async () => {
    await selectTmuxServer(options());
    const socket = path.join(root, "different.sock");
    expect(await selectTmuxServer({ ...options(), env: { TMUX: `${socket},1,0` } }))
      .toMatchObject({ mode: "inherit", socketPath: socket, executionArgs: [], migrationPending: false });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("keeps inherit usable when an old inherited record disappears, even with a legacy marker", async () => {
    await selectTmuxServer(options());
    const file = path.join(home, "tmux-server.json");
    fs.writeFileSync(path.join(home, "tmux-server.initialized"), "1\n");
    fs.unlinkSync(file);
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["owned"] })).toMatchObject({
      mode: "inherit", socketPath: oldSocket, executionArgs: [], migrationPending: false,
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ mode: "inherit", pinned: false });
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
  });

  it.each(["not-json", "null", '{"version":2}', '{"version":1,"mode":"inherit","home":"/another/home","socketPath":"/another/server"}'])(
    "does not refuse inherit or overwrite an unusable advisory record: %s", async invalid => {
      await selectTmuxServer(options());
      const file = path.join(home, "tmux-server.json");
      fs.writeFileSync(file, invalid);
      expect(await selectTmuxServer({ ...options(), registeredSessions: ["owned"] })).toMatchObject({
        mode: "inherit", socketPath: oldSocket, executionArgs: [], migrationPending: false,
      });
      expect(inspect).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, "utf8")).toBe(invalid);
    });

  it("tolerates an unreadable inherited record but still refuses it when isolation is requested", async () => {
    await selectTmuxServer(options());
    const file = path.join(home, "tmux-server.json");
    const read = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((target, ...args) => {
      if (target === file) throw Object.assign(new Error("record unavailable"), { code: "EACCES" });
      return read(target, ...args);
    });
    expect(await selectTmuxServer(options())).toMatchObject({ mode: "inherit", executionArgs: [] });
    await expect(selectTmuxServer({ ...options(), mode: "isolated" })).rejects.toThrow("Cannot read the tmux server record");
  });

  it("does not require a writable home or create a socket directory in inherit", async () => {
    const mkdir = vi.spyOn(fs, "mkdirSync").mockImplementation(() => { throw Object.assign(new Error("read-only home"), { code: "EACCES" }); });
    expect(await selectTmuxServer(options())).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(mkdir).toHaveBeenCalledTimes(1);
    expect(mkdir).toHaveBeenCalledWith(home, { recursive: true });
  });

  it("treats inherited record replacement and cleanup failures as advisory", async () => {
    await selectTmuxServer(options());
    const file = path.join(home, "tmux-server.json");
    const original = fs.readFileSync(file, "utf8");
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("cannot replace advisory record"); });
    vi.spyOn(fs, "unlinkSync").mockImplementation(() => { throw new Error("cannot remove temporary file"); });
    expect(await selectTmuxServer(options())).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("keeps a recorded live server across configuration and launching-terminal changes, then migrates after it drains", async () => {
    await selectTmuxServer(options());
    const observer = vi.fn(async () => ({ state: "available" as const, sessions: [{ name: "personal" }, { name: "owned@team" }] }));
    const request = { ...options(), mode: "isolated" as const, registeredSessions: ["owned@team"], inspect: observer,
      env: { TMUX: `${path.join(root, "different.sock")},88,0`, TMUX_TMPDIR: root } };
    const deferred = await selectTmuxServer(request);
    expect(deferred).toMatchObject({ mode: "inherit", requestedMode: "isolated", socketPath: oldSocket,
      migrationPending: true, blockingSessions: ["owned@team"], serverArgs: ["-S", oldSocket], executionArgs: ["-S", oldSocket] });
    expect(observer).toHaveBeenCalledWith(oldSocket);
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8")))
      .toMatchObject({ mode: "inherit", pinned: true, socketPath: oldSocket });
    expect(fs.readFileSync(path.join(home, "tmux-server.initialized"), "utf8")).toBe(PINNED_MARKER);

    observer.mockResolvedValue({ state: "available", sessions: [{ name: "personal" }] });
    const moved = await selectTmuxServer(request);
    expect(moved).toMatchObject({ mode: "isolated", migrationPending: false, blockingSessions: [] });
    expect(moved.socketPath).not.toBe(oldSocket);
    expect(moved.executionArgs).toEqual(["-S", moved.socketPath]);
    expect(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8")).toContain(moved.socketPath!);
  });

  it("retains a pending pin when isolation is cancelled from a different launching server", async () => {
    await selectTmuxServer(options());
    const request = { ...options(), registeredSessions: ["owned"],
      env: { TMUX: `${path.join(root, "different.sock")},1,0`, TMUX_TMPDIR: root },
      inspect: vi.fn(async () => ({ state: "available" as const, sessions: [{ name: "owned" }] })) };
    await selectTmuxServer({ ...request, mode: "isolated" });
    expect(await selectTmuxServer(request)).toMatchObject({
      mode: "inherit", requestedMode: "inherit", socketPath: oldSocket, executionArgs: ["-S", oldSocket], migrationPending: true,
    });
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8"))).toMatchObject({ pinned: true });
  });

  it("does not mistake an inaccessible old server for an empty one", async () => {
    await selectTmuxServer(options());
    const result = await selectTmuxServer({ ...options(), mode: "isolated", registeredSessions: ["owned"],
      inspect: async () => ({ state: "unavailable" }) });
    expect(result).toMatchObject({ socketPath: oldSocket, mode: "inherit", migrationPending: true });
    expect(result.note).toContain("could not be inspected");
  });

  it("also preserves live isolated seats when isolation is disabled", async () => {
    const first = await selectTmuxServer({ ...options(), mode: "isolated" });
    const result = await selectTmuxServer({ ...options(), registeredSessions: ["owned"],
      inspect: async () => ({ state: "available", sessions: [{ name: "owned" }] }) });
    expect(result).toMatchObject({ requestedMode: "inherit", mode: "isolated", socketPath: first.socketPath,
      executionArgs: ["-S", first.socketPath], migrationPending: true, blockingSessions: ["owned"] });
  });

  it("keeps an uninspectable isolated server selected while disabling isolation", async () => {
    const first = await selectTmuxServer({ ...options(), mode: "isolated" });
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["owned"],
      inspect: async () => ({ state: "unavailable" }) })).toMatchObject({
      requestedMode: "inherit", mode: "isolated", socketPath: first.socketPath,
      executionArgs: ["-S", first.socketPath], migrationPending: true,
    });
  });

  it("returns to ordinary inherited execution after isolated seats drain", async () => {
    const first = await selectTmuxServer({ ...options(), mode: "isolated" });
    const result = await selectTmuxServer({ ...options(), registeredSessions: ["owned"],
      inspect: async () => ({ state: "absent" }) });
    expect(result).toMatchObject({ requestedMode: "inherit", mode: "inherit", socketPath: oldSocket,
      executionArgs: [], serverArgs: ["-S", oldSocket], migrationPending: false });
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8")))
      .toMatchObject({ mode: "inherit", pinned: false, socketPath: oldSocket, isolatedSocketPath: first.socketPath });
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
  });

  it("does not leave a stale pinned cleanup target when committing the return to inherit fails", async () => {
    await selectTmuxServer({ ...options(), mode: "isolated" });
    const file = path.join(home, "tmux-server.json");
    const original = fs.readFileSync(file, "utf8");
    const failure = Object.assign(new Error("cannot commit pin release"), { code: "EIO" });
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (target === file) throw failure;
      return rename(source, target);
    });
    await expect(selectTmuxServer(options())).rejects.toBe(failure);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    expect(fs.readFileSync(path.join(home, "tmux-server.initialized"), "utf8")).toBe(PINNED_MARKER);
  });

  it("retries marker cleanup after a committed pin release without resurrecting the old pin", async () => {
    await selectTmuxServer({ ...options(), mode: "isolated" });
    const marker = path.join(home, "tmux-server.initialized");
    const unlink = fs.unlinkSync;
    const failure = Object.assign(new Error("cannot remove pin marker"), { code: "EACCES" });
    const cleanup = vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
      if (file === marker) throw failure;
      return unlink(file);
    });
    await expect(selectTmuxServer(options())).rejects.toBe(failure);
    expect(JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8")))
      .toMatchObject({ mode: "inherit", pinned: false, socketPath: oldSocket });
    expect(fs.readFileSync(marker, "utf8")).toBe(PINNED_MARKER);
    cleanup.mockRestore();
    expect(await selectTmuxServer(options())).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("upgrades a legacy isolated record before retaining its live socket", async () => {
    const isolated = await selectTmuxServer({ ...options(), mode: "isolated" });
    const file = path.join(home, "tmux-server.json");
    const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
    delete legacy.pinned;
    fs.writeFileSync(file, JSON.stringify(legacy));
    fs.writeFileSync(path.join(home, "tmux-server.initialized"), "1\n");
    expect(await selectTmuxServer({ ...options(), registeredSessions: ["owned"],
      inspect: async () => ({ state: "available", sessions: [{ name: "owned" }] }) })).toMatchObject({
      mode: "isolated", socketPath: isolated.socketPath, migrationPending: true,
    });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ pinned: true });
    expect(fs.readFileSync(path.join(home, "tmux-server.initialized"), "utf8")).toBe(PINNED_MARKER);
  });

  it("keeps the dedicated socket when a later shell changes TMUX and TMUX_TMPDIR", async () => {
    const first = await selectTmuxServer({ ...options(), mode: "isolated" });
    const second = await selectTmuxServer({ ...options(), mode: "isolated",
      env: { TMUX: `${oldSocket},999,0`, TMUX_TMPDIR: path.join(root, "other-temp") } });
    expect(second.socketPath).toBe(first.socketPath);
    expect(second.serverArgs).toEqual(first.serverArgs);
  });

  it("uses different sockets for different homes, without importing the person's server", async () => {
    const a = await selectTmuxServer({ ...options(), mode: "isolated" });
    const b = await selectTmuxServer({ ...options(), home: path.join(root, "home-b"), mode: "isolated" });
    expect(a.socketPath).not.toBe(b.socketPath);
    expect(a.socketPath).not.toBe(oldSocket);
    expect(b.socketPath).not.toBe(oldSocket);
  });

  it.for([["linux", 108], ["darwin", 104]] as const)("refuses an isolated socket path of %s's %i-byte limit and accepts one byte less", async ([platform, limit], { skip }) => {
    // The socket is <TMUX_TMPDIR>/tmux-1000/openrig-<20 hex>: 39 bytes after TMUX_TMPDIR.
    const padding = (bytes: number) => bytes - 39 - Buffer.byteLength(root) - 1;
    // A kept TMPDIR can leave the root itself too long to build the shorter path under it; that says nothing about the guard.
    if (padding(limit - 1) < 1) skip(`fixture root ${root} is too long to build a ${limit - 1}-byte socket path under it`);
    const tmpdirOf = (bytes: number) => path.join(root, "p".repeat(padding(bytes)));
    const at = (bytes: number, name: string) => selectTmuxServer({ ...options(), platform, home: path.join(root, name), mode: "isolated",
      env: { TMUX: `${oldSocket},1,0`, TMUX_TMPDIR: tmpdirOf(bytes) } });
    const accepted = await at(limit - 1, "home-a");
    expect(Buffer.byteLength(accepted.socketPath!)).toBe(limit - 1);
    await expect(at(limit, "home-b")).rejects.toThrow("The selected tmux socket path is too long");
  });

  it("ignores explicit foreign-home namesakes, while preserving owned and unmarked legacy sessions", async () => {
    const observation = { state: "available" as const, sessions: [
      { name: "foreign", home: path.join(root, "another-home") },
      { name: "owned", home },
      { name: "legacy" },
    ] };
    const selected = await selectTmuxServer({ ...options(), mode: "isolated",
      registeredSessions: ["foreign", "owned", "legacy"], inspect: async () => observation });
    expect(selected).toMatchObject({ socketPath: oldSocket, migrationPending: true, blockingSessions: ["owned", "legacy"] });
    expect(await selectTmuxServer({ ...options(), mode: "isolated", registeredSessions: ["foreign"],
      inspect: async () => observation })).toMatchObject({ mode: "isolated", migrationPending: false });
  });

  it("reads session ownership from the inspected server", async () => {
    // Every row ends with the protocol's marker, so an empty owner field survives clients that trim lines.
    vi.spyOn(execution, "execArgvCommand").mockResolvedValue(`owned\t${home}\topenrig-owner-v1\nlegacy\t\topenrig-owner-v1\n`);
    expect(await inspectTmuxServer(oldSocket)).toEqual({ state: "available", sessions: [
      { name: "owned", home }, { name: "legacy" },
    ] });
    expect(execution.execArgvCommand).toHaveBeenCalledWith([
      "tmux", "-u", "-S", oldSocket, "list-sessions", "-F", "#{session_name}\t#{OPENRIG_HOME}\topenrig-owner-v1",
    ]);
  });

  it("does not interpret malformed successful output as an empty server", async () => {
    vi.spyOn(execution, "execArgvCommand").mockResolvedValue("owned_unparseable-home\n");
    expect(await inspectTmuxServer(oldSocket)).toEqual({ state: "unavailable" });
  });

  it.skipIf(process.platform === "win32")("canonicalizes home aliases to the same namespace", async () => {
    const first = await selectTmuxServer({ ...options(), mode: "isolated" });
    const alias = path.join(root, "alias");
    fs.symlinkSync(home, alias);
    const second = await selectTmuxServer({ ...options(), home: alias, mode: "isolated" });
    expect(second.socketPath).toBe(first.socketPath);
  });

  it.skipIf(process.platform === "win32")("canonicalizes a new home beneath a symlinked parent before recording isolation", async () => {
    const parent = path.join(root, "real-parent");
    const alias = path.join(root, "alias-parent");
    fs.mkdirSync(parent);
    fs.symlinkSync(parent, alias);
    const newHome = path.join(alias, "new-home");
    const first = await selectTmuxServer({ ...options(), home: newHome, mode: "isolated" });
    const second = await selectTmuxServer({ ...options(), home: newHome, mode: "isolated" });
    expect(second.socketPath).toBe(first.socketPath);
    expect(JSON.parse(fs.readFileSync(path.join(newHome, "tmux-server.json"), "utf8")))
      .toMatchObject({ home: fs.realpathSync(newHome), pinned: true });
  });

  it.skipIf(process.platform === "win32")("records a new inherited home beneath a symlinked parent by its real path, so isolation can follow", async () => {
    const parent = path.join(root, "real-parent");
    const alias = path.join(root, "alias-parent");
    fs.mkdirSync(parent);
    fs.symlinkSync(parent, alias);
    const newHome = path.join(alias, "new-home");
    await selectTmuxServer({ ...options(), home: newHome });
    expect(JSON.parse(fs.readFileSync(path.join(newHome, "tmux-server.json"), "utf8")))
      .toMatchObject({ home: fs.realpathSync(newHome), mode: "inherit", pinned: false });
    expect(await selectTmuxServer({ ...options(), home: newHome, mode: "isolated" })).toMatchObject({ mode: "isolated" });
  });

  it("keeps an inherited socket path containing commas intact", async () => {
    const socket = path.join(root, "literal, socket");
    expect(await selectTmuxServer({ ...options(), env: { TMUX: `${socket},1,2` } }))
      .toMatchObject({ socketPath: socket, executionArgs: [], serverArgs: ["-S", socket] });
  });

  it("does not overwrite an invalid or foreign-home server record", async () => {
    await selectTmuxServer(options());
    const file = path.join(home, "tmux-server.json");
    const invalid = '{"version":2,"socketPath":"unknown"}';
    fs.writeFileSync(file, invalid);
    await expect(selectTmuxServer({ ...options(), mode: "isolated" })).rejects.toThrow("Invalid tmux server record");
    expect(fs.readFileSync(file, "utf8")).toBe(invalid);
  });

  it("does not guess a new server after an isolated record disappears", async () => {
    await selectTmuxServer({ ...options(), mode: "isolated" });
    const file = path.join(home, "tmux-server.json");
    fs.unlinkSync(file);
    const observer = vi.fn(async () => ({ state: "absent" as const }));
    await expect(selectTmuxServer({ ...options(), mode: "isolated", registeredSessions: ["owned"], inspect: observer }))
      .rejects.toThrow("Missing tmux server record");
    expect(fs.existsSync(file)).toBe(false);
    expect(observer).not.toHaveBeenCalled();
  });

  it("keeps the legacy missing-record guard while isolation is explicitly selected", async () => {
    await selectTmuxServer({ ...options(), mode: "isolated" });
    fs.writeFileSync(path.join(home, "tmux-server.initialized"), "1\n");
    fs.unlinkSync(path.join(home, "tmux-server.json"));
    await expect(selectTmuxServer({ ...options(), mode: "isolated" })).rejects.toThrow("Missing tmux server record");
  });

  it.each(["missing", "invalid", "unreadable"])("does not abandon an active pin on an inherit request with a %s record", async problem => {
    await selectTmuxServer({ ...options(), mode: "isolated" });
    const file = path.join(home, "tmux-server.json");
    if (problem === "missing") fs.unlinkSync(file);
    else if (problem === "invalid") fs.writeFileSync(file, "not-json");
    else {
      const read = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation((target, ...args) => {
        if (target === file) throw Object.assign(new Error("record unavailable"), { code: "EACCES" });
        return read(target, ...args);
      });
    }
    await expect(selectTmuxServer({ ...options(), registeredSessions: ["owned"] })).rejects.toThrow(/Missing tmux server record|Cannot read the tmux server record/);
    expect(inspect).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(home, "tmux-server.initialized"), "utf8")).toBe(PINNED_MARKER);
  });

  it("does not discard invalid pinned metadata just because its marker is gone", async () => {
    await selectTmuxServer({ ...options(), mode: "isolated" });
    const file = path.join(home, "tmux-server.json");
    const invalid = { ...JSON.parse(fs.readFileSync(file, "utf8")), version: 2 };
    fs.writeFileSync(file, JSON.stringify(invalid));
    fs.unlinkSync(path.join(home, "tmux-server.initialized"));
    await expect(selectTmuxServer(options())).rejects.toThrow("Invalid tmux server record");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(invalid);
  });

  it("preserves the persistence error when temporary-file cleanup also fails", async () => {
    await selectTmuxServer(options());
    const file = path.join(home, "tmux-server.json");
    const original = fs.readFileSync(file, "utf8");
    const failure = Object.assign(new Error("cannot replace server record"), { code: "EIO" });
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw failure; });
    vi.spyOn(fs, "unlinkSync").mockImplementation(() => { throw Object.assign(new Error("cannot remove temporary file"), { code: "EACCES" }); });
    await expect(selectTmuxServer({ ...options(), mode: "isolated" })).rejects.toBe(failure);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("isolates a Windows selection as a native psmux socket under its own home", async () => {
    const selected = await selectTmuxServer({ ...options(), platform: "win32", mode: "isolated" });
    expect(selected).toMatchObject({
      requestedMode: "isolated", mode: "isolated", migrationPending: false, serverArgs: ["-S", selected.socketPath],
    });
    expect(path.dirname(selected.socketPath!)).toBe(home);
  });

  it.each([
    ["no server running on /private/socket", "absent"],
    ["error connecting to /private/socket (No such file or directory)", "absent"],
    ["error connecting to /private/socket (Connection refused)", "absent"],
    ["error connecting to /private/socket (Permission denied)", "unavailable"],
    ["permission denied: no server running", "unavailable"],
    ["tmux returned incomplete output", "unavailable"],
  ] as const)("classifies a server probe without hiding access failures: %s", async (message, state) => {
    vi.spyOn(execution, "execArgvCommand").mockRejectedValue(new Error(message));
    expect(await inspectTmuxServer(oldSocket)).toEqual({ state });
  });
});

// psmux paths.rs psmux_dir_opt: a set PSMUX_DATA_DIR must be an absolute, non-empty path (psmux panics otherwise);
// unset, the folder is .psmux in the home that home_dir finds: USERPROFILE, the Windows profile folder, HOMEDRIVE with
// HOMEPATH when that is a folder, then HOME.
describe("psmux data folder", () => {
  const tmp = os.tmpdir();
  const [drive, rest] = [tmp.slice(0, 2), tmp.slice(2)];
  it.each([
    [{ PSMUX_DATA_DIR: "C:\\rig\\psmux" }, "C:\\rig\\psmux"],
    [{ psmux_data_dir: "\\\\server\\share\\psmux" }, "\\\\server\\share\\psmux"],
    [{ PSMUX_DATA_DIR: "//server/share" }, "//server/share"],
    [{ PSMUX_DATA_DIR: "\\\\server" }, null],
    [{ PSMUX_DATA_DIR: "\\\\server\\" }, null],
    [{ PSMUX_DATA_DIR: "\\\\server\\\\share" }, null],
    [{ PSMUX_DATA_DIR: "", USERPROFILE: "C:\\Users\\me" }, null],
    [{ PSMUX_DATA_DIR: "psmux", USERPROFILE: "C:\\Users\\me" }, null],
    [{ PSMUX_DATA_DIR: "\\psmux", USERPROFILE: "C:\\Users\\me" }, null],
    [{ USERPROFILE: "C:\\Users\\me", HOME: "/home/me" }, path.join("C:\\Users\\me", ".psmux")],
    [{ USERPROFILE: "", HOME: "/home/me" }, path.join("C:\\Profiles\\me", ".psmux")],
    [{ HOMEDRIVE: drive, HOMEPATH: rest, HOME: "/home/me" }, path.join(tmp, ".psmux"), ""],
    [{ HOMEDRIVE: drive, HOMEPATH: rest + "-not-a-folder", HOME: "/home/me" }, path.join("/home/me", ".psmux"), ""],
    [{ HOMEDRIVE: "", HOMEPATH: rest, HOME: "/home/me" }, path.join("/home/me", ".psmux"), ""],
    [{}, null, ""],
  ])("resolves %o as psmux does", (env, folder, profile = "C:\\Profiles\\me") => {
    expect(psmuxDataDir(env, () => profile)).toBe(folder);
  });
  it("takes the profile folder from Windows, not from the daemon's own environment", () => {
    // homedir() reads these first; psmux's profile lookup (GetUserProfileDirectoryW) doesn't.
    vi.stubEnv("USERPROFILE", path.join(tmp, "elsewhere"));
    vi.stubEnv("HOME", path.join(tmp, "elsewhere"));
    try {
      expect(psmuxDataDir({ HOME: "/home/me" })).toBe(path.join(os.userInfo().homedir, ".psmux"));
      expect(os.userInfo().homedir).not.toBe(path.join(tmp, "elsewhere"));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
