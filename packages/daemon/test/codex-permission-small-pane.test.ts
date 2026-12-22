// A seat view can tile a Codex seat's window to a couple of rows, which reads blank. A Codex PermissionRequest hook
// fires whether or not a person is asked, so a blank read must not stand in for "a prompt is waiting": the pane is read
// enlarged, then given back.
import { describe, expect, it, vi } from "vitest";
import { makeLivePermissionPromptReader, SessionTransport } from "../src/domain/session-transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const APPROVAL = "  Would you like to run the following command?\n\n  $ touch /tmp/x\n\n› 1. Yes, proceed (y)\n  2. No (esc)\n\n  Press enter to confirm or esc to cancel";
const WORKING = "• Working (3s • esc to interrupt)\n\n› \n\n  test-model · ~/code";

/** One 59x2 window that draws nothing until it's enlarged. */
function tinyWindow(screen: string, opts: { resizeFails?: boolean; readThrows?: boolean; height?: number } = {}) {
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
  Object.assign(transport, { tmuxAdapter: tmux, now: () => new Date(), sleep: async () => {} });
  const reader = makeLivePermissionPromptReader({ tmuxAdapter: tmux as unknown as TmuxAdapter, claudeInTmux: () => true,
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

  it("retries on the pane it first read, though the session has since switched windows", async () => {
    const fixture = tinyWindow(APPROVAL);
    const read = fixture.tmux.capturePaneContent;
    const byName = fixture.tmux.readWindow;
    let switched = false;
    // After the first, blank read the session's current window is another one, showing ordinary work.
    fixture.tmux.capturePaneContent = async (target?: string) => {
      const screen = target !== "%1" && switched ? WORKING : await read();
      switched = true;
      return screen;
    };
    fixture.tmux.capturePaneScreen = fixture.tmux.capturePaneContent;
    expect(await fixture.reader("worker@rig", "codex", { enlarge: true })).toBe(true);
    expect(byName).toHaveBeenCalledWith("%1", expect.anything());
  });

  it("two reads at once both finish and the window ends at its own size", async () => {
    const fixture = tinyWindow(APPROVAL);
    const results = await Promise.all([1, 2].map(() => fixture.reader("worker@rig", "codex", { enlarge: true })));
    expect(results).toContain(true);
    expect(results).not.toContain(false);
    fixture.restored();
  });
});
