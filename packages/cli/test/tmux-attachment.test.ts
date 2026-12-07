import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachTmux, exactSessionTarget, readTmuxServerArgs } from "../src/tmux-attachment.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("tmux attachment", () => {
  it.each([false, true])("passes the exact server and session as argv and clears nesting markers (read-only=%s)", async readOnly => {
    vi.stubEnv("TMUX", "/other/server,7,0");
    vi.stubEnv("TMUX_PANE", "%1");
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
    const result = attachTmux({ session: "-seat ' quoted", serverArgs: ["-S", "/private/instance socket"], readOnly });
    const [file, args, options] = vi.mocked(spawn).mock.calls[0]!;
    expect(file).toBe(process.platform === "win32" ? "tmux" : "/bin/sh");
    expect(process.platform === "win32" ? args : args!.slice(2)).toEqual([
      ...(process.platform === "win32" ? [] : ["tmux"]),
      "-S", "/private/instance socket", "attach-session", ...(readOnly ? ["-r"] : []), "-t", "=-seat ' quoted:",
    ]);
    expect(options!.stdio).toBe("inherit");
    const env = vi.mocked(spawn).mock.calls[0]![2]!.env!;
    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
    expect(process.env.TMUX).toBe("/other/server,7,0");
    child.emit("exit", 3);
    await expect(result).resolves.toBe(3);
  });

  it("surfaces spawn failures and signal exits", async () => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
    const failed = attachTmux({ session: "seat", serverArgs: [] });
    const assertion = expect(failed).rejects.toThrow("tmux unavailable");
    child.emit("error", new Error("tmux unavailable"));
    await assertion;
    const signaled = attachTmux({ session: "seat", serverArgs: [] });
    child.emit("exit", null);
    await expect(signaled).resolves.toBe(1);
  });

  it("attaches to a dotted session by `=name:`, which tmux 3.7a and later read as that session, not session `a`", async () => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
    const result = attachTmux({ session: "a.b@c", serverArgs: [] });
    const args = vi.mocked(spawn).mock.calls[0]![1]!;
    expect(args.slice(args.indexOf("-t"), args.indexOf("-t") + 2)).toEqual(["-t", "=a.b@c:"]);
    child.emit("exit", 0);
    await expect(result).resolves.toBe(0);
    expect(exactSessionTarget("a.b@c")).toBe("=a.b@c:");
    expect(exactSessionTarget("dev-impl@my-rig")).toBe("=dev-impl@my-rig:");
  });

  it.each([null, ["-S"], ["-S", ""], ["-S", "bad\0socket"], ["-L", 7], ["-S", "socket", "kill-server"]])(
    "rejects malformed server metadata: %j", value => {
      expect(() => readTmuxServerArgs(value)).toThrow("invalid tmux server options");
      expect(spawn).not.toHaveBeenCalled();
    },
  );
});
