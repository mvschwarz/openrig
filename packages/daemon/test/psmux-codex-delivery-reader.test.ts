import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), observe: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<object>()), execFile: mocks.execFile }));
vi.mock("../src/domain/native-process-lineage.js", async (importOriginal) => ({
  ...(await importOriginal<object>()), observeCodexConsoleReader: mocks.observe,
}));

import { PsmuxAdapter, defaultPsmuxFileOps } from "../src/adapters/psmux.js";

class NativeWindowsPsmux extends PsmuxAdapter {
  override get isNativeWindows(): boolean { return true; }
}

// The pane's process is its shell (4100); Codex (7100) runs under it.
function adapter(paneCommand: string) {
  return new NativeWindowsPsmux(async () => { throw new Error("no shell"); }, defaultPsmuxFileOps(),
    async argv => argv.includes("#{pane_current_command}") ? `${paneCommand}\n` : argv.includes("#{pane_pid}") ? "4100\n" : "");
}

type Deliver = (target: string, path: string, bracketed: boolean, beforeWrite: () => void, onDispatch: () => void) => Promise<unknown>;
const deliver = (psmux: PsmuxAdapter, wrote: () => void = () => {}) =>
  (psmux as unknown as { deliverNativeText: Deliver }).deliverNativeText("%1", "C:/payload.txt", true, wrote, () => {});
const scriptArgs = () => mocks.execFile.mock.calls[0]?.[1] as string[] | undefined;
const after = (args: string[] | undefined, name: string) => args?.[args.indexOf(name) + 1];
// A start time as the Windows census reads it, to the microsecond.
const STARTED = "2026-12-29T09:05:23.8112630Z";

beforeEach(() => {
  mocks.execFile.mockReset().mockImplementation((_file, _args, _options, done) => done(null, { stdout: "", stderr: "" }));
  mocks.observe.mockReset();
});

// When Codex exits, the pane's shell reads the keys it left, and the Enter after them would run them as a command.
// The typing script can see that only by watching Codex itself (windows-console-input-native.test.ts).
describe("psmux native delivery to Codex: the script watches Codex, not the pane's shell", () => {
  // Red when a watched Codex's write also carries the unconfirmed-reader warning, or its start time is left out.
  it("passes Codex's process and start time as -WatchPid and -WatchStartedAt, and the pane's as -TargetPid", async () => {
    mocks.observe.mockResolvedValue({ panePid: 4100, process: { pid: 7100, startedAt: STARTED }, fingerprint: "f" });
    expect(await deliver(adapter("codex.exe"))).toEqual({ ok: true });
    expect(after(scriptArgs(), "-Mode")).toBe("codex");
    expect(after(scriptArgs(), "-TargetPid")).toBe("4100");
    expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
    expect(after(scriptArgs(), "-WatchStartedAt")).toBe(STARTED);
  });

  // Not finding Codex isn't finding a shell: the lookup also comes back empty when a process can't be read or Codex was
  // started by a bare name. As on main, a pane showing Codex gets the helper's Codex mode, by its name, with nothing to
  // watch, and the result says the reader wasn't confirmed. Red when such a pane is refused, typed bracketed or watched,
  // or the warning is left out.
  it.each(["codex.exe", "CODEX.EXE", "C:\\bin\\codex.exe", "C:\\bin\\codex-code-mode-host.exe"])("types to a %s pane in Codex mode, unwatched, with a warning, when Codex's process can't be found", async command => {
    mocks.observe.mockResolvedValue(null);
    const wrote = vi.fn();
    const result = await deliver(adapter(command), wrote);
    expect(after(scriptArgs(), "-Mode")).toBe("codex");
    expect(after(scriptArgs(), "-TargetPid")).toBe("4100");
    expect(scriptArgs()).not.toContain("-WatchPid");
    expect(wrote).toHaveBeenCalled();
    expect(result).toEqual({ ok: true, warnings: [expect.stringMatching(/existing Windows path.*couldn't confirm which process read/)] });
  });

  // Codex started through its npm wrapper shows `node` as the pane's command. A seat launched as Codex gets the same Codex
  // mode and warning when its process can't be found; with any other runtime a `node` pane keeps main's bracketed paste.
  // Red when the `node` case is dropped, or widened past a Codex seat.
  it.each([["codex", "codex"], ["unset", "bracketed"], ["terminal", "bracketed"], ["claude-code", "bracketed"]] as const)(
    "types to a node pane of a seat whose runtime is %s in %s mode when Codex's process can't be found", async (runtime, mode) => {
      mocks.observe.mockResolvedValue(null);
      const psmux = adapter("node.exe");
      vi.spyOn(psmux, "getSessionEnv").mockResolvedValue(runtime === "unset" ? undefined : runtime);
      const result = await deliver(psmux);
      expect(after(scriptArgs(), "-Mode")).toBe(mode);
      expect(scriptArgs()).not.toContain("-WatchPid");
      expect(result).toEqual(mode === "codex"
        ? { ok: true, warnings: [expect.stringMatching(/existing Windows path.*couldn't confirm which process read/)] } : { ok: true });
    });

  // Red when the warning stops at the native step instead of reaching sendText's caller, or the lookup is repeated.
  it("returns the delivered text with the unconfirmed reader, looking for Codex once", async () => {
    mocks.observe.mockResolvedValue(null);
    const result = await adapter("codex").sendText("%1", "private input");
    expect(result).toEqual({ ok: true, warnings: [expect.stringMatching(/existing Windows path.*couldn't confirm which process read/)] });
    expect(mocks.observe).toHaveBeenCalledTimes(1);
    expect(mocks.execFile.mock.calls.filter(([, args]) => args.includes("-PayloadFile"))).toHaveLength(1);
  });

  // Red when an unreadable pane command refuses a Codex that was found.
  it("types to a verified Codex when the pane command is unreadable", async () => {
    mocks.observe.mockResolvedValue({ panePid: 4100, process: { pid: 7100, startedAt: STARTED }, fingerprint: "f" });
    const wrote = vi.fn();
    await deliver(adapter(""), wrote);
    expect(after(scriptArgs(), "-Mode")).toBe("codex");
    expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
    expect(wrote).toHaveBeenCalled();
  });

  // When no Codex is found and the pane shows neither Codex nor `node` (above), every pane takes main's path, whatever the
  // seat: a Codex seat's own launch in a POSIX shell is a bracketed paste, and after Codex exits a person types to the
  // shell. Red when one of these panes is refused.
  it.each([["bash.exe", "bracketed"], ["cmd.exe", "bracketed"], ["pwsh.exe", null],
    ["powershell.exe", null], ["", null]] as const)("with no Codex found, a Codex seat's '%s' pane takes main's path", async (command, mode) => {
    const psmux = adapter(command);
    const env = vi.spyOn(psmux, "getSessionEnv").mockResolvedValue("codex");
    mocks.observe.mockResolvedValue(null);
    const result = await deliver(psmux);
    if (mode) {
      expect(after(scriptArgs(), "-Mode")).toBe(mode);
      expect(scriptArgs()).not.toContain("-WatchPid");
    } else {
      expect(result).toBeNull();
      expect(mocks.execFile).not.toHaveBeenCalled();
    }
    expect(env).toHaveBeenCalledWith("%1", "OPENRIG_RUNTIME");
  });

  it.each([[2, false], [1, true]] as const)("reports input on reader exit according to helper status %i", async (code, inputIssued) => {
    mocks.observe.mockResolvedValue({ panePid: 4100, process: { pid: 7100, startedAt: STARTED } });
    mocks.execFile.mockImplementation((_file, args, _options, done) => args.includes("-PayloadFile")
      ? done(Object.assign(new Error("reader exited"), { code, stderr: "Windows console delivery failed at exited;" }))
      : done(null, { stdout: "", stderr: "" }));
    await expect(adapter("codex").sendText("%1", "private input")).resolves.toMatchObject({
      ok: false, inputIssued, message: expect.stringContaining(inputIssued ? "exited; payload consumption unverified" : "exited; no payload submitted"),
    });
  });

  // Red when the helper's success isn't recorded: a failure after it would read as text not typed.
  it("counts the text as typed once the helper wrote it, when a later step fails", async () => {
    mocks.observe.mockResolvedValue({ panePid: 4100, process: { pid: 7100, startedAt: STARTED } });
    type Unchecked = (target: string, text: string, beforeWrite: () => void, bracketed: boolean,
      policy: { beforePaste: () => Promise<void>; afterPaste: () => Promise<void> }) => Promise<unknown>;
    const psmux = adapter("codex") as unknown as { sendTextUnchecked: Unchecked };
    await expect(psmux.sendTextUnchecked("%1", "private input", () => {}, true, {
      beforePaste: async () => {}, afterPaste: async () => { throw new Error("note failed"); },
    })).resolves.toMatchObject({ ok: false, inputIssued: true });
    const helper = mocks.execFile.mock.calls.map(call => call[1] as string[]).find(args => args.includes("-PayloadFile"));
    expect(after(helper, "-Mode")).toBe("codex");
  });

  it("refuses a respawned pane before dispatch", async () => {
    mocks.observe.mockResolvedValue({ panePid: 4000, process: { pid: 7100, startedAt: STARTED }, fingerprint: "old" });
    const wrote = vi.fn();
    await expect(deliver(adapter("codex.exe"), wrote)).rejects.toThrow(/no payload submitted/);
    expect(wrote).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  // Without its start time, the helper can't tell the Codex found from a process given its PID later.
  it("refuses a Codex found without its start time before dispatch", async () => {
    mocks.observe.mockResolvedValue({ panePid: 4100, process: { pid: 7100 }, fingerprint: "f" });
    const wrote = vi.fn();
    await expect(deliver(adapter("codex.exe"), wrote)).rejects.toThrow(/no payload submitted/);
    expect(wrote).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  const row = (pid: number, ppid: number, name: string, args = "") => ({
    platform: "win32" as const, pid, ppid, startedAt: "2026-01-01T00:00:00Z",
    executableName: name, executablePath: "C:\\bin\\" + name, command: "C:\\bin\\" + name + args,
  });
  // The pane's shell (4100) runs npm's launcher (6100), which runs the interactive Codex (7100); `below` runs under it.
  const npmCodex = (below: ReturnType<typeof row>[] = []) => [
    row(4100, 1, "pwsh.exe"),
    row(6100, 4100, "node.exe", " C:\\node_modules\\@openai\\codex\\bin\\codex.js"),
    row(7100, 6100, "codex.exe", " -C C:\\work"),
    ...below,
  ];
  const actualLineage = () => vi.importActual<typeof import("../src/domain/native-process-lineage.js")>("../src/domain/native-process-lineage.js");
  const readerFrom = async (rows: ReturnType<typeof row>[], consoleProcesses?: (pid: number) => Promise<number[] | null>) => {
    const { observeCodexConsoleReader } = await actualLineage();
    mocks.observe.mockImplementation(input => observeCodexConsoleReader({ ...input, listProcesses: async () => rows,
      ...(consoleProcesses ? { consoleProcesses } : {}) }));
  };

  // The reader is the shallowest link of the one Codex chain main's identity check selects: a Codex the interactive one
  // runs as a tool is deeper on that chain. Red when the deepest link is watched, or when a pane showing npm's launcher
  // must pass the console check.
  it.each([
    ["nothing", []],
    ["a tool's codex.exe --version", [row(8100, 7100, "codex.exe", " --version")]],
    ["a codex.exe resume --help", [row(8100, 7100, "codex.exe", " resume --help")]],
    ["a codex.exe whose arguments can't be read", [row(8100, 7100, "codex.exe", " x".repeat(4100))]],
  ])("watches npm's Codex, with %s below it", async (_name, below) => {
    await readerFrom(npmCodex(below));
    await deliver(adapter("node.exe"));
    expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
    expect(after(scriptArgs(), "-Mode")).toBe("codex");
  });

  // Main leaves out Codex's app-server, which never reads the console. Red when a background one beside npm's Codex is
  // watched, as the shallowest codex.exe in the pane was.
  it("watches npm's Codex, not a background app-server started straight from the shell", async () => {
    await readerFrom([...npmCodex(), row(7300, 4100, "codex.exe", " app-server")]);
    await deliver(adapter("node.exe"));
    expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
  });

  // Red when the helper is given another link's start time, such as the pane's or npm's launcher's.
  it("passes the watched Codex's own start time", async () => {
    await readerFrom(npmCodex().map(link => link.pid === 7100 ? { ...link, startedAt: "2026-01-01T00:00:01.2345670Z" } : link));
    await deliver(adapter("node.exe"));
    expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
    expect(after(scriptArgs(), "-WatchStartedAt")).toBe("2026-01-01T00:00:01.2345670Z");
  });

  // Red when the pane's own process is left out of the search.
  it("watches a Codex that is the pane's own process", async () => {
    await readerFrom([row(4100, 1, "codex.exe", " -C C:\\work")]);
    await deliver(adapter("codex.exe"));
    expect(after(scriptArgs(), "-WatchPid")).toBe("4100");
  });

  // The pane's own process has psmux and its parents above it. Red when they count toward a link's place on the chain.
  it("watches the outer Codex, not a codex exec it runs as a tool", async () => {
    await readerFrom([row(2000, 1, "explorer.exe"), row(3000, 2000, "psmux.exe"), row(4100, 3000, "codex.exe", " -C C:\\work"),
      row(8100, 4100, "codex.exe", " exec task")]);
    await deliver(adapter("codex.exe"));
    expect(after(scriptArgs(), "-WatchPid")).toBe("4100");
  });

  // A process that started before its parent sits under a recycled parent PID. Red when it counts as a second Codex.
  it("ignores a codex.exe under a recycled parent PID", async () => {
    await readerFrom(npmCodex([{ ...row(7200, 6100, "codex.exe"), startedAt: "2025-01-01T00:00:00Z" }]));
    await deliver(adapter("node.exe"));
    expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
  });

  // Two Codexes on separate chains: either could be reading. Red when one of them is watched, as the shallower was.
  it("watches neither of two unrelated Codex chains in a codex pane, and says so", async () => {
    await readerFrom([...npmCodex(), row(7300, 4100, "codex.exe", " -C C:\\other")]);
    expect(await deliver(adapter("codex.exe"))).toEqual({ ok: true, warnings: [expect.stringMatching(/existing Windows path.*couldn't confirm which process read/)] });
    expect(after(scriptArgs(), "-Mode")).toBe("codex");
    expect(scriptArgs()).not.toContain("-WatchPid");
  });

  // A seat launched as another runtime is never typed to as Codex: a Codex MCP server in its pane isn't its reader, and
  // psmux may show that server's name as the pane's. Red when the lookup runs for it, or a `codex` pane is refused.
  it.each([["node.exe", 6100, "node.exe"], ["claude.exe", 5100, "claude.exe"], ["codex.exe", 5100, "claude.exe"]] as const)(
    "a Claude seat's '%s' pane with a codex mcp-server in it takes main's path", async (label, claudePid, claudeImage) => {
      const rows = [row(4100, 1, "pwsh.exe"), row(claudePid, 4100, claudeImage), row(7100, claudePid, "codex.exe", " mcp-server")];
      await readerFrom(rows, async () => [4100, claudePid, 7100]);
      const psmux = adapter(label);
      vi.spyOn(psmux, "getSessionEnv").mockResolvedValue("claude-code");
      await deliver(psmux);
      expect(after(scriptArgs(), "-Mode")).toBe("bracketed");
      expect(scriptArgs()).not.toContain("-WatchPid");
    });

  // A terminal or human seat is a person's shell, where Codex may be started by hand. Red when an unset runtime, one
  // naming no agent, or a read that fails stops the lookup or the refusal.
  it.each([["unset", async () => undefined], ["codex", async () => "codex"], ["terminal", async () => "terminal"],
    ["human", async () => "human"],
    ["a failed read", async () => { throw new Error("Cannot read the session's launch environment."); }]] as const)(
    "with the seat's runtime %s, watches Codex, and types unwatched to a codex pane with none", async (_name, read) => {
      await readerFrom(npmCodex());
      const npm = adapter("node.exe");
      vi.spyOn(npm, "getSessionEnv").mockImplementation(read);
      await deliver(npm);
      expect(after(scriptArgs(), "-WatchPid")).toBe("7100");
      mocks.observe.mockReset().mockResolvedValue(null);
      mocks.execFile.mockClear();
      const codex = adapter("codex.exe");
      vi.spyOn(codex, "getSessionEnv").mockImplementation(read);
      expect(await deliver(codex)).toEqual({ ok: true, warnings: [expect.stringMatching(/existing Windows path.*couldn't confirm which process read/)] });
      expect(scriptArgs()).not.toContain("-WatchPid");
    });

  // As on main, a pane showing another program (here its shell) needs Codex in the pane's console. Red when that check
  // is dropped.
  it.each([[[4100, 6100, 7100], "7100"], [[4100, 6100], undefined]] as const)("with console members %j, watches %s", async (members, watched) => {
    await readerFrom(npmCodex(), async () => [...members]);
    const result = await deliver(adapter("pwsh.exe"));
    if (watched) expect(after(scriptArgs(), "-WatchPid")).toBe(watched);
    else { expect(result).toBeNull(); expect(mocks.execFile).not.toHaveBeenCalled(); }
  });

  // The reader choice is psmux's own: other callers still get main's deepest Codex.
  it("leaves other callers' choice of Codex process as it was", async () => {
    const { observeCodexPaneProcess } = await actualLineage();
    const tmux = { getPanePid: async () => 4100, getPaneCommand: async () => "node.exe" };
    const rows = npmCodex([row(8100, 7100, "codex.exe", " exec task")]);
    expect((await observeCodexPaneProcess({ target: "%1", tmux, requireArgv: true, listProcesses: async () => rows }))?.process.pid).toBe(8100);
  });

  it("still pastes to a pane that runs something else, bracketed and with nothing to watch", async () => {
    mocks.observe.mockResolvedValue(null);
    await deliver(adapter("cmd.exe"));
    expect(after(scriptArgs(), "-Mode")).toBe("bracketed");
    expect(scriptArgs()).not.toContain("-WatchPid");
  });

  // Codex 0.177.3 read a 61,283-character text (a kernel seat's startup guidance) in 28.3 s, 0.46 ms a character.
  it("gives a long text the time Codex takes to read it, and a short one no more than before", async () => {
    mocks.observe.mockResolvedValue({ panePid: 4100, process: { pid: 7100, startedAt: STARTED }, fingerprint: "f" });
    const limit = async (text: string, psmux = adapter("codex.exe")) => {
      mocks.execFile.mockClear();
      await (psmux as unknown as { sendTextUnchecked: (target: string, text: string, beforeWrite: () => void) => Promise<unknown> })
        .sendTextUnchecked("%1", text, () => {});
      return (mocks.execFile.mock.calls.find(([, args]) => (args as string[]).includes("-PayloadFile"))?.[2] as { timeout: number }).timeout;
    };
    expect(await limit("x".repeat(61_283))).toBeGreaterThan(2 * 28_300);
    expect(await limit("hello")).toBeLessThan(16_000);
    // Only Codex's text is waited on until it's read, watched or not; any other program's is written and left.
    mocks.observe.mockResolvedValue(null);
    expect(await limit("x".repeat(61_283))).toBeGreaterThan(2 * 28_300);
    expect(await limit("x".repeat(61_283), adapter("cmd.exe"))).toBe(15_000);
  });
});
