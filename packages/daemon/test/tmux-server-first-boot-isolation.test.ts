import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as selection from "../src/domain/tmux-server-selection.js";

// Every OpenRig home names its seats' sessions the same way, so a second home on a tmux server that already runs another
// home's seats can't create its kernel there. A new home that nobody set `terminal.tmux_server` for gives itself an
// isolated server at its first kernel boot instead, but only on positive evidence: a session there whose own environment
// names another existing home. Anything less keeps `inherit`, and a value a person set always wins.

const PINNED_MARKER = "openrig-tmux-pinned-v1\n";
// The isolated socket must fit a Unix socket path, so the root is a short private folder under /tmp when it can be.
function makeFixtureRoot(): string {
  const underTmpdir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t")));
  if (process.env.OPENRIG_TEST_KEEP_TMPDIR === "1") return underTmpdir();
  try { return fs.realpathSync(fs.mkdtempSync("/tmp/orf-")); }
  catch { return underTmpdir(); }
}

describe.skipIf(process.platform === "win32")("a new home's first kernel boot beside another home's seats", () => {
  let root: string;
  let home: string;
  let otherHome: string;
  beforeEach(() => {
    root = makeFixtureRoot();
    home = path.join(root, "home-b");
    otherHome = path.join(root, "home-a");
    fs.mkdirSync(home);
    fs.mkdirSync(otherHome);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const inherited = () => path.join(root, "tmux-1000", "default");
  const record = () => JSON.parse(fs.readFileSync(path.join(home, "tmux-server.json"), "utf8"));
  /** A new home's first start: the setting is its default, there's no kernel yet, and nothing is registered. */
  const firstStart = (findOtherHome: (socket: string, home: string) => Promise<{ session: string; home: string } | null>,
    more: Record<string, unknown> = {}) => selection.selectTmuxServer({
    home, mode: "inherit", registeredSessions: [], platform: "linux", uid: 1000, env: { TMUX_TMPDIR: root },
    modeIsDefault: true, firstKernelBoot: true, findOtherHome, ...more,
  } as Parameters<typeof selection.selectTmuxServer>[0]);

  it("another home's seat positively identified: the home isolates itself, says why and how to undo it, and keeps that server", async () => {
    const find = vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome }));
    const chosen = await firstStart(find);
    expect(find.mock.calls).toEqual([[inherited(), home]]);
    expect(chosen).toMatchObject({ requestedMode: "inherit", mode: "isolated", migrationPending: false,
      automatic: { inheritedSocket: inherited(), session: "advisor-lead@kernel", otherHome } });
    const socket = chosen.socketPath!;
    expect(path.dirname(socket)).toBe(path.join(root, "tmux-1000"));
    expect(path.basename(socket)).toMatch(/^openrig-[0-9a-f]{20}$/);
    expect(chosen.executionArgs).toEqual(["-S", socket]);
    expect(chosen.serverArgs).toEqual(["-S", socket]);
    expect(chosen.note).toBe(`This home runs its seats on a tmux server of its own (${socket}), chosen by itself at its first kernel `
      + `boot (${chosen.automatic!.since}): the tmux server it would have inherited (${inherited()}) already ran another OpenRig `
      + `home's seats (advisor-lead@kernel, started by ${otherHome}), and every home names its seats' sessions the same way, so `
      + "this home's kernel couldn't have started there. To undo it, run rig config set terminal.tmux_server inherit; it applies at "
      + "a daemon restart once this home's seats are stopped.");
    expect(record()).toMatchObject({ mode: "isolated", pinned: true, socketPath: socket, automatic: chosen.automatic });
    expect(fs.readFileSync(path.join(home, "tmux-server.initialized"), "utf8")).toBe(PINNED_MARKER);

    // The next start, with its kernel and seats on that server: no new search, the same server and reason.
    const again = vi.fn(async () => null);
    const next = await selection.selectTmuxServer({ home, mode: "inherit", registeredSessions: ["advisor-lead@kernel"],
      platform: "linux", uid: 1000, env: { TMUX_TMPDIR: root }, modeIsDefault: true, firstKernelBoot: false, findOtherHome: again,
      inspect: async () => ({ state: "available", sessions: [{ name: "advisor-lead@kernel", home }] }) } as Parameters<typeof selection.selectTmuxServer>[0]);
    expect(again).not.toHaveBeenCalled();
    expect(next).toMatchObject({ mode: "isolated", socketPath: socket, executionArgs: ["-S", socket], migrationPending: false,
      automatic: chosen.automatic, note: chosen.note });
  });

  it("owner unknown: a new home stays inherit, and a session that can't be shown to be another home's never counts", async () => {
    const find = vi.fn(async () => null);
    const kept = await firstStart(find);
    expect(find).toHaveBeenCalledTimes(1);
    expect(kept).toMatchObject({ mode: "inherit", executionArgs: [], migrationPending: false });
    expect(kept).not.toHaveProperty("automatic");
    expect(kept).not.toHaveProperty("note");
    expect(record()).toMatchObject({ mode: "inherit", pinned: false });
    expect(record()).not.toHaveProperty("automatic");

    // The finder itself reads each session's own environment: no variable, a home that isn't here, a relative one, or an
    // environment it can't read is no other home; nor is a server it can't list.
    expect(typeof (selection as Record<string, unknown>).findOtherHomeSession).toBe("function");
    const reads: string[][] = [];
    const execute = async (argv: string[]) => {
      reads.push(argv);
      if (argv.includes("list-sessions")) return "plain\nmoved\nrelative\nunreadable\n";
      const session = argv[argv.indexOf("-t") + 1];
      if (session === "=plain:") throw new Error("Command failed: tmux show-environment\nunknown variable: OPENRIG_HOME");
      if (session === "=moved:") return `OPENRIG_HOME=${path.join(root, "moved-away")}\n`;
      if (session === "=relative:") return "OPENRIG_HOME=relative/home\n";
      throw new Error("Command failed: tmux show-environment\nlost server");
    };
    expect(await selection.findOtherHomeSession(inherited(), home, execute)).toBeNull();
    expect(reads[0]).toEqual(["tmux", "-u", "-S", inherited(), "list-sessions", "-F", "#{session_name}"]);
    expect(reads.slice(1)).toEqual(["=plain:", "=moved:", "=relative:", "=unreadable:"]
      .map(target => ["tmux", "-S", inherited(), "show-environment", "-t", target, "OPENRIG_HOME"]));
    expect(await selection.findOtherHomeSession(inherited(), home, async () => { throw new Error("no server running on x"); })).toBeNull();
    // Positive evidence: a session whose own environment names another home that exists.
    expect(await selection.findOtherHomeSession(inherited(), home, async (argv) => argv.includes("list-sessions")
      ? "notes\nadvisor-lead@kernel\n" : argv.includes("=notes:") ? "-OPENRIG_HOME\n" : `OPENRIG_HOME=${otherHome}\n`))
      .toEqual({ session: "advisor-lead@kernel", home: otherHome });
  });

  it("one home: its own sessions, or none, leave the first start exactly as it was", async () => {
    // Its own sessions, also through a symlinked spelling of the home, are this home's.
    fs.symlinkSync(home, path.join(root, "home-b-link"));
    expect(await selection.findOtherHomeSession(inherited(), home, async (argv) => argv.includes("list-sessions")
      ? "advisor-lead@kernel\nqueue-worker@kernel\n"
      : argv.includes("=advisor-lead@kernel:") ? `OPENRIG_HOME=${home}\n` : `OPENRIG_HOME=${path.join(root, "home-b-link")}\n`)).toBeNull();
    const find = vi.fn(async () => null);
    const checked = await firstStart(find);
    expect(find).toHaveBeenCalledTimes(1);
    const checkedRecord = record();
    fs.rmSync(path.join(home, "tmux-server.json"));
    const plain = await selection.selectTmuxServer({ home, mode: "inherit", registeredSessions: [], platform: "linux", uid: 1000,
      env: { TMUX_TMPDIR: root } });
    expect(checked).toEqual(plain);
    expect(checkedRecord).toEqual(record());
  });

  it("a value a person set wins: an explicit inherit never isolates, and it moves a home that isolated itself back once its seats stop", async () => {
    const never = vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome }));
    expect(await firstStart(never, { modeIsDefault: false })).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(never).not.toHaveBeenCalled();
    fs.rmSync(path.join(home, "tmux-server.json"));

    const isolated = await firstStart(vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome })));
    const explicit = (sessions: Array<{ name: string; home?: string }>) => selection.selectTmuxServer({ home, mode: "inherit",
      registeredSessions: ["advisor-lead@kernel"], platform: "linux", uid: 1000, env: { TMUX_TMPDIR: root }, modeIsDefault: false,
      firstKernelBoot: false, inspect: async () => ({ state: "available", sessions }) } as Parameters<typeof selection.selectTmuxServer>[0]);
    // While its seats run there, the home stays on its own server, as any change of server waits; the automatic reason is gone.
    const waiting = await explicit([{ name: "advisor-lead@kernel", home }]);
    expect(waiting).toMatchObject({ mode: "isolated", socketPath: isolated.socketPath, migrationPending: true, blockingSessions: ["advisor-lead@kernel"] });
    expect(waiting).not.toHaveProperty("automatic");
    expect(record()).not.toHaveProperty("automatic");
    // Once they're stopped, it follows the person's inherit.
    expect(await explicit([])).toMatchObject({ mode: "inherit", socketPath: inherited(), executionArgs: [], migrationPending: false });
    expect(record()).toMatchObject({ mode: "inherit", pinned: false });
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
  });

  it("never past the first kernel boot, with seats already registered, without a durable record, or where its socket can't fit", async () => {
    const find = vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome }));
    expect(await firstStart(find, { firstKernelBoot: false })).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(await firstStart(find, { registeredSessions: ["work@my-rig"] })).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(await firstStart(find, { persist: false })).toMatchObject({ mode: "inherit", executionArgs: [] });
    const deep = path.join(root, "x".repeat(60), "y".repeat(40));
    fs.mkdirSync(deep, { recursive: true });
    expect(await firstStart(find, { env: { TMUX_TMPDIR: deep } })).toMatchObject({ mode: "inherit", executionArgs: [] });
    expect(find).not.toHaveBeenCalled();
  });

  it("a home that can't record its own server starts as it would have: inheriting, with no pin left behind", async () => {
    const file = path.join(home, "tmux-server.json");
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file) throw Object.assign(new Error("read-only record"), { code: "EROFS" });
      return rename(from, to);
    });
    const started = await firstStart(vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome })));
    expect(started).toMatchObject({ mode: "inherit", executionArgs: [], migrationPending: false });
    expect(started).not.toHaveProperty("automatic");
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
  });

  // A folder that's already there but can't take a new file (0500) lets mkdir succeed, yet tmux couldn't create its socket.
  // (Root writes anywhere, so the check is skipped there.)
  it.skipIf(process.getuid?.() === 0)("a home whose socket folder exists but can't take its socket starts inheriting, with no pin left behind", async () => {
    const perUser = path.join(root, "tmux-1000");
    fs.mkdirSync(perUser, { mode: 0o500 });
    try {
      const started = await firstStart(vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome })));
      expect(started).toMatchObject({ mode: "inherit", executionArgs: [], migrationPending: false });
      expect(started).not.toHaveProperty("automatic");
      expect(record()).toMatchObject({ mode: "inherit", pinned: false });
      expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
    } finally { fs.chmodSync(perUser, 0o700); }
  });

  it("a home that can't make its own socket's folder starts inheriting; isolation a person chose, or one kept, still stops the start", async () => {
    // tmux's per-user folder is a file here, so the isolated socket's folder can't be made.
    const perUser = path.join(root, "tmux-1000");
    fs.writeFileSync(perUser, "");
    const started = await firstStart(vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome })));
    expect(started).toMatchObject({ mode: "inherit", executionArgs: [], migrationPending: false });
    expect(started).not.toHaveProperty("automatic");
    expect(started).not.toHaveProperty("note");
    expect(record()).toMatchObject({ mode: "inherit", pinned: false });
    expect(record()).not.toHaveProperty("automatic");
    expect(fs.existsSync(path.join(home, "tmux-server.initialized"))).toBe(false);
    const cantMake = { code: expect.stringMatching(/^(EEXIST|ENOTDIR)$/) };
    await expect(selection.selectTmuxServer({ home, mode: "isolated", registeredSessions: [], platform: "linux", uid: 1000,
      env: { TMUX_TMPDIR: root } })).rejects.toMatchObject(cantMake);

    // A home that isolated itself keeps that server, so a folder it can't make later stops its start, as chosen isolation does.
    fs.rmSync(perUser);
    fs.rmSync(path.join(home, "tmux-server.json"));
    const chosen = await firstStart(vi.fn(async () => ({ session: "advisor-lead@kernel", home: otherHome })));
    expect(chosen).toMatchObject({ mode: "isolated", automatic: { otherHome } });
    fs.rmSync(perUser, { recursive: true });
    fs.writeFileSync(perUser, "");
    await expect(selection.selectTmuxServer({ home, mode: "inherit", registeredSessions: ["advisor-lead@kernel"], platform: "linux",
      uid: 1000, env: { TMUX_TMPDIR: root }, modeIsDefault: true, firstKernelBoot: false,
      inspect: async () => ({ state: "available", sessions: [{ name: "advisor-lead@kernel", home }] }) } as Parameters<typeof selection.selectTmuxServer>[0]))
      .rejects.toMatchObject(cantMake);
  });
});

describe("native Windows (psmux) keeps its server", () => {
  it("never isolates itself or searches the server", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orw-")));
    try {
      const find = vi.fn(async () => ({ session: "advisor-lead@kernel", home: path.join(root, "a") }));
      const chosen = await selection.selectTmuxServer({ home: path.join(root, "b"), mode: "inherit", registeredSessions: [],
        platform: "win32", env: { PSMUX_DATA_DIR: root }, modeIsDefault: true, firstKernelBoot: true, findOtherHome: find } as Parameters<typeof selection.selectTmuxServer>[0]);
      expect(chosen).toMatchObject({ mode: "inherit", executionArgs: [] });
      expect(chosen).not.toHaveProperty("automatic");
      expect(find).not.toHaveBeenCalled();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
