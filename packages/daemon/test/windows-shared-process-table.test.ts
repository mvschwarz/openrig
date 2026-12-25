import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { windowsCensusArgs } from "../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";
import { observeClaudeDelivery, observeCodexPaneProcess, verifyClaudePaneRuntime } from "../src/domain/native-process-lineage.js";
import { readProcessTable } from "../src/domain/process-table.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";
import { parseWindowsProcesses, readWindowsProcessesStrict } from "../src/domain/windows-process-table.js";

describe("Windows census failure diagnostics", () => {
  it("identifies a killed timed-out subprocess while retaining the original error", async () => {
    const failure = Object.assign(new Error("Command failed: encoded command"), { killed: true, code: null, signal: "SIGTERM" });
    await expect(readWindowsProcessesStrict((async () => { throw failure; }) as never))
      .rejects.toThrow("Windows process census timed out after 5000ms");
    expect(failure.killed).toBe(true);
  });
  it("preserves other subprocess failures without calling them timeouts", async () => {
    const failure = Object.assign(new Error("access denied"), { killed: false, code: 1, signal: null });
    await expect(readWindowsProcessesStrict((async () => { throw failure; }) as never)).rejects.toBe(failure);
    expect(failure.message).toBe("access denied");
  });
});

describe("processes that ended during the Windows census", () => {
  const pane = { ProcessId: 10, ParentProcessId: 1, Name: "powershell.exe", ExecutablePath: "C:\\ps\\powershell.exe", CommandLine: "C:\\ps\\powershell.exe", StartedAt: "2026-12-18T21:00:00.0000000Z", Ended: false };
  const claude = { ProcessId: 11, ParentProcessId: 10, Name: "claude.exe", ExecutablePath: "C:\\bin\\claude.exe", CommandLine: '"C:\\bin\\claude.exe"', StartedAt: "2026-12-18T21:00:01.0000000Z", Ended: false };
  const tool = { ProcessId: 12, ParentProcessId: 11, Name: "bash.exe", ExecutablePath: null, CommandLine: null, StartedAt: "2026-12-18T21:00:02.0000000Z", Ended: true };
  const later = "2026-12-18T21:00:03.0000000Z";
  const census = (...rows: object[]) => parseWindowsProcesses(JSON.stringify(rows));
  const identified = async (...rows: object[]) => (await verifyClaudePaneRuntime({ target: "%1", tmux: { getPanePid: async () => 10 },
    listProcesses: () => census(...rows) }))?.process.pid ?? null;

  it("an ended tool doesn't hide the Claude that ran it, also below an ended shell", async () => {
    expect(await identified(pane, claude, tool)).toBe(11);
    expect(await identified(pane, claude, tool, { ...tool, ProcessId: 13, ParentProcessId: 12, Name: "node.exe", StartedAt: later })).toBe(11);
  });
  it("an ended tool doesn't hide a Claude that is the pane's own process", async () => {
    const root = { ...claude, ProcessId: 10, ParentProcessId: 1 };
    expect(await identified(root, { ...tool, ParentProcessId: 10 })).toBe(10);
  });
  const codex = { ...claude, Name: "codex.exe", ExecutablePath: "C:\\bin\\codex.exe", CommandLine: "C:\\bin\\codex.exe" };
  const codexSeen = async (...rows: object[]) => (await observeCodexPaneProcess({ target: "%1",
    tmux: { getPanePid: async () => 10, getPaneCommand: async () => "codex" }, listProcesses: () => census(...rows) }))?.process.pid ?? null;
  it("an ended Claude helper doesn't hide the Codex that ran it", async () => {
    expect(await codexSeen(pane, codex, { ...tool, Name: "claude.exe" })).toBe(11);
  });
  it("still refuses when a codex.exe below the Codex found has ended", async () => {
    expect(await codexSeen(pane, codex, { ...tool, Name: "codex.exe" })).toBeNull();
  });
  it("still refuses an ended process below Claude whose name couldn't be read", async () => {
    expect(await identified(pane, claude, { ...tool, Name: null })).toBeNull();
    expect(await identified(pane, claude, { ...tool, Name: "" })).toBeNull();
  });
  it("still refuses a live process that can't be read, also under one that ended", async () => {
    expect(await identified(pane, claude, { ...tool, Ended: false })).toBeNull();
    expect(await identified(pane, claude, tool, { ...tool, ProcessId: 13, ParentProcessId: 12, Ended: false })).toBeNull();
  });
  it.each(["claude.exe", "node.exe", "bash.exe"])("still refuses a Claude beside an ended %s", async Name => {
    expect(await identified(pane, { ...tool, Name, ParentProcessId: 10 }, { ...claude, StartedAt: later })).toBeNull();
  });
  it("still refuses when a claude.exe below the Claude found has ended", async () => {
    expect(await identified(pane, claude, { ...tool, Name: "claude.exe" })).toBeNull();
  });
  it("still refuses a second Claude behind an ended tool without a start time", async () => {
    const second = { ...claude, ProcessId: 13, ParentProcessId: 12, StartedAt: later };
    expect(await identified(pane, claude, { ...tool, StartedAt: null }, second)).toBeNull();
  });
  it("still refuses when a live process names an ended tool as its parent but started before it", async () => {
    // Windows gave the tool the PID of that process's exited parent, so the walk can't place it.
    const earlier = "2026-12-18T21:00:01.5000000Z";
    expect(await identified(pane, claude, tool, { ...claude, ProcessId: 13, ParentProcessId: 12, StartedAt: earlier })).toBeNull();
    expect(await identified(pane, claude, tool, { ...pane, ProcessId: 13, ParentProcessId: 12, StartedAt: earlier },
      { ...claude, ProcessId: 14, ParentProcessId: 13, StartedAt: "2026-12-18T21:00:01.6000000Z" })).toBeNull();
    expect(await codexSeen(pane, codex, { ...tool, Name: "claude.exe" }, { ...codex, ProcessId: 13, ParentProcessId: 12, StartedAt: earlier })).toBeNull();
    // One started after the tool, or at the same time, is the tool's own child and is judged as before.
    for (const StartedAt of [later, tool.StartedAt]) {
      expect(await identified(pane, claude, tool, { ...pane, ProcessId: 13, ParentProcessId: 12, Name: "node.exe", StartedAt })).toBe(11);
    }
  });
  it("still refuses an ended tool whose parent started after it", async () => {
    // The tool's parent exited and a helper of the Claude found took its PID: the Claude below the tool is another's.
    const helper = { ...pane, ProcessId: 20, ParentProcessId: 11, Name: "node.exe", StartedAt: later };
    const below = { ...claude, ProcessId: 31, ParentProcessId: 30, StartedAt: "2026-12-18T21:00:02.5000000Z" };
    expect(await identified(pane, claude, helper, { ...tool, ProcessId: 30, ParentProcessId: 20 }, below)).toBeNull();
    // Also higher up: a live shell between the tool and the reused PID.
    expect(await identified(pane, claude, helper, { ...pane, ProcessId: 25, ParentProcessId: 20, Name: "cmd.exe", StartedAt: "2026-12-18T21:00:01.5000000Z" },
      { ...tool, ProcessId: 30, ParentProcessId: 25 }, below)).toBeNull();
    expect(await codexSeen(pane, codex, helper, { ...tool, ProcessId: 30, ParentProcessId: 20, Name: "claude.exe" },
      { ...codex, ProcessId: 31, ParentProcessId: 30, StartedAt: below.StartedAt })).toBeNull();
    // A helper started before the tool, or at the same time, is its parent, as before.
    for (const StartedAt of ["2026-12-18T21:00:01.5000000Z", tool.StartedAt]) {
      expect(await identified(pane, claude, { ...helper, StartedAt }, { ...tool, ProcessId: 30, ParentProcessId: 20 })).toBe(11);
    }
  });
  it("still refuses delivery when a readable Claude ended and another took the pane", async () => {
    const old = { ...claude, CommandLine: claude.CommandLine + " --session-id old", Ended: true };
    const next = { ...claude, ProcessId: 13, CommandLine: claude.CommandLine + " --session-id next", StartedAt: later };
    const samples = [census(pane, old, next), census(pane, next)];
    const result = await observeClaudeDelivery({ target: "%1", tmux: { getPanePid: async () => 10 },
      expectedToken: "old", listProcesses: () => samples.shift()! }, { consoleProcesses: async () => [10, 13] });
    expect(result.state).toBe("conflict");
  });
});

describe.skipIf(process.platform !== "win32")("shared process table on Windows", () => {
  it("marks an unreadable process as ended only when its PID is gone", () => {
    const gone = 3; // Stand-in for a PID missing from the live list.
    // The real listing script, with only the CIM response replaced.
    const script = Buffer.from(windowsCensusArgs().at(-1)!, "base64").toString("utf16le");
    const answer = `function Get-CimInstance { [CmdletBinding()] param($ClassName) foreach ($id in ${gone}, ${process.pid}) {
      [pscustomobject]@{ ProcessId = $id; ParentProcessId = 1; Name = 'tool.exe'; ExecutablePath = $null; CommandLine = $null; CreationDate = [datetime]'2026-12-18' } }
      [pscustomobject]@{ ProcessId = 7; ParentProcessId = 1; Name = 'claude.exe'; ExecutablePath = 'C:\\claude.exe'; CommandLine = 'C:\\claude.exe'; CreationDate = [datetime]'2026-12-18' } }`;
    const output = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(`${answer}\n${script}`, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true });
    expect(parseWindowsProcesses(output).map(row => [row.pid, row.identityReadable, row.ended])).toEqual([
      [gone, false, true], [process.pid, false, undefined], [7, undefined, undefined]]);
  }, 20_000);
  it("serves reconciliation and resume metadata from the native census without invented foreground groups", async () => {
    const [first, same] = await Promise.all([readProcessTable(), readProcessTable()]);
    expect(first).toBe(same);
    const own = first.find(row => row.pid === process.pid);
    expect(own?.platform).toBe("win32");
    expect(own?.ppid).toBe(process.ppid);
    expect(Date.parse(own!.startedAt)).toBeLessThanOrEqual(Date.now());
    expect(own?.pgid).toBeUndefined();
    expect(own?.tpgid).toBeUndefined();
    expect((await readProcessTable()).find(row => row.pid === process.pid)?.startedAt).toBe(own!.startedAt);
  }, 20_000);
  it("rejects a non-census response instead of turning it into an empty success", () => {
    expect(() => parseWindowsProcesses('{}')).toThrow("not an array");
    expect(() => parseWindowsProcesses('not json')).toThrow();
  });
});
