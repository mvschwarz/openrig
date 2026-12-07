// #888: keep_alive's idle-shell takeover through the real TmuxAdapter, whose executor records each command. A signal counts as
// attempted only once the adapter is past every check, its delivery guard's last one included, and about to run `kill`. A signal
// held back before that, by the shell check or by that last guard, means nothing was sent (pane_not_empty). A `kill` whose
// completion is lost may have reached the shell, so it's never reported as nothing sent.
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { terminatePaneInPlace } from "../src/domain/pane-cutover.js";
import { verifyPaneEmptyShell } from "../src/domain/native-process-lineage.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";

const timing = { pollMs: 1, timeoutMs: 1, sleep: async () => {} };
const shell = { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "bash", command: "-bash", startedAt: "Mon Dec 7 06:00:00 2026" };
const child = { ...shell, pid: 101, ppid: 100, command: "claude", executableName: "claude" };

type Mode = "late-child" | "unreadable" | "after-hup" | "lost-hup-ack" | "empty" | "kill-empty";

async function drive(mode: Mode) {
  let live = false, dead = false, unreadable = false, reads = 0;
  const effects: string[] = [];
  const rows = async () => {
    if (unreadable) throw new Error("process census unavailable");
    return live ? [shell, child] : [shell];
  };
  const exec = vi.fn(async (command: string) => {
    if (!command.startsWith("kill -")) throw new Error(`unexpected command: ${command}`);
    effects.push(command);
    if (command === "kill -HUP 100") {
      if (mode === "empty") dead = true;
      if (mode === "after-hup" || mode === "lost-hup-ack") live = true;
      if (mode === "lost-hup-ack") throw Object.assign(new Error("command completion unavailable after dispatch"), { code: "ETIMEDOUT" });
    } else if (command === "kill -KILL 100") dead = true;
    return "";
  });
  const tmux = new TmuxAdapter(exec);
  vi.spyOn(tmux, "setRemainOnExit").mockResolvedValue({ ok: true });
  vi.spyOn(tmux, "getPanePid").mockImplementation(async () => {
    // The adapter's own pid read, just before the shell check: what appears here must hold every signal back.
    if (++reads === 1) {
      if (mode === "late-child") live = true;
      if (mode === "unreadable") unreadable = true;
    }
    return 100;
  });
  vi.spyOn(tmux, "isPaneDead").mockImplementation(async () => dead);
  const native = vi.spyOn(tmux, "signalPaneRuntime");
  const result = await terminatePaneInPlace(tmux, "%1", timing, "Seat", "%1", {
    runtime: "claude-code", terminal: null,
    onlyIdleShell: (target) => verifyPaneEmptyShell({ target, tmux, listProcesses: rows }),
  });
  expect(native).not.toHaveBeenCalled();
  return { result, effects };
}

describe("#888 the idle-shell takeover at the adapter's signal boundary", () => {
  it.each(["late-child", "unreadable"] as const)("sends nothing when %s shows at the adapter's pid read", async (mode) => {
    const { result, effects } = await drive(mode);
    expect(effects).toEqual([]);
    expect(result).toMatchObject({ ok: false, code: "pane_not_empty" });
  });

  it("a HUP sent, then a child: KILL is held back, and the result doesn't say nothing was stopped", async () => {
    const { result, effects } = await drive("after-hup");
    expect(effects).toEqual(["kill -HUP 100"]);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("KILL wasn't sent") });
    expect(result).not.toHaveProperty("code", "pane_not_empty");
  });

  it("a HUP whose completion is lost may have reached the shell: never reported as nothing sent", async () => {
    const { result, effects } = await drive("lost-hup-ack");
    expect(effects).toEqual(["kill -HUP 100"]);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty("code", "pane_not_empty");
    expect((result as { message: string }).message).not.toContain("nothing was sent");
  });

  it.each(["empty", "kill-empty"] as const)("retires a shell that stays empty (%s)", async (mode) => {
    const { result, effects } = await drive(mode);
    expect(result).toMatchObject({ ok: true });
    expect(effects).toEqual(mode === "empty" ? ["kill -HUP 100"] : ["kill -HUP 100", "kill -KILL 100"]);
  });

  it("the delivery guard's last check refuses the HUP, then a child shows: nothing was sent", async () => {
    let live = false;
    const effects: string[] = [];
    const tmux = new TmuxAdapter(async (command: string) => { effects.push(command); return ""; });
    vi.spyOn(tmux, "setRemainOnExit").mockResolvedValue({ ok: true });
    vi.spyOn(tmux, "getPanePid").mockResolvedValue(100);
    vi.spyOn(tmux, "isPaneDead").mockResolvedValue(false);
    vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: "%1" }] as never);
    // The guard's last check, run just before the write, refuses; by the next observation a child runs in the shell.
    const check = vi.fn(() => { live = true; throw new DeliveryGuardError("guard_target_changed", "occupant changed before write"); });
    tmux.deliveryGuard = { attachInputInspection: () => {}, input: async (_id: string, fn: () => Promise<unknown>) => fn(),
      target: () => ({ nodeId: "node", session: "seat", pane: "%1" }), needsInputCheck: () => false, checkInput: check } as never;
    const result = await terminatePaneInPlace(tmux, "%1", timing, "Seat", "%1", {
      runtime: "claude-code", terminal: null,
      onlyIdleShell: (target) => verifyPaneEmptyShell({ target, tmux, listProcesses: async () => (live ? [shell, child] : [shell]) }),
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(effects).toEqual([]);
    expect(result).toMatchObject({ ok: false, code: "pane_not_empty" });
  });
});
