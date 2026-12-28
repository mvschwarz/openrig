// A seat view can tile a Codex seat's window to a couple of rows, which reads blank. A Codex PermissionRequest hook
// fires whether or not a person is asked, so a blank read must not stand in for "a prompt is waiting": the pane is read
// enlarged, then given back.
import { describe, expect, it, vi } from "vitest";
import { makeLivePermissionPromptReader, SessionTransport } from "../src/domain/session-transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const APPROVAL = "  Would you like to run the following command?\n\n  $ touch /tmp/x\n\n› 1. Yes, proceed (y)\n  2. No (esc)\n\n  Press enter to confirm or esc to cancel";
const WORKING = "• Working (3s • esc to interrupt)\n\n› \n\n  test-model · ~/code";

/** One 59x2 window that draws nothing until it's enlarged. */
function tinyWindow(screen: string, opts: { resizeFails?: boolean; readThrows?: boolean; height?: number; boundPane?: string | null; boundSession?: string } = {}) {
  const small = { width: 59, height: opts.height ?? 2 };
  const state = { ...small, own: null as string | null, recorded: "" };
  const read = async () => {
    if (state.height < 24) return "\n\n";
    if (opts.readThrows) throw new Error("capture failed");
    return screen;
  };
  const tmux = {
    hasSession: async () => true,
    readWindow: vi.fn(async () => ({ id: "@2", userOption: state.recorded })),
    listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: state.width, height: state.height, active: true }],
    getWindowLocalOption: async () => state.own,
    setWindowOption: async (_t: string, _o: string, value: string) => { state.recorded = value; return { ok: true as const }; },
    resizeWindow: vi.fn(async (_t: string, width: number, height: number) => {
      if (opts.resizeFails) return { ok: false as const, code: "unavailable", message: "busy" };
      Object.assign(state, { width, height, own: "manual" });
      return { ok: true as const };
    }),
    restoreWindowOption: async (_t: string, option: string, value: string | null) => {
      if (option === "window-size") state.own = value; else state.recorded = value ?? "";
      return { ok: true as const };
    },
    capturePaneScreen: read,
    capturePaneContent: read,
  };
  const transport = Object.create(SessionTransport.prototype) as SessionTransport;
  Object.assign(transport, { tmuxAdapter: tmux, now: () => new Date(), monotonicNow: () => performance.now(), sleep: async () => {} });
  const reader = makeLivePermissionPromptReader({ tmuxAdapter: tmux as unknown as TmuxAdapter, claudeInTmux: () => true,
    binding: () => ({ tmuxSession: opts.boundSession ?? "worker@rig", tmuxPane: opts.boundPane === undefined ? "%1" : opts.boundPane }),
    transport: () => transport });
  const restored = () => expect(state).toEqual({ ...small, own: null, recorded: "" });
  return { tmux, reader, restored };
}

describe("reading a Codex permission prompt in a pane too small to draw", () => {
  it.each([["shows a real prompt", APPROVAL, true], ["shows work and no prompt", WORKING, false]])(
    "enlarges, finds the screen %s, and gives the window back", async (_, screen, expected) => {
      const fixture = tinyWindow(screen);
      expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBe(expected);
      expect(fixture.tmux.resizeWindow.mock.calls.map(([, w, h]) => `${w}x${h}`)).toEqual(["120x40", "59x2"]);
      fixture.restored();
    });

  it("stays unestablished without resizing when no enlarged read is asked for", async () => {
    const fixture = tinyWindow(WORKING);
    expect(await fixture.reader("worker@rig", "codex", { enlarge: false })).toBeNull();
    expect(fixture.tmux.resizeWindow).not.toHaveBeenCalled();
  });

  it.each([["the resize fails", { resizeFails: true }], ["the enlarged capture fails", { readThrows: true }]])(
    "stays unestablished when %s, and leaves the window as it was", async (_, opts) => {
      const fixture = tinyWindow(WORKING, opts);
      expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBeNull();
      fixture.restored();
    });

  it("stays unestablished, without reading or resizing, when the binding names another session", async () => {
    const fixture = tinyWindow(WORKING, { boundSession: "successor@rig", height: 40 });
    const read = vi.spyOn(fixture.tmux, "capturePaneContent");
    expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(fixture.tmux.resizeWindow).not.toHaveBeenCalled();
  });

  // After a tmux server restart an old pane id can belong to another session, whose ordinary screen says nothing here.
  it.each([
    ["doesn't list the bound pane in the session", async () => [{ id: "%7", index: 0, cwd: "/", width: 120, height: 40, active: true }]],
    ["can't list the session's panes", async () => { throw new Error("tmux failed"); }],
  ])("stays unestablished, without reading or resizing, when tmux %s", async (_, listPanes) => {
    const fixture = tinyWindow(WORKING, { height: 40 });
    Object.assign(fixture.tmux, { listPanes });
    const read = vi.spyOn(fixture.tmux, "capturePaneContent");
    expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(fixture.tmux.resizeWindow).not.toHaveBeenCalled();
  });

  // The seat's pane %1 is in window @2; a person has since opened another window, now current, showing an idle prompt.
  const withAnotherWindow = (opts: Parameters<typeof tinyWindow>[1] = {}) => {
    const fixture = tinyWindow(APPROVAL, opts);
    const seatRead = fixture.tmux.capturePaneContent;
    const read = async (target?: string) => target === "%1" ? seatRead() : WORKING;
    const seatPanes = fixture.tmux.listPanes;
    // By session name tmux lists the current window's panes, or with allWindows every pane of the session.
    const current = { id: "%2", index: 0, cwd: "/", width: 59, height: 2, active: true };
    const listPanes = async (target?: string, allWindows?: boolean) => target === "@2" ? seatPanes()
      : allWindows ? [...await seatPanes(), current] : [current];
    Object.assign(fixture.tmux, { capturePaneContent: read, capturePaneScreen: read, listPanes });
    const seatWindow = fixture.tmux.readWindow.getMockImplementation()!;
    fixture.tmux.readWindow.mockImplementation((async (target: string) =>
      target === "%1" || target === "@2" ? seatWindow() : { id: "@3", userOption: "" }) as never);
    return fixture;
  };

  it("reads and enlarges the seat's bound pane, not the session's current window", async () => {
    const fixture = withAnotherWindow();
    expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBe(true);
    expect(fixture.tmux.readWindow).toHaveBeenCalledWith("%1", expect.anything());
    expect(fixture.tmux.resizeWindow.mock.calls.map(([id]) => id)).toEqual(["@2", "@2"]);
  });

  it("never reports no prompt from another window when the bound pane can't be enlarged", async () => {
    const fixture = withAnotherWindow({ resizeFails: true });
    expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBeNull();
  });

  it("stays unestablished, without resizing, when the seat has no recorded pane", async () => {
    const fixture = withAnotherWindow({ boundPane: null });
    expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBeNull();
    expect(fixture.tmux.resizeWindow).not.toHaveBeenCalled();
  });

  it("two reads at once both finish and the window ends at its own size", async () => {
    const fixture = tinyWindow(APPROVAL);
    const results = await Promise.all([1, 2].map(() => fixture.reader("worker@rig", "codex", { enlarge: true })));
    expect(results).toContain(true);
    expect(results).not.toContain(false);
    fixture.restored();
  });
});
