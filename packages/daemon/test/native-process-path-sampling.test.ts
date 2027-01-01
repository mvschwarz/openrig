import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { execute, paths, argumentsByPid } = vi.hoisted(() => ({ execute: vi.fn(), paths: vi.fn(), argumentsByPid: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: execute }) }));
vi.mock("../src/domain/native-process-executable.js", () => ({ readNativeExecutablePaths: paths }));
vi.mock("../src/domain/native-process-arguments.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/domain/native-process-arguments.js")>(),
  readNativeProcessArguments: argumentsByPid,
}));
import { listNativeProcessCensus, listNativeProcesses, observeClaudePaneProcess, verifyClaudePaneProcess } from "../src/domain/native-process-lineage.js";
import { restoreProc, serveFakeProc, type FakeProcess } from "./helpers/fake-proc.js";
const row = (pid: number, name: string, command: string): FakeProcess => ({ pid, ppid: 10, pgid: 11, tpgid: 11, name, startedAt: "Sun Oct  4 15:21:03 2026", command });
// The process table's two sources: ps off Linux, /proc on Linux.
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const SOURCES = {
  ps: (rows: FakeProcess[]) => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    execute.mockResolvedValue({ stdout: "HEADER\n" + rows.map((r) => `${r.pid} ${r.ppid} ${r.pgid} ${r.tpgid} ${r.state ?? "S"}+ ${r.name} ${r.startedAt} ${r.command}`).join("\n") });
  },
  "/proc": (rows: FakeProcess[]) => { restoreProc(); serveFakeProc(rows); },
};
beforeEach(() => { vi.resetAllMocks(); argumentsByPid.mockResolvedValue(new Map()); });
afterEach(() => { restoreProc(); Object.defineProperty(process, "platform", platform); });
describe.each(Object.entries(SOURCES))("from %s", (source, serve) => {
  afterEach(() => { if (source === "/proc") expect(execute).not.toHaveBeenCalled(); });
  it("samples npm launcher identity only for parents of foreground Codex processes in the preview census", async () => {
    const name = source === "ps" ? "node" : "MainThread";
    const argv = ["/usr/bin/node", "/opt/my tools/bin/codex.js"];
    serve([
      { ...row(11, name, argv.join(" ")), argv },
      { ...row(12, "codex", "codex"), ppid: 11 },
      row(13, name, "node unrelated.js"),
      { ...row(14, "codex", "codex"), ppid: 13, pgid: 14 },
    ]);
    argumentsByPid.mockResolvedValue(new Map([[11, argv], [12, ["codex"]]]));
    paths.mockResolvedValue(new Map([[11, "/usr/bin/node"]]));
    const { rows } = await listNativeProcessCensus();
    const launcher = rows.find(r => r.pid === 11);
    expect(launcher?.argv).toEqual(argv);
    if (source === "ps") expect(argumentsByPid).toHaveBeenCalledExactlyOnceWith([12, 11]);
    else {
      expect(paths).toHaveBeenCalledExactlyOnceWith([11]);
      expect(launcher?.executablePath).toBe("/usr/bin/node");
      expect(argumentsByPid).not.toHaveBeenCalled();
    }
  });

  it("keeps native helper selection exact with long or structured command tails", async () => {
    const tail = `--label ${"unrelated 'quoted' text ".repeat(500)} --settings {"env": {"note": "claude node"}}`;
    serve([
      row(10, "zsh", "-zsh"),
      row(11, "Chrome", `/Applications/Chrome ${tail} /opt/bin/claude`),
      row(12, "2.1.289", `claude ${tail}`),
      row(13, "node", `/opt/bin/node --title=worker /opt/@anthropic-ai/claude-code/cli.mjs ${tail}`),
      row(14, "claude", `"/opt/bin/claude" ${tail}`),
      row(15, "node", '/opt/bin/node --settings {"env": {"note": "/opt/bin/claude"}}'),
      row(16, "claude", '{"name": "claude"} --resume token'),
    ]);
    paths.mockResolvedValue(new Map([[12, "/x/.local/share/claude/versions/2.1.289"]]));
    const rows = await listNativeProcesses();
    expect(rows).toHaveLength(7);
    expect(rows.find(r => r.pid === 11)?.command).toContain(tail);
    expect(paths).toHaveBeenCalledExactlyOnceWith([12]);
    if (source === "ps") expect(argumentsByPid).toHaveBeenCalledExactlyOnceWith([12, 13, 14]);
    else expect(argumentsByPid).not.toHaveBeenCalled();
  });
  it("batches executable-path reads only for unresolved version-named Claude candidates", async () => {
    const healthy = [row(10, "zsh", "-zsh"), row(11, "claude", "claude"), row(12, "codex", "codex"), row(13, "2.1.289", "/x/.local/share/claude/versions/2.1.289"), row(14, "2.1.289", "unrelated")];
    serve(healthy);
    expect(await listNativeProcesses()).toHaveLength(5);
    expect(paths).not.toHaveBeenCalled();
    const unresolved = [row(15, "2.1.289", "claude --resume token"), row(16, "2.1.288", "/bin/claude")];
    serve([...healthy, ...unresolved]);
    paths.mockResolvedValue(new Map([[15, "/x/.local/share/claude/versions/2.1.289"]]));
    const rows = await listNativeProcesses();
    expect(paths).toHaveBeenCalledExactlyOnceWith([15, 16]);
    expect(rows.find(r => r.pid === 15)?.executablePath).toBe("/x/.local/share/claude/versions/2.1.289");
    expect(rows.find(r => r.pid === 16)?.executablePath).toBeUndefined();
  });
  it("reads the OS path of a script launch's Claude only on request, and only for foreground path-named rows", async () => {
    // What a #! wrapper that exec's the install leaves: the OS name and argv[0]'s basename are both `claude`.
    const installed = "/x/installs/claude/2.1.302/claude";
    serve([row(10, "zsh", "-zsh"), row(30, "claude", `${installed} --resume token`), row(31, "claude", "claude --resume token"),
      { ...row(32, "claude", `${installed} --resume other`), pgid: 99 }, row(33, "claude", "ugrep -G --hidden")]);
    paths.mockResolvedValue(new Map([[30, installed]]));
    // The ordinary lister needs no executable-path read for this already identified native binary.
    expect((await listNativeProcesses()).find(r => r.pid === 30)?.executablePath).toBeUndefined();
    expect(paths).not.toHaveBeenCalled();
    const rows = await listNativeProcesses({ claudeLaunchPaths: true });
    expect(paths).toHaveBeenCalledExactlyOnceWith([30]);
    expect(rows.find(r => r.pid === 30)?.executablePath).toBe(installed);
    expect(rows.find(r => r.pid === 31)?.executablePath).toBeUndefined();
  });
  // #2341: a launch that froze a native file is proved by argv[0] when argv[0] is that file, as before; only a Claude
  // spelling argv[0] another way (the installer's symlink) needs the OS path. The path helper can time out (on macOS
  // it starts a subprocess), so an exact launch must not depend on it.
  const token = "00000000-0000-4000-8000-000000002371";
  const observation = (frozen: string) => ({ target: "%1", tmux: { getPanePid: async () => 10 }, expectedToken: token,
    selectedExecutable: frozen, scriptLaunch: false });
  it("proves an exact launch without the OS path, so a helper that times out and then recovers keeps it admitted", async () => {
    const native = "/opt/native/bin/claude";
    serve([row(10, "zsh", "-zsh"), row(11, "claude", `${native} --session-id ${token}`)]);
    // The first helper times out (no witness), and every later one succeeds.
    paths.mockResolvedValueOnce(new Map()).mockResolvedValue(new Map([[11, native]]));
    const pinned = await observeClaudePaneProcess(observation(native));
    expect(pinned?.process.pid).toBe(11);
    expect((await verifyClaudePaneProcess(observation(native)))?.fingerprint).toBe(pinned?.fingerprint);
    expect(paths).not.toHaveBeenCalled();
  });
  it("still reads the OS path of a Claude spelled through the installer's symlink when a launch froze a file", async () => {
    const installed = "/x/.local/share/claude/versions/2.1.316";
    serve([row(10, "zsh", "-zsh"), row(11, "claude", `/x/.local/bin/claude --session-id ${token}`)]);
    paths.mockResolvedValue(new Map([[11, installed]]));
    expect((await verifyClaudePaneProcess(observation(installed)))?.process.executablePath).toBe(installed);
    expect(paths).toHaveBeenCalledWith([11]);
  });
  it("reads the OS path for a Nix-wrapped Claude whose ucomm is the truncated `.claude-unwrapped`", async () => {
    serve([row(20, ".claude-unwrapp", "claude --session-id token"), row(21, ".claude-wrapped", "/nix/store/x-claude-code-2.1.280/bin/claude"),
      row(22, ".claude-unwrapp", "ugrep -G --hidden"), row(23, ".node-unwrapped", "claude")]);
    paths.mockResolvedValue(new Map([[20, "/nix/store/x-claude-code-2.1.280/bin/.claude-unwrapped"]]));
    const rows = await listNativeProcesses();
    expect(paths).toHaveBeenCalledExactlyOnceWith([20, 21]);
    expect(rows.find(r => r.pid === 20)?.executablePath).toBe("/nix/store/x-claude-code-2.1.280/bin/.claude-unwrapped");
  });
});
