import { describe, expect, it, vi } from "vitest";
import { terminatePaneInPlace } from "../src/domain/pane-cutover.js";
import { verifyPaneEmptyShell, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { codexTwoRowComposer } from "./fixtures/codex-two-row-composer.js";
import { Pane, T, bash, claude, claudePane, codexPane, codexTwoRowComposerAt, init, timing } from "./fixtures/runtime-exit-pane.js";

// #3901: an in-place cutover lets the occupant exit through its own shutdown, read from the process table, and only
// then retires the pane. These cells use only pane-cutover.ts, as it was before #3901 too.

describe("terminatePaneInPlace with the occupant's own exit (#3901)", () => {
  it("TERMs Claude Code itself, not the pane's shell, and reports graceful when it exits on it", async () => {
    const pane = claudePane();
    const tmux = pane.tmux();
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "node-1", { runtime: "claude-code", listProcesses: pane.list });
    expect(tmux.signalPaneRuntime).toHaveBeenCalledWith("node-1", 200, "TERM", expect.any(Function), undefined, undefined);
    expect(result).toMatchObject({ ok: true, path: "graceful", detail: expect.stringMatching(/^Claude Code exited on TERM in \d+\.\d s\.$/) });
    // The pane is held first, the agent gets TERM, then the shell left at its prompt is ended with HUP. The shell never
    // gets the TERM it would ignore, and nothing is killed.
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "root HUP"]);
  });

  it("doesn't take the pane's death as the agent's exit: a shell that dies under a still-running agent is reported forced and unverified", async () => {
    const pane = claudePane();
    pane.runtimeIgnores.add("TERM");
    // After TERM, the pane's shell dies (the pane reads dead) while the agent keeps running, reparented out of the pane.
    pane.beforeRuntimeEffect = () => {
      if (!pane.effects.includes("TERM 200")) return;
      pane.dead = true;
      pane.rows = [init, { ...claude(), ppid: 1 }];
    };
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    // Before #3901 a dead pane read as a graceful exit. The agent can no longer be shown to be the pane's, so KILL is
    // withheld. That isn't proof it is still running either: the pane-level stop goes on, and the report is forced, with
    // the agent's end unverified.
    expect(result).toMatchObject({ ok: true, path: "forced",
      detail: "Claude Code didn't exit within 0.0 s of TERM, and KILL wasn't sent (changed), so its end wasn't verified. The pane's process exited on TERM." });
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "refused KILL 200", "root TERM"]);
  });

  it("an exit that can't be checked after TERM (the process table unreadable) goes on through the pane-level stop, reported forced", async () => {
    const pane = claudePane();
    const rows = pane.list.getMockImplementation()!;
    pane.list.mockImplementation(async () => { if (pane.effects.includes("TERM 200")) throw new Error("table unreadable"); return rows(); });
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toEqual({ ok: true, path: "forced", detail: "Claude Code was sent TERM, but its exit couldn't be checked: the process table couldn't be "
      + "read, and KILL wasn't sent (changed). The pane's process didn't exit within 0.0 s of TERM and was killed." });
    // The shell ignores the pane-level TERM; KILL ends it.
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "refused KILL 200", "root TERM", "root KILL"]);
  });

  it("a pane that is another server's by the time of the agent's TERM is left alone: no signal, no pane stop", async () => {
    const pane = claudePane();
    // The terminal is read when the cutover starts; the server is replaced before the TERM, reusing the pane id.
    pane.beforeRuntimeEffect = () => { pane.server = { pid: "4001", start: "1764061290" }; };
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: false, code: "guard_target_changed", message: expect.stringMatching(/no longer in the tmux session and server it was first read in/) });
    expect(pane.effects).toEqual(["remain-on-exit", "refused TERM 200"]);
  });

  // Root's narrowing: a terminal read that comes back unreadable after a good one is unknown, never a change.
  it("a terminal unreadable after a good read: the agent isn't signalled, and the pane-level TERM and KILL go, reported forced", async () => {
    const pane = claudePane();
    pane.beforeRuntimeEffect = () => { pane.server = null; };
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toEqual({ ok: true, path: "forced", detail: "Claude Code wasn't signalled: its terminal (tmux session and server) couldn't be "
      + "read just before it. The pane's process didn't exit within 0.0 s of TERM and was killed." });
    expect(pane.effects).toEqual(["remain-on-exit", "refused TERM 200", "root TERM", "root KILL"]);
  });

  it("a terminal unreadable by the time the shell is retired: the HUP still goes", async () => {
    const pane = claudePane();
    const tmux = pane.tmux();
    (tmux.isPaneDead as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      if (pane.effects.includes("TERM 200")) pane.server = null;
      return pane.dead;
    });
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "graceful", detail: expect.stringMatching(/^Claude Code exited on TERM in /) });
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "root HUP"]);
  });

  it("a pane that is another server's by the time of the shell's HUP is left alone", async () => {
    const pane = claudePane();
    const tmux = pane.tmux();
    (tmux.isPaneDead as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      // Claude has exited; the server is replaced before the shell is retired.
      if (pane.effects.includes("TERM 200")) pane.server = { pid: "4001", start: "1764061290" };
      return pane.dead;
    });
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: false, code: "guard_target_changed" });
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "refused root HUP"]);
  });

  it("an unresponsive agent is killed at the end of the window, reported forced, and the wait stays bounded", async () => {
    const pane = claudePane();
    pane.runtimeIgnores.add("TERM");
    const sleep = vi.fn(async () => {});
    const result = await terminatePaneInPlace(pane.tmux(), "%1", { pollMs: 100, timeoutMs: 3_000, sleep }, "Retiree", "%1",
      { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "forced", detail: "Claude Code didn't exit within 3.0 s of TERM and was killed." });
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "KILL 200", "root HUP"]);
    // One window of polls for TERM; the KILL ended it on the first read after.
    expect(sleep.mock.calls.length).toBe(30);
  });

  it("a runtime that already exited (a bare shell) is no agent: nothing is signalled but the shell's HUP, and nothing was forced", async () => {
    const pane = new Pane([bash(100)]);
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toEqual({ ok: true, path: "graceful", detail: "No Claude Code was running in the pane, only its shell." });
    expect(pane.effects).toEqual(["remain-on-exit", "root HUP"]);
  });

  it("an agent the shell holds in the background (stopped) isn't read as no agent: the pane is stopped as before, reported forced", async () => {
    const stopped = { ...claude(), tpgid: 100 };
    const pane = new Pane([bash(100), stopped]);
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "forced", detail: expect.stringMatching(/^Claude Code couldn't be identified in the pane/) });
    expect(pane.effects).toEqual(["remain-on-exit", "root TERM", "root KILL"]);
  });

  it("a pane whose root is the agent itself (no shell): its exit is the pane's, so no HUP follows", async () => {
    const direct = { ...claude(), ppid: 1, pgid: 200, tpgid: 200 };
    const pane = new Pane([direct], 200);
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "graceful" });
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 200"]);
  });

  it("a runtime without its own exit keeps the pane-level TERM then KILL", async () => {
    const pane = new Pane([bash(100)]);
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "pi", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "forced", detail: "The pane's process didn't exit within 0.0 s of TERM and was killed." });
    expect(pane.effects).toEqual(["remain-on-exit", "root TERM", "root KILL"]);
  });
});

describe("Codex's own exit: /exit, never over a draft or into a prompt (#3901)", () => {
  it("types /exit as keys into an empty box, presses Enter once it reads back alone, and reports graceful", async () => {
    const pane = codexPane();
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "node-1", { runtime: "codex", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "graceful", detail: expect.stringMatching(/^Codex exited through \/exit in \d+\.\d s\.$/) });
    expect(pane.effects).toEqual(["remain-on-exit", "type /exit (keys)", "keys Enter", "root HUP"]);
  });

  it.each([
    ["a person's draft", codexTwoRowComposer("a real draft"), "its input box held text"],
    ["an open prompt", codexTwoRowComposer("1. Approve action"), "its input box couldn't be read"],
    ["an unreadable screen", null, "its input box couldn't be read"],
  ])("with %s, nothing is typed; Codex is ended with TERM, reported forced", async (_case, composer, why) => {
    const pane = codexPane();
    pane.composer = composer;
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "codex", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "forced", detail: `Codex was ended with TERM, which doesn't run its own shutdown, because /exit couldn't be used: ${why}.` });
    expect(pane.effects).toEqual(["remain-on-exit", "TERM 300", "root HUP"]);
  });

  it("doesn't press Enter when the box reads back with other text (a person typing at the same time)", async () => {
    const pane = codexPane();
    pane.afterTyping = () => codexTwoRowComposerAt("hello/exit");
    const result = await terminatePaneInPlace(pane.tmux(), "%1", timing, "Retiree", "%1", { runtime: "codex", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "forced", detail: expect.stringMatching(/the typed \/exit wasn't read back alone in its input box, so Enter wasn't sent/) });
    expect(pane.effects).toEqual(["remain-on-exit", "type /exit (keys)", "TERM 300", "root HUP"]);
  });

  it("a Codex that doesn't exit after /exit is killed at the end of the window and reported forced", async () => {
    const pane = codexPane();
    const tmux = pane.tmux();
    (tmux.sendKeys as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, keys: string[]) => { pane.effects.push(`keys ${keys.join(" ")}`); return { ok: true }; });
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "%1", { runtime: "codex", listProcesses: pane.list });
    expect(result).toMatchObject({ ok: true, path: "forced", detail: "Codex didn't exit within 0.0 s of /exit and was killed." });
    expect(pane.effects).toEqual(["remain-on-exit", "type /exit (keys)", "keys Enter", "KILL 300", "root HUP"]);
  });
});

// #888: keep_alive's takeover of a pane whose agent already exited into its shell. Its condition (nothing but that idle
// shell) is read inside each signal's own check, just before the kill, so a child started while the pane is being held
// is never signalled: not as an agent through its own exit, and not through the pane-level stop.
describe("terminatePaneInPlace for a pane that holds only its idle shell (#888)", () => {
  const vim: NativeProcessRow = { pid: 210, ppid: 100, pgid: 210, tpgid: 210, command: "vim notes.md", executableName: "vim", startedAt: T("09") };
  function idleShellPane(startsWhileHeld?: NativeProcessRow[]) {
    const pane = new Pane([bash(100)]);
    const tmux = pane.tmux();
    if (startsWhileHeld) {
      (tmux.setRemainOnExit as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        pane.effects.push("remain-on-exit");
        pane.rows = [init, ...startsWhileHeld];
        return { ok: true };
      });
    }
    const onlyIdleShell = (target: string) => verifyPaneEmptyShell({ target, tmux, listProcesses: pane.list });
    return { pane, tmux, onlyIdleShell };
  }

  it("ends the idle shell with HUP alone, reported graceful", async () => {
    const { pane, tmux, onlyIdleShell } = idleShellPane();
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list, onlyIdleShell });
    expect(result).toEqual({ ok: true, path: "graceful", detail: "No agent was running in the pane, only its idle shell, which was ended." });
    expect(pane.effects).toEqual(["remain-on-exit", "root HUP"]);
  });

  it.each([
    ["an agent", [bash(200), claude()]],
    ["another program", [bash(210), vim]],
  ])("sends nothing when %s starts in the pane while it's being held, after the last check before that", async (_case, rows) => {
    const { pane, tmux, onlyIdleShell } = idleShellPane(rows);
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list, onlyIdleShell });
    expect(result).toEqual({ ok: false, code: "pane_not_empty",
      message: "Retiree in pane \"%1\" was left alone: it couldn't be confirmed to hold only its idle shell (something runs there, or it couldn't be read), so nothing was sent to it." });
    expect(pane.effects).toEqual(["remain-on-exit", "refused root HUP"]);
  });

  // A HUP whose check held was attempted: its failure can't show that it never reached the shell. So when the KILL after it is
  // held back, the result is an ordinary failure saying a HUP may have been sent, never "nothing was sent" (pane_not_empty).
  it("a HUP attempted with an unconfirmed outcome, then a KILL held back, isn't reported as nothing sent", async () => {
    const { pane, tmux, onlyIdleShell } = idleShellPane();
    (tmux.signalPaneProcess as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, signal: string, check?: (pane: string) => Promise<boolean>,
      onAttempt?: () => void) => {
      if (check && await check("%1")) { pane.effects.push(`refused root ${signal}`); return { ok: false, code: "guard_target_changed", message: "held back" }; }
      // The kill was attempted and failed without confirming it, and a program starts in the shell, which is still there.
      onAttempt?.();
      pane.effects.push(`root ${signal} (unconfirmed)`);
      pane.rows = [init, bash(210), vim];
      return { ok: false, code: "unknown", message: "kill: no answer" };
    });
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Retiree", "%1", { runtime: "claude-code", listProcesses: pane.list, onlyIdleShell });
    expect(result).toEqual({ ok: false,
      message: "Retiree in pane \"%1\": its shell may have been sent HUP and didn't exit, and then the pane couldn't be confirmed to hold only that shell, so KILL wasn't sent." });
    expect(pane.effects).toEqual(["remain-on-exit", "root HUP (unconfirmed)", "refused root KILL"]);
  });
});
