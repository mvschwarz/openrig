import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { TmuxAdapter, defaultTmuxFileOps, escapeTmuxCommandSeparator, isStagedSendScriptPath, tmuxStagingDir } from "../src/adapters/tmux.js";
import type { ExecFn, TmuxResult, TmuxFileOps, ArgvExecFn } from "../src/adapters/tmux.js";
import { DeliveryGuardError, type SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { signalChecked } from "../src/domain/runtime-exit.js";

// These existing tests assert logical tmux commands. Model source-file consumption here;
// tmux-credential-environment tests observe the raw process boundary and real tmux instead.
function adapterFor(exec: ExecFn, files: TmuxFileOps = defaultTmuxFileOps(), argv?: ArgvExecFn): TmuxAdapter {
  const content = new Map<string, string>();
  const adapter = new TmuxAdapter(async command => {
    const file = [...content.keys()].find(p => command.endsWith(p) || command.endsWith("'" + p + "'"));
    return exec(command.includes("source-file ") && file ? "tmux " + content.get(file)!.trimEnd() : command);
  }, { ...files, writeFile: async (p, body, opts) => { await files.writeFile(p, body, opts); content.set(p, body); } }, argv);
  // #3253: the calls pinned here are a daemon's that has already checked its server's bus once (on Linux, a daemon's
  // first launch runs startServer first; tmux-server-systemd-scope.test.ts covers that).
  (adapter as unknown as { sessionBusRestorePending: boolean }).sessionBusRestorePending = false;
  return adapter;
}

const NO_SERVER_ERROR = new Error("no server running on /tmp/tmux-1000/default");

function mockExec(responses: Record<string, { stdout?: string; error?: Error }>): ExecFn {
  return (cmd: string) => {
    for (const [pattern, response] of Object.entries(responses)) {
      if (cmd.includes(pattern)) {
        if (response.error) {
          return Promise.reject(response.error);
        }
        return Promise.resolve(response.stdout ?? "");
      }
    }
    return Promise.resolve("");
  };
}

describe("TmuxAdapter.listSessionClientTerminals", () => {
  it("lists each attached client's terminal and its reported type", async () => {
    const adapter = adapterFor(mockExec({ "list-clients": { stdout: "/dev/ttys011|rex 0.0.1793890641-gaf0c20\n/dev/ttys012|\n" } }));
    expect(await adapter.listSessionClientTerminals("op@kernel")).toEqual([
      { tty: "/dev/ttys011", termtype: "rex 0.0.1793890641-gaf0c20" },
      { tty: "/dev/ttys012", termtype: "" },
    ]);
  });

  it("is empty when the session or the server is gone, so the caller can stop looking", async () => {
    for (const error of [new Error("can't find session: op@kernel"), NO_SERVER_ERROR,
      new Error("error connecting to /private/tmp/tmux-501/x (No such file or directory)")]) {
      expect(await adapterFor(mockExec({ "list-clients": { error } })).listSessionClientTerminals("op@kernel")).toEqual([]);
    }
  });

  it("is null when tmux fails for another reason", async () => {
    const adapter = adapterFor(mockExec({ "list-clients": { error: new Error("command timed out") } }));
    expect(await adapter.listSessionClientTerminals("op@kernel")).toBeNull();
  });
});

describe("TmuxAdapter.lastClientActivity (#3076)", () => {
  const activity = (stdout: string) => adapterFor(mockExec({ "list-clients": { stdout } })).lastClientActivity("op@kernel");

  it("is the latest activity of a writable client, in milliseconds", async () => {
    expect(await activity("0|1790000100\n0|1790000105\n")).toBe(1790000105000);
  });

  it("does not count a read-only client (a viewer tile)", async () => {
    expect(await activity("1|1790000200\n0|1790000100\n")).toBe(1790000100000);
    expect(await activity("1|1790000200\n")).toBeNull();
  });

  it("counts an attach as recent activity: a key in the same second as the attach can't be told apart from it", async () => {
    // tmux would report client_created == client_activity for both an attach alone and an attach plus a key that second.
    expect(await activity("0|1790000300\n")).toBe(1790000300000);
  });

  it("is null with no client", async () => {
    expect(await activity("")).toBeNull();
    expect(await activity("\n")).toBeNull();
  });

  it("throws on a row it can't read, alone or next to a readable one, so the guard holds", async () => {
    for (const stdout of ["0|abc\n", "0|0\n", "0\n", "2|1790000100\n", "0|1790000000|1790000100\n", "0|1790000100\n0|abc\n"]) {
      await expect(activity(stdout)).rejects.toThrow();
    }
  });

  it("throws when tmux can't say", async () => {
    for (const error of [new Error("can't find session: op@kernel"), NO_SERVER_ERROR, new Error("command timed out")]) {
      await expect(adapterFor(mockExec({ "list-clients": { error } })).lastClientActivity("op@kernel")).rejects.toThrow();
    }
  });

  it("asks tmux for the read-only flag and the activity of each client of the session", async () => {
    const commands: string[] = [];
    await adapterFor(async command => { commands.push(command); return ""; }).lastClientActivity("op@kernel");
    expect(commands.some(c => c.includes("list-clients") && c.includes("#{client_readonly}|#{client_activity}"))).toBe(true);
  });
});

describe("TmuxAdapter", () => {
  it("starts only an empty terminal server and reconciles repeated requests", async () => {
    let live = false;
    const exec = vi.fn(async (command: string) => {
      if (command.startsWith("tmux -D")) { live = true; return ""; }
      throw live ? new Error("no current target") : NO_SERVER_ERROR;
    });
    const adapter = new TmuxAdapter(exec);
    expect(await adapter.startServer()).toEqual({ ok: true });
    expect(await adapter.startServer()).toEqual({ ok: true });
    expect(exec.mock.calls.filter(([command]) => command.startsWith("tmux -D"))).toHaveLength(1);
    expect(exec.mock.calls.some(([command]) => command.includes("new-session"))).toBe(false);
  });
  it("does not start a server when socket observation fails with a permission error", async () => {
    const exec = vi.fn(async () => { throw new Error("permission denied"); });
    expect(await new TmuxAdapter(exec).startServer()).toMatchObject({ ok: false, code: "tmux_unavailable" });
    expect(exec).toHaveBeenCalledOnce();
  });
  describe("listSessions", () => {
    it("calls exec with exact tmux list-sessions command and format string", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.listSessions();

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        'tmux list-sessions -F "#{session_name}|#{session_windows}|#{session_created}|#{session_attached}"'
      );
    });

    it("parses output into typed TmuxSession objects", async () => {
      const output = [
        "my-session|1|2026-03-23T01:00:00|1",
        "other-sess|3|2026-03-23T02:00:00|0",
      ].join("\n");

      const adapter = new TmuxAdapter(mockExec({ "list-sessions": { stdout: output } }));
      const sessions = await adapter.listSessions();

      expect(sessions).toHaveLength(2);
      expect(sessions[0]!.name).toBe("my-session");
      expect(sessions[0]!.windows).toBe(1);
      expect(sessions[0]!.attached).toBe(true);
      expect(sessions[1]!.name).toBe("other-sess");
      expect(sessions[1]!.windows).toBe(3);
      expect(sessions[1]!.attached).toBe(false);
    });

    it("returns empty array on 'no server running' error", async () => {
      const adapter = new TmuxAdapter(mockExec({ "list-sessions": { error: NO_SERVER_ERROR } }));
      const sessions = await adapter.listSessions();
      expect(sessions).toEqual([]);
    });
  });

  describe("listWindows", () => {
    it("calls exec with exact tmux list-windows command and format string", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.listWindows("my-session");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        'tmux list-windows -t \'my-session:\' -F "#{window_index}|#{window_name}|#{window_panes}|#{window_active}"'
      );
    });

    it("shell-sensitive session name is quoted in list-windows", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.listWindows("my session's name");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        'tmux list-windows -t \'my session\'\"\'\"\'s name:\' -F "#{window_index}|#{window_name}|#{window_panes}|#{window_active}"'
      );
    });

    it("parses output into typed TmuxWindow objects", async () => {
      const output = [
        "0|main|1|1",
        "1|work|2|0",
      ].join("\n");

      const adapter = new TmuxAdapter(mockExec({ "list-windows": { stdout: output } }));
      const windows = await adapter.listWindows("my-session");

      expect(windows).toHaveLength(2);
      expect(windows[0]!.index).toBe(0);
      expect(windows[0]!.name).toBe("main");
      expect(windows[0]!.panes).toBe(1);
      expect(windows[0]!.active).toBe(true);
      expect(windows[1]!.index).toBe(1);
      expect(windows[1]!.active).toBe(false);
    });

    it("preserves separators inside window names", async () => {
      const adapter = new TmuxAdapter(
        mockExec({ "list-windows": { stdout: "0|foo|bar|3|1" } })
      );

      const windows = await adapter.listWindows("my-session");

      expect(windows).toEqual([{ index: 0, name: "foo|bar", panes: 3, active: true }]);
    });

    it("returns empty array on 'no server running' error", async () => {
      const adapter = new TmuxAdapter(mockExec({ "list-windows": { error: NO_SERVER_ERROR } }));
      const windows = await adapter.listWindows("my-session");
      expect(windows).toEqual([]);
    });
  });

  describe("serverStartTime", () => {
    it("reads the server's start time through the exact session, and null when it can't be read", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("1792810800\n");
      expect(await new TmuxAdapter(exec).serverStartTime("my-session")).toBe(1792810800);
      expect(exec.mock.calls[0]![0]).toBe("tmux display-message -p -t '=my-session:' '#{start_time}'");
      expect(await new TmuxAdapter(mockExec({ "display-message": { error: NO_SERVER_ERROR } })).serverStartTime("my-session")).toBeNull();
      expect(await new TmuxAdapter(mockExec({ "display-message": { stdout: "\n" } })).serverStartTime("my-session")).toBeNull();
    });
  });

  describe("listPanes", () => {
    it("calls exec with exact tmux list-panes command and format string", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.listPanes("my-session:0");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        'tmux list-panes -t \'=my-session:0\' -F "#{pane_id}|#{pane_index}|#{pane_current_path}|#{pane_width}|#{pane_height}|#{pane_active}"'
      );
    });

    it("shell-sensitive target is quoted in list-panes", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.listPanes("my session's:0");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        'tmux list-panes -t \'=my session\'\"\'\"\'s:0\' -F "#{pane_id}|#{pane_index}|#{pane_current_path}|#{pane_width}|#{pane_height}|#{pane_active}"'
      );
    });

    it("parses output into typed TmuxPane objects", async () => {
      const output = [
        "%1|0|/home/user/code|180|40|1",
        "%2|1|/tmp|180|40|0",
      ].join("\n");

      const adapter = new TmuxAdapter(mockExec({ "list-panes": { stdout: output } }));
      const panes = await adapter.listPanes("my-session:0");

      expect(panes).toHaveLength(2);
      expect(panes[0]!.id).toBe("%1");
      expect(panes[0]!.index).toBe(0);
      expect(panes[0]!.cwd).toBe("/home/user/code");
      expect(panes[0]!.active).toBe(true);
      expect(panes[1]!.id).toBe("%2");
      expect(panes[1]!.active).toBe(false);
    });

    it("returns empty array on 'no server running' error", async () => {
      const adapter = new TmuxAdapter(mockExec({ "list-panes": { error: NO_SERVER_ERROR } }));
      const panes = await adapter.listPanes("my-session:0");
      expect(panes).toEqual([]);
    });
  });

  describe("hasSession", () => {
    it("returns true when tmux has-session exits 0", async () => {
      const adapter = new TmuxAdapter(mockExec({ "has-session": { stdout: "" } }));
      expect(await adapter.hasSession("target-session")).toBe(true);
    });

    it("probes the exact session name so tmux cannot prefix-match (issue #423)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      expect(await adapter.hasSession("worker@demo")).toBe(true);

      expect(exec).toHaveBeenCalledOnce();
      // tmux `=name` forces an exact match: with only `worker@demo2`
      // present, `-t worker@demo` would wrongly succeed.
      expect(exec.mock.calls[0]![0]).toContain("=worker@demo");
    });

    it("still reports absent when the exact probe misses", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("can't find session: =worker@demo") },
      }));
      expect(await adapter.hasSession("worker@demo")).toBe(false);
    });

    it("returns false when session not found", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("session not found: missing-session") },
      }));
      expect(await adapter.hasSession("missing-session")).toBe(false);
    });

    it("returns false when can't find session", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("can't find session: old-session") },
      }));
      expect(await adapter.hasSession("old-session")).toBe(false);
    });

    it("returns false on 'no server running' error", async () => {
      const adapter = new TmuxAdapter(mockExec({ "has-session": { error: NO_SERVER_ERROR } }));
      expect(await adapter.hasSession("any-session")).toBe(false);
    });

    it("throws on unexpected probe error (permission denied / socket failure)", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("error connecting to /tmp/tmux-501/default (Permission denied)") },
      }));
      await expect(adapter.hasSession("any-session")).rejects.toThrow("Permission denied");
    });

    it("throws on generic unrecognized exec error", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: Object.assign(new Error("Command failed with exit code 127"), { execStderr: "" }) },
      }));
      await expect(adapter.hasSession("any-session")).rejects.toThrow("exit code 127");
    });

    // L1 cold-start tmux truth repair: post-reboot socket absence must classify
    // as "no session" so the reconciler can detach stale rows without manual fix.
    it("returns false when tmux socket is gone post-reboot (No such file or directory)", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("error connecting to /private/tmp/tmux-501/default (No such file or directory)") },
      }));
      expect(await adapter.hasSession("any-session")).toBe(false);
    });

    it("returns false on Connection refused against a tmux socket path", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("error connecting to /private/tmp/tmux-501/default (Connection refused)") },
      }));
      expect(await adapter.hasSession("any-session")).toBe(false);
    });

    it("rethrows on 'Operation not permitted' (permission must remain fail-closed)", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("error connecting to /private/tmp/tmux-501/default (Operation not permitted)") },
      }));
      await expect(adapter.hasSession("any-session")).rejects.toThrow("Operation not permitted");
    });

    it("rethrows on EACCES (permission must remain fail-closed)", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "has-session": { error: new Error("EACCES: permission denied, /private/tmp/tmux-501/default") },
      }));
      await expect(adapter.hasSession("any-session")).rejects.toThrow("EACCES");
    });
  });

  describe("hasSessionEnv", () => {
    it("distinguishes a usable variable from absent or blank values", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue([
        "OPENRIG_URL=http://127.0.0.1:7433",
        "OPENRIG_ACTIVITY_HOOK_TOKEN=",
        "RIGGED_URL=   ",
        "-RIGGED_ACTIVITY_HOOK_TOKEN",
      ].join("\n"));
      const adapter = new TmuxAdapter(exec);

      expect(await adapter.hasSessionEnv("seat@rig", "OPENRIG_URL")).toBe(true);
      expect(await adapter.hasSessionEnv("seat@rig", "OPENRIG_ACTIVITY_HOOK_TOKEN")).toBe(false);
      expect(await adapter.hasSessionEnv("seat@rig", "RIGGED_URL")).toBe(false);
      expect(await adapter.hasSessionEnv("seat@rig", "RIGGED_ACTIVITY_HOOK_TOKEN")).toBe(false);
      expect(exec).toHaveBeenCalledWith("tmux show-environment -t '=seat@rig:'");
    });

    it("returns unknown when the session environment cannot be inspected", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "show-environment": { error: new Error("can't find session: missing") },
      }));

      expect(await adapter.hasSessionEnv("missing", "OPENRIG_URL")).toBeNull();
    });

    it("reads several names from one listing, with the same reading, returning only the names asked for", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue([
        "OPENRIG_URL=http://127.0.0.1:7433",
        "OPENRIG_ACTIVITY_HOOK_TOKEN=",
        "RIGGED_URL=   ",
        "-RIGGED_ACTIVITY_HOOK_TOKEN",
        "OPENRIG_RUNTIME=",
        "OPENRIG_RUNTIME=claude-code",
        "OPENRIG_URL_EXTRA=yes",
        "SECRET_TOKEN=sk-private-value",
      ].join("\n"));
      const adapter = new TmuxAdapter(exec);
      const names = ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT", "RIGGED_PORT", "OPENRIG_ACTIVITY_HOOK_TOKEN", "RIGGED_ACTIVITY_HOOK_TOKEN", "OPENRIG_RUNTIME", "RIGGED_RUNTIME"];
      const presence = await adapter.hasSessionEnvBatch("seat@rig", names);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledWith("tmux show-environment -t '=seat@rig:'");
      expect(presence).toEqual({ OPENRIG_URL: true, RIGGED_URL: false, OPENRIG_PORT: false, RIGGED_PORT: false,
        OPENRIG_ACTIVITY_HOOK_TOKEN: false, RIGGED_ACTIVITY_HOOK_TOKEN: false, OPENRIG_RUNTIME: true, RIGGED_RUNTIME: false });
      expect(JSON.stringify(presence)).not.toMatch(/sk-private|127\.0\.0\.1|claude-code|SECRET|EXTRA/);
      // Fresh each call: no cache between reads.
      exec.mockResolvedValueOnce("RIGGED_PORT=7433");
      expect(await adapter.hasSessionEnvBatch("seat@rig", ["OPENRIG_URL", "RIGGED_PORT"])).toEqual({ OPENRIG_URL: false, RIGGED_PORT: true });
      expect(exec).toHaveBeenCalledTimes(2);
    });

    it("compares launch variables once and returns differing names without their values", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("MATCH=kept\nNPM_TOKEN=pane-value\nCLAUDE_CONFIG_DIR=/pane\n");
      const adapter = new TmuxAdapter(exec);
      const names = await adapter.differingSessionEnv("seat@rig", { MATCH: "kept", NPM_TOKEN: "synthetic-unrelated-secret-2853", MISSING: "also-private", CLAUDE_CONFIG_DIR: "/running" });
      expect(names).toEqual(["MISSING", "NPM_TOKEN"]);
      expect(JSON.stringify(names)).not.toMatch(/pane-value|synthetic-unrelated-secret|also-private/);
      expect(exec).toHaveBeenCalledTimes(1);
      exec.mockRejectedValueOnce(new Error("private failure"));
      expect(await adapter.differingSessionEnv("seat@rig", { NPM_TOKEN: "private" })).toBeNull();
    });

    it("makes every requested name unknown when the one listing fails, and lets no error text through", async () => {
      const exec = vi.fn<ExecFn>().mockRejectedValue(new Error("can't find session: token=sk-private-value"));
      const presence = await new TmuxAdapter(exec).hasSessionEnvBatch("missing", ["OPENRIG_URL", "OPENRIG_RUNTIME"]);
      expect(presence).toEqual({ OPENRIG_URL: null, OPENRIG_RUNTIME: null });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(presence)).not.toContain("sk-private");
    });
  });

  describe("createSession", () => {
    it("calls exec with exact command (name + cwd, both quoted)", async () => {
      const exec = vi.fn<ExecFn>().mockImplementation(async (cmd) => cmd.startsWith("tmux new-session") ? "%1\n" : ""); // new-session -P prints its pane
      const adapter = adapterFor(exec);

      await adapter.createSession("r01-dev1-impl", "/home/user/code");

      expect(exec.mock.calls.map((c) => c[0]).slice(1)).toEqual(["tmux show-environment -g"]); // clean server: nothing to exclude
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux new-session -d -s 'r01-dev1-impl' -c '/home/user/code' -e 'OPENRIG_TRANSCRIPTS_LINES=' -e 'OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS=' -P -F '#{pane_id}'"
      );
    });

    it("with cwd containing spaces: path is quoted", async () => {
      const exec = vi.fn<ExecFn>().mockImplementation(async (cmd) => cmd.startsWith("tmux new-session") ? "%1\n" : ""); // new-session -P prints its pane
      const adapter = adapterFor(exec);

      await adapter.createSession("r01-dev1-impl", "/home/user/my project/code");

      expect(exec.mock.calls.map((c) => c[0]).slice(1)).toEqual(["tmux show-environment -g"]); // clean server: nothing to exclude
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux new-session -d -s 'r01-dev1-impl' -c '/home/user/my project/code' -e 'OPENRIG_TRANSCRIPTS_LINES=' -e 'OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS=' -P -F '#{pane_id}'"
      );
    });

    it("with shell-sensitive session name: name is quoted", async () => {
      const exec = vi.fn<ExecFn>().mockImplementation(async (cmd) => cmd.startsWith("tmux new-session") ? "%1\n" : ""); // new-session -P prints its pane
      const adapter = adapterFor(exec);

      await adapter.createSession("r01-dev's session", "/tmp");

      expect(exec.mock.calls.map((c) => c[0]).slice(1)).toEqual(["tmux show-environment -g"]); // clean server: nothing to exclude
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux new-session -d -s 'r01-dev'\"'\"'s session' -c '/tmp' -e 'OPENRIG_TRANSCRIPTS_LINES=' -e 'OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS=' -P -F '#{pane_id}'"
      );
    });

    it("without cwd omits -c flag", async () => {
      const exec = vi.fn<ExecFn>().mockImplementation(async (cmd) => cmd.startsWith("tmux new-session") ? "%1\n" : ""); // new-session -P prints its pane
      const adapter = adapterFor(exec);

      await adapter.createSession("r01-dev1-impl");

      expect(exec.mock.calls.map((c) => c[0]).slice(1)).toEqual(["tmux show-environment -g"]); // clean server: nothing to exclude
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux new-session -d -s 'r01-dev1-impl' -e 'OPENRIG_TRANSCRIPTS_LINES=' -e 'OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS=' -P -F '#{pane_id}'"
      );
    });

    it("returns { ok: true } on success", async () => {
      const adapter = adapterFor(mockExec({ "new-session": { stdout: "" } }));
      const result: TmuxResult = await adapter.createSession("r01-dev1-impl");
      expect(result).toEqual({ ok: true });
    });

    it("with env map constructs -e flags for each key=value", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = adapterFor(exec);

      await adapter.createSession("dev-impl@rig", "/tmp", {
        OPENRIG_NODE_ID: "node123",
        OPENRIG_SESSION_NAME: "dev-impl@rig",
      });

      const cmd = exec.mock.calls[0]![0] as string;
      expect(cmd).toContain("-e 'OPENRIG_NODE_ID=node123'");
      expect(cmd).toContain("-e 'OPENRIG_SESSION_NAME=dev-impl@rig'");
      expect(cmd).toContain("-s 'dev-impl@rig'");
      expect(cmd).toContain("-c '/tmp'");
    });

    it("without env still works as before", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = adapterFor(exec);

      await adapter.createSession("r01-test", "/tmp");

      const cmd = exec.mock.calls[0]![0] as string;
      expect(cmd).toContain("-e 'OPENRIG_TRANSCRIPTS_LINES='");
      expect(cmd).toBe("tmux new-session -d -s 'r01-test' -c '/tmp' -e 'OPENRIG_TRANSCRIPTS_LINES=' -e 'OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS=' -P -F '#{pane_id}'");
    });

    it("returns { ok: false, code: 'duplicate_session' } on duplicate", async () => {
      const err = new Error("duplicate session: r01-dev1-impl");
      const adapter = adapterFor(mockExec({ "new-session": { error: err } }));
      const result = await adapter.createSession("r01-dev1-impl");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("duplicate_session");
      }
    });
  });

  describe("sendText", () => {
    it.each([";", "answer;", "answer\\;", "x".repeat(163840)])("preserves unbracketed answer bytes with the legacy executor (%#)", async (text) => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const writeFile = vi.fn(async () => {});
      const unlink = vi.fn(async () => {});
      const adapter = new TmuxAdapter(exec, {
        writeFile, unlink, tmpName: () => "/tmp/text.txt", bufferName: () => "fixture",
      });
      expect(await adapter.sendText("worker@rig", text, undefined, { bracketed: false })).toEqual({ ok: true });
      expect(writeFile).toHaveBeenCalledWith("/tmp/text.txt", text, { mode: 0o600, flag: "wx" });
      expect(exec.mock.calls.map(([cmd]) => cmd)).toEqual([
        "tmux load-buffer -b 'fixture' '/tmp/text.txt'",
        "tmux paste-buffer -t 'worker@rig' -b 'fixture' -d -r",
      ]);
      expect(unlink).toHaveBeenCalledWith("/tmp/text.txt");
    });

    it.each([
      "hello world",
      "echo \"hello\" && $HOME's dir; `literal` $(literal)",
      "---\ntitle: pack\n---",
      "é🙂\n".repeat(752) + "end",
      "x".repeat(8191),
      "x".repeat(8192),
      "x".repeat(8193),
    ])("pastes text without embedding it in shell argv or submitting it (%#)", async (text) => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const writeFile = vi.fn(async () => {});
      const unlink = vi.fn(async () => {});
      const adapter = new TmuxAdapter(exec, {
        writeFile, unlink, tmpName: () => "/tmp/text.txt", bufferName: () => "fixture",
      });
      expect(await adapter.sendText("dev'qa@rig", text)).toEqual({ ok: true });
      expect(writeFile).toHaveBeenCalledWith("/tmp/text.txt", text, { mode: 0o600, flag: "wx" });
      expect(exec.mock.calls.map(([cmd]) => cmd)).toEqual([
        "tmux load-buffer -b 'fixture' '/tmp/text.txt'",
        "tmux paste-buffer -t 'dev'\"'\"'qa@rig' -b 'fixture' -d -r -p",
      ]);
      expect(unlink).toHaveBeenCalledWith("/tmp/text.txt");
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new TmuxAdapter(mockExec({ "paste-buffer": { stdout: "" } }));
      const result: TmuxResult = await adapter.sendText("r01-dev1-impl", "test");
      expect(result).toEqual({ ok: true });
    });

    it("returns { ok: false, code: 'session_not_found' } on missing target", async () => {
      const err = new Error("can't find session: r01-dev1-impl");
      const adapter = new TmuxAdapter(mockExec({ "paste-buffer": { error: err } }));
      const result = await adapter.sendText("r01-dev1-impl", "test");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("session_not_found");
      }
    });
  });

  describe("sendKeys", () => {
    it("calls exec with exact command (target quoted, key names individually quoted)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.sendKeys("r01-dev1-impl", ["C-c", "Enter"]);

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux send-keys -t 'r01-dev1-impl' 'C-c' 'Enter'"
      );
    });

    it("shell-sensitive key names are individually quoted", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.sendKeys("r01-dev1-impl", ["Enter; rm -rf /", "C-c"]);

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux send-keys -t 'r01-dev1-impl' 'Enter; rm -rf /' 'C-c'"
      );
    });

    // tmux ends its command at an argument ending in an unescaped `;` (commandsOf in
    // adapters/tmux-control.ts, pinned against real tmux in test/tmux-control-native.test.ts). Quoting
    // protects the shell, not tmux, so a trailing `;` is escaped rather than the key being refused.
    it("escapes a key that ends in a semicolon, so tmux keeps it as one argument", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.sendKeys("r01-dev1-impl", ["x;", "run-shell", "C-c"]);

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux send-keys -t 'r01-dev1-impl' 'x\\;' 'run-shell' 'C-c'"
      );
    });

    it("escapes every trailing semicolon unconditionally, so each key arrives byte for byte", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      // tmux checks only the character before a final `;`: backslash means it drops the `;` and turns
      // that backslash into `;`, anything else ends the command. One backslash added either way, so
      // `x\;` arrives as `x\;` rather than losing its backslash. Raw strings here so the backslashes
      // in this expectation are the ones the transport carries.
      await adapter.sendKeys("r01-dev1-impl", [String.raw`x\;`, String.raw`x\\;`]);

      expect(exec.mock.calls[0]![0]).toBe(String.raw`tmux send-keys -t 'r01-dev1-impl' 'x\\;' 'x\\\;'`);

      // And the property that matters: what tmux's own parser makes of each escaped argument is the
      // key that was sent. tmux drops the final `;` and turns the one backslash before it into `;`.
      const asTmuxReads = (arg: string) => (arg.endsWith("\\;") ? `${arg.slice(0, -2)};` : arg);
      for (const key of ["x;", String.raw`x\;`, String.raw`x\\;`, ";", "Enter"]) {
        expect(asTmuxReads(escapeTmuxCommandSeparator(key)), key).toBe(key);
      }
    });

    it("keeps the vocabulary a caller may send, punctuation included", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      const result = await adapter.sendKeys("r01-dev1-impl", ["/", "?", ":", "M-Left", "F12", "a-b"]);

      expect(result).toEqual({ ok: true });
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux send-keys -t 'r01-dev1-impl' '/' '?' ':' 'M-Left' 'F12' 'a-b'"
      );
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new TmuxAdapter(mockExec({ "send-keys": { stdout: "" } }));
      const result: TmuxResult = await adapter.sendKeys("r01-dev1-impl", ["Enter"]);
      expect(result).toEqual({ ok: true });
    });

    it("returns { ok: false, code: 'session_not_found' } on missing target", async () => {
      const err = new Error("can't find session: r01-dev1-impl");
      const adapter = new TmuxAdapter(mockExec({ "send-keys": { error: err } }));
      const result = await adapter.sendKeys("r01-dev1-impl", ["Enter"]);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("session_not_found");
      }
    });
  });

  // #2090, reported by @Mydudeclaps. tmux 3.7 and 3.8 refuse every send-keys, `-l` included, while the target client
  // is read-only (`tmux attach -r`): cmd_send_keys_exec checks CLIENT_READONLY before it reads a key. load-buffer and
  // paste-buffer have no such check. This mock refuses send-keys the way that source does.
  describe("sendKeys under a read-only tmux client", () => {
    const TARGET = { nodeId: "n1", session: "dev@rig", occupant: "o1", pane: "%1" };

    function readOnlyTmux() {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd.startsWith("tmux send-keys")) throw new Error(`Command failed: ${cmd}\nclient is read-only`);
        if (cmd.startsWith("tmux list-panes")) return "%1|0|/w|80|24|1\n";
        return "";
      });
      const writeFile = vi.fn(async () => {});
      const files: TmuxFileOps = { writeFile, unlink: async () => {}, tmpName: () => "/tmp/cr.txt", bufferName: () => "cr" };
      return { exec, writeFile, files, cmds: () => exec.mock.calls.map(([cmd]) => cmd) };
    }

    function guard(beforeInput: (identity: string, submit?: boolean) => Promise<void>) {
      return {
        maybeTarget: () => TARGET, target: () => TARGET, ownsLifecycle: () => false,
        checkInput: vi.fn(), noteSubmitted: vi.fn(), notePasted: async () => {}, attachInputInspection: () => {},
        input: (_name: string, fn: () => Promise<unknown>) => fn(), humanInput: (_name: string, fn: () => Promise<unknown>) => fn(),
        needsInputCheck: () => true, beforeInput: vi.fn(beforeInput),
      };
    }

    it.each(["Enter", "C-m"])("a lone %s reaches the pane as a carriage return through the unbracketed paste", async (key) => {
      const tmux = readOnlyTmux();
      expect(await new TmuxAdapter(tmux.exec, tmux.files).sendKeys("dev@rig", [key])).toEqual({ ok: true });
      expect(tmux.writeFile).toHaveBeenCalledWith("/tmp/cr.txt", "\r", { mode: 0o600, flag: "wx" });
      expect(tmux.cmds()).toEqual([
        `tmux send-keys -t 'dev@rig' '${key}'`,
        "tmux load-buffer -b 'cr' '/tmp/cr.txt'",
        "tmux paste-buffer -t 'dev@rig' -b 'cr' -d -r",
      ]);
    });

    it.each([{ keys: ["C-c", "Enter"] }, { keys: ["Enter", "Enter"] }, { keys: ["C-c"] }])("other key lists keep the refusal ($keys)", async ({ keys }) => {
      const tmux = readOnlyTmux();
      expect(await new TmuxAdapter(tmux.exec, tmux.files).sendKeys("dev@rig", keys))
        .toMatchObject({ ok: false, message: expect.stringContaining("client is read-only") });
      expect(tmux.cmds().filter(cmd => !cmd.startsWith("tmux send-keys"))).toEqual([]);
    });

    it("another refusal of a lone Enter is not retried", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => { throw new Error(`Command failed: ${cmd}\ncan't find session: dev@rig`); });
      expect(await new TmuxAdapter(exec).sendKeys("dev@rig", ["Enter"])).toMatchObject({ ok: false, code: "session_not_found" });
      expect(exec).toHaveBeenCalledOnce();
    });

    it("the paste waits for the same checks to pass again, then records the submit", async () => {
      const tmux = readOnlyTmux();
      const adapter = new TmuxAdapter(tmux.exec, tmux.files);
      const seat = guard(async () => {});
      adapter.deliveryGuard = seat as unknown as SeatDeliveryGuard;
      const beforeKeys = vi.fn(async () => {}); const beforeInput = vi.fn();
      expect(await adapter.sendKeys("dev@rig", ["Enter"], beforeInput, { beforeKeys })).toEqual({ ok: true });
      expect(seat.beforeInput.mock.calls).toEqual([["dev@rig", true], ["dev@rig", true]]);
      expect(beforeKeys).toHaveBeenCalledTimes(2);
      expect(beforeInput).toHaveBeenCalledTimes(2);
      expect(seat.checkInput).toHaveBeenCalledTimes(2);
      expect(seat.noteSubmitted).toHaveBeenCalledOnce();
      expect(tmux.cmds().filter(cmd => !cmd.startsWith("tmux list-panes"))).toEqual([
        "tmux send-keys -t '%1' 'Enter'",
        "tmux load-buffer -b 'cr' '/tmp/cr.txt'",
        "tmux paste-buffer -t '%1' -b 'cr' -d -r",
      ]);
    });

    it("input that changes between the refusal and the paste stops the carriage return", async () => {
      const tmux = readOnlyTmux();
      const adapter = new TmuxAdapter(tmux.exec, tmux.files);
      let checks = 0;
      const seat = guard(async () => {
        checks += 1;
        if (checks === 2) throw new DeliveryGuardError("draft_present", "Someone started typing; no input written.");
      });
      adapter.deliveryGuard = seat as unknown as SeatDeliveryGuard;
      expect(await adapter.sendKeys("dev@rig", ["Enter"]))
        .toEqual({ ok: false, code: "draft_present", message: "Someone started typing; no input written.", inputIssued: false });
      expect(checks).toBe(2);
      expect(tmux.cmds().some(cmd => cmd.startsWith("tmux paste-buffer"))).toBe(false);
      expect(tmux.cmds()).toContain("tmux delete-buffer -b 'cr'");
      expect(seat.noteSubmitted).not.toHaveBeenCalled();
    });

    it("input typed while the carriage return's re-check awaits the caller's checks stops it (#3076)", async () => {
      const tmux = readOnlyTmux();
      const adapter = new TmuxAdapter(tmux.exec, tmux.files);
      let composer = "notice";
      const seat = guard(async () => {
        if (composer !== "notice") throw new DeliveryGuardError("draft_input_changed", "The input changed; Enter was not sent.");
      });
      adapter.deliveryGuard = seat as unknown as SeatDeliveryGuard;
      let calls = 0;
      const beforeKeys = vi.fn(async () => { calls += 1; if (calls === 2) composer = "notice PERSONDRAFT-k7"; });
      expect(await adapter.sendKeys("dev@rig", ["Enter"], undefined, { beforeKeys }))
        .toEqual({ ok: false, code: "draft_input_changed", message: "The input changed; Enter was not sent.", inputIssued: false });
      expect(tmux.cmds().some(cmd => cmd.startsWith("tmux paste-buffer"))).toBe(false);
      expect(tmux.cmds()).toContain("tmux delete-buffer -b 'cr'");
      expect(seat.noteSubmitted).not.toHaveBeenCalled();
    });
  });

  describe("sendKeys reads the input after the caller's waiting checks (#3076)", () => {
    const TARGET = { nodeId: "n1", session: "dev@rig", occupant: "o1", pane: "%1" };

    it("a draft typed while beforeKeys awaits stops the Enter, and nothing reaches the pane", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => cmd.startsWith("tmux list-panes") ? "%1|0|/w|80|24|1\n" : "");
      const adapter = new TmuxAdapter(exec);
      let composer = "notice";
      const seat = {
        maybeTarget: () => TARGET, target: () => TARGET, ownsLifecycle: () => false,
        checkInput: vi.fn(), noteSubmitted: vi.fn(), notePasted: async () => {}, attachInputInspection: () => {},
        input: (_name: string, fn: () => Promise<unknown>) => fn(), humanInput: (_name: string, fn: () => Promise<unknown>) => fn(),
        needsInputCheck: () => true,
        beforeInput: vi.fn(async () => {
          if (composer !== "notice") throw new DeliveryGuardError("draft_input_changed", "The input changed; Enter was not sent.");
        }),
      };
      adapter.deliveryGuard = seat as unknown as SeatDeliveryGuard;
      const result = await adapter.sendKeys("dev@rig", ["Enter"], undefined, { beforeKeys: async () => { composer = "notice PERSONDRAFT-k7"; } });
      expect(result).toEqual({ ok: false, code: "draft_input_changed", message: "The input changed; Enter was not sent." });
      expect(exec.mock.calls.map(([cmd]) => cmd).some(cmd => cmd.startsWith("tmux send-keys"))).toBe(false);
      expect(seat.noteSubmitted).not.toHaveBeenCalled();
    });
  });

  describe("killSession", () => {
    it("calls exec with exact quoted command", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.killSession("r01-dev1-impl");

      expect(exec.mock.calls.map((call) => call[0])).toEqual([
        "tmux detach-client -s '=r01-dev1-impl:'",
        "tmux kill-session -t '=r01-dev1-impl:'",
      ]);
    });

    it("still kills the session when no client is attached", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd.includes("detach-client")) throw new Error("no current client");
        return "";
      });
      const adapter = new TmuxAdapter(exec);

      const result = await adapter.killSession("r01-dev1-impl");

      expect(result).toEqual({ ok: true });
      expect(exec.mock.calls.map((call) => call[0])).toEqual([
        "tmux detach-client -s '=r01-dev1-impl:'",
        "tmux kill-session -t '=r01-dev1-impl:'",
      ]);
    });

    it("does not kill the session when detach fails unexpectedly", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd.includes("detach-client")) throw new Error("permission denied");
        return "";
      });
      const adapter = new TmuxAdapter(exec);

      const result = await adapter.killSession("r01-dev1-impl");

      // The unguarded stop reports how far it got, so a caller can tell a
      // no-effect failure from an uncertain one (#2940).
      expect(result).toEqual({ ok: false, code: "unknown", message: "permission denied", stopPhase: "detach_attempted" });
      expect(exec.mock.calls.map((call) => call[0])).toEqual([
        "tmux detach-client -s '=r01-dev1-impl:'",
      ]);
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new TmuxAdapter(mockExec({ "kill-session": { stdout: "" } }));
      const result: TmuxResult = await adapter.killSession("r01-dev1-impl");
      expect(result).toEqual({ ok: true });
    });

    it("returns { ok: false, code: 'session_not_found' } on missing session", async () => {
      const err = new Error("can't find session: r01-dev1-impl");
      const adapter = new TmuxAdapter(mockExec({ "kill-session": { error: err } }));
      const result = await adapter.killSession("r01-dev1-impl");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("session_not_found");
      }
    });

    it("with shell-sensitive name: exact quoted command", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.killSession("r01-dev's session");

      expect(exec.mock.calls.map((call) => call[0])).toEqual([
        "tmux detach-client -s '=r01-dev'\"'\"'s session:'",
        "tmux kill-session -t '=r01-dev'\"'\"'s session:'",
      ]);
    });
  });

  describe("setSessionOption", () => {
    it("calls exec with exact tmux set-option command (session and key/value quoted)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.setSessionOption("organic-session", "@rigged_node_id", "node-abc123");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux set-option -t '=organic-session:' '@rigged_node_id' 'node-abc123'"
      );
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new TmuxAdapter(mockExec({ "set-option": { stdout: "" } }));
      const result = await adapter.setSessionOption("s", "@k", "v");
      expect(result).toEqual({ ok: true });
    });

    it("returns { ok: false, code: 'session_not_found' } on missing session", async () => {
      const err = new Error("can't find session: ghost");
      const adapter = new TmuxAdapter(mockExec({ "set-option": { error: err } }));
      const result = await adapter.setSessionOption("ghost", "@k", "v");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("session_not_found");
    });
  });

  // OPR.0.4.6.02 S1 (guard b2) — the SERVER-scope writer/reader + the
  // scope-discipline teeth: server options use `-s` and NEVER a `-t` session
  // target; session options use `-t` and NEVER `-s`. The two are never crossed.
  describe("setServerOption / showServerOption (OPR.0.4.6.02 S1)", () => {
    it("setServerOption emits `set-option -s` with the option quoted — has -s, NO -t", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.setServerOption("set-clipboard", "on");

      expect(exec).toHaveBeenCalledOnce();
      const cmd = exec.mock.calls[0]![0];
      expect(cmd).toBe("tmux set-option -s 'set-clipboard' 'on'");
      expect(cmd).toContain(" -s ");
      expect(cmd).not.toContain(" -t ");
    });

    it("setServerOption quotes a copy-command value with spaces safely", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);
      await adapter.setServerOption("copy-command", "xclip -selection clipboard -i");
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux set-option -s 'copy-command' 'xclip -selection clipboard -i'"
      );
    });

    it("setServerOption returns ok:false via classifyWriteError (no throw)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "set-option": { error: new Error("no server running") } }));
      const result = await adapter.setServerOption("set-clipboard", "on");
      expect(result.ok).toBe(false);
    });

    it("showServerOption reads via `show-options -sv`", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("on\n");
      const adapter = new TmuxAdapter(exec);
      const v = await adapter.showServerOption("set-clipboard");
      expect(exec.mock.calls[0]![0]).toBe("tmux show-options -sv 'set-clipboard'");
      expect(v).toBe("on");
    });

    it("showServerOption returns null when unset/empty or on error", async () => {
      const empty = new TmuxAdapter(vi.fn<ExecFn>().mockResolvedValue("  \n"));
      expect(await empty.showServerOption("copy-command")).toBeNull();
      const errored = new TmuxAdapter(mockExec({ "show-options": { error: new Error("no server running") } }));
      expect(await errored.showServerOption("copy-command")).toBeNull();
    });

    it("SCOPE CROSS-CHECK: session writer uses -t (no -s); server writer uses -s (no -t)", async () => {
      const sessExec = vi.fn<ExecFn>().mockResolvedValue("");
      await new TmuxAdapter(sessExec).setSessionOption("sess", "mouse", "on");
      const sessCmd = sessExec.mock.calls[0]![0];
      expect(sessCmd).toContain(" -t ");
      expect(sessCmd).not.toContain(" -s ");

      const srvExec = vi.fn<ExecFn>().mockResolvedValue("");
      await new TmuxAdapter(srvExec).setServerOption("mouse", "on");
      const srvCmd = srvExec.mock.calls[0]![0];
      expect(srvCmd).toContain(" -s ");
      expect(srvCmd).not.toContain(" -t ");
    });
  });

  describe("getSessionOption", () => {
    it("calls exec with exact tmux show-option -v command", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("node-abc123\n");
      const adapter = new TmuxAdapter(exec);

      const val = await adapter.getSessionOption("organic-session", "@rigged_node_id");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux show-option -v -t '=organic-session:' '@rigged_node_id'"
      );
      expect(val).toBe("node-abc123");
    });

    it("returns null on error (session not found, no server, etc.)", async () => {
      const err = new Error("can't find session: ghost");
      const adapter = new TmuxAdapter(mockExec({ "show-option": { error: err } }));
      const val = await adapter.getSessionOption("ghost", "@rigged_node_id");
      expect(val).toBeNull();
    });

    it("returns null on empty output", async () => {
      const adapter = new TmuxAdapter(mockExec({ "show-option": { stdout: "\n" } }));
      const val = await adapter.getSessionOption("s", "@k");
      expect(val).toBeNull();
    });
  });

  describe("canonical session names with @", () => {
    it("createSession + sendKeys with @ in name produce correct quoted commands", async () => {
      const exec = vi.fn<ExecFn>().mockImplementation(async (cmd) => cmd.startsWith("tmux new-session") ? "%1\n" : ""); // new-session -P prints its pane
      const adapter = adapterFor(exec);

      // createSession with canonical name
      await adapter.createSession("dev-impl@auth-feats", "/home/user/code");
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux new-session -d -s 'dev-impl@auth-feats' -c '/home/user/code' -e 'OPENRIG_TRANSCRIPTS_LINES=' -e 'OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS=' -P -F '#{pane_id}'"
      );

      // sendKeys targeting canonical name
      await adapter.sendKeys("dev-impl@auth-feats", ["Enter"]);
      expect(exec.mock.calls[2]![0]).toBe(
        "tmux send-keys -t 'dev-impl@auth-feats' 'Enter'"
      );

      // sendText targeting canonical name
      await adapter.sendText("dev-impl@auth-feats", "hello");
      expect(exec.mock.calls[4]![0]).toMatch(
        /^tmux paste-buffer -t 'dev-impl@auth-feats' -b '[^']+' -d -r -p$/
      );
    });
  });

  describe("malformed output", () => {
    it("bad lines skipped, valid lines returned", async () => {
      const output = [
        "good-session|2|2026-03-23T01:00:00|1",
        "this is garbage",
        "",
        "another-good|1|2026-03-23T02:00:00|0",
      ].join("\n");

      const adapter = new TmuxAdapter(mockExec({ "list-sessions": { stdout: output } }));
      const sessions = await adapter.listSessions();

      expect(sessions).toHaveLength(2);
      expect(sessions[0]!.name).toBe("good-session");
      expect(sessions[1]!.name).toBe("another-good");
    });
  });

  // Discovery adapter extensions
  describe("getPanePid", () => {
    it("returns parsed integer PID from tmux output", async () => {
      const exec: ExecFn = async () => "1234\n";
      const adapter = new TmuxAdapter(exec);
      const pid = await adapter.getPanePid("%0");
      expect(pid).toBe(1234);
    });

    it("returns null for empty or non-numeric output", async () => {
      const exec: ExecFn = async () => "\n";
      const adapter = new TmuxAdapter(exec);
      expect(await adapter.getPanePid("%0")).toBeNull();

      const exec2: ExecFn = async () => "not-a-pid";
      const adapter2 = new TmuxAdapter(exec2);
      expect(await adapter2.getPanePid("%0")).toBeNull();
    });
  });

  describe("getPaneCommand", () => {
    it("returns command string from tmux output", async () => {
      const exec: ExecFn = async () => "claude\n";
      const adapter = new TmuxAdapter(exec);
      const cmd = await adapter.getPaneCommand("%0");
      expect(cmd).toBe("claude");
    });

    it("returns null for empty output", async () => {
      const exec: ExecFn = async () => "\n";
      const adapter = new TmuxAdapter(exec);
      expect(await adapter.getPaneCommand("%0")).toBeNull();
    });
  });

  describe("isPaneInMode", () => {
    it("reads #{pane_in_mode} from the exact pane target", async () => {
      const exec: ExecFn = vi.fn(async () => "1\n") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);
      expect(await adapter.isPaneInMode("dev-impl@my-rig")).toBe(true);
      expect(exec).toHaveBeenCalledWith(`tmux display-message -p -t '=dev-impl@my-rig:' "#{pane_in_mode}"`);
    });

    it("returns false outside copy mode", async () => {
      const adapter = new TmuxAdapter(async () => "0\n");
      expect(await adapter.isPaneInMode("%0")).toBe(false);
    });

    it("treats any mode count above 0 as in a mode", async () => {
      expect(await new TmuxAdapter(async () => "2\n").isPaneInMode("%0")).toBe(true);
    });

    it("returns null on error or unexpected output", async () => {
      expect(await new TmuxAdapter(async () => { throw new Error("no server"); }).isPaneInMode("%0")).toBeNull();
      expect(await new TmuxAdapter(async () => "\n").isPaneInMode("%0")).toBeNull();
    });
  });

  describe("cancelPaneMode", () => {
    it("leaves every mode the pane is in with one copy-mode -q", async () => {
      const exec: ExecFn = vi.fn(async () => "") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);
      expect(await adapter.cancelPaneMode("%0")).toEqual({ ok: true });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledWith("tmux copy-mode -q -t %0");
    });

    it("falls back to send-keys -X cancel where copy-mode has no -q (tmux before 3.1a)", async () => {
      const exec = vi.fn(async (command: string) => {
        if (command.startsWith("tmux copy-mode")) throw new Error("unknown flag -q");
        return "";
      });
      const adapter = new TmuxAdapter(exec as unknown as ExecFn);
      expect(await adapter.cancelPaneMode("%0")).toEqual({ ok: true });
      expect(exec.mock.calls.map(([command]) => command)).toEqual(["tmux copy-mode -q -t %0", "tmux send-keys -t '%0' '-X' 'cancel'"]);
    });

    it("keeps both reasons when copy-mode -q and the fallback both fail", async () => {
      const exec = vi.fn(async (command: string) => {
        throw new Error(command.startsWith("tmux copy-mode") ? "unknown flag -q" : "not in a mode");
      });
      const result = await new TmuxAdapter(exec as unknown as ExecFn).cancelPaneMode("%0");
      expect(result).toMatchObject({ ok: false, message: "copy-mode -q: unknown flag -q; send-keys -X cancel: not in a mode" });
    });

    describe("under the input guard", () => {
      const TARGET = { nodeId: "n1", session: "dev@rig", occupant: "o1", pane: "%1" };
      const HUMAN = "Human input arrived during this delivery. No further automatic input was written.";

      // copy-mode -q waits until released, then fails (as on tmux before 3.1a); the guard refuses once a person has typed.
      function guarded() {
        let human = false;
        let release!: () => void;
        const pending = new Promise<void>((done) => { release = done; });
        const exec = vi.fn<ExecFn>(async (cmd: string) => {
          if (cmd.startsWith("tmux list-panes")) return "%1|0|/w|80|24|1\n";
          if (cmd.startsWith("tmux copy-mode")) { await pending; throw new Error(`Command failed: ${cmd}\nunknown flag -q`); }
          return "";
        });
        const checkInput = vi.fn(() => { if (human) throw new DeliveryGuardError("draft_input_changed", HUMAN); });
        const adapter = new TmuxAdapter(exec);
        adapter.deliveryGuard = {
          maybeTarget: () => TARGET, target: () => TARGET, ownsLifecycle: () => false, needsInputCheck: () => false, checkInput,
          input: (_name: string, fn: () => Promise<unknown>) => fn(), attachInputInspection: () => {},
        } as unknown as SeatDeliveryGuard;
        const cmds = () => exec.mock.calls.map(([cmd]) => cmd).filter((cmd) => !cmd.startsWith("tmux list-panes"));
        return { adapter, checkInput, cmds, release, type: () => { human = true; } };
      }

      it("input that arrives while copy-mode -q is pending stops the -X cancel fallback", async () => {
        const g = guarded();
        const result = g.adapter.cancelPaneMode("dev@rig");
        await vi.waitFor(() => expect(g.cmds()).toEqual(["tmux copy-mode -q -t %1"]));
        g.type();
        g.release();
        expect(await result).toEqual({ ok: false, code: "draft_input_changed", message: HUMAN });
        expect(g.checkInput).toHaveBeenCalledTimes(2);
        expect(g.cmds()).toEqual(["tmux copy-mode -q -t %1"]);
      });

      it("with no input meanwhile, the fallback goes out after the guard is checked again", async () => {
        const g = guarded();
        const result = g.adapter.cancelPaneMode("dev@rig");
        g.release();
        expect(await result).toEqual({ ok: true });
        expect(g.checkInput).toHaveBeenCalledTimes(2);
        expect(g.cmds()).toEqual(["tmux copy-mode -q -t %1", "tmux send-keys -t '%1' '-X' 'cancel'"]);
      });
    });
  });

  describe("capturePaneContent", () => {
    it("calls exact tmux capture-pane command with shell quoting", async () => {
      const exec: ExecFn = vi.fn(async () => "line 1\nline 2\n") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      const content = await adapter.capturePaneContent("%0");

      expect(content).toBe("line 1\nline 2\n");
      expect(exec).toHaveBeenCalledWith("tmux capture-pane -p -t '%0' -S -20");
    });

    it("returns null on error", async () => {
      const exec: ExecFn = async () => { throw new Error("pane gone"); };
      const adapter = new TmuxAdapter(exec);

      expect(await adapter.capturePaneContent("%0")).toBeNull();
    });

    it("joins soft-wrapped lines only when requested, retaining the capture bound", async () => {
      const exec: ExecFn = vi.fn(async () => "logical line\n") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);
      expect(await adapter.capturePaneContent("%5", 30, { joinWrappedLines: true })).toBe("logical line\n");
      expect(exec).toHaveBeenCalledWith("tmux capture-pane -p -J -t '%5' -S -30");
    });

    it("uses custom line count", async () => {
      const exec: ExecFn = vi.fn(async () => "output") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      await adapter.capturePaneContent("%5", 50);

      expect(exec).toHaveBeenCalledWith("tmux capture-pane -p -t '%5' -S -50");
    });
  });

  describe("startPipePane", () => {
    it("constructs shell-safe command with quoted session name and path", async () => {
      const exec: ExecFn = vi.fn(async () => "") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      await adapter.startPipePane("dev-impl@my-rig", "/home/user/.openrig/transcripts/my-rig/dev-impl@my-rig.log");

      // The command is: tmux pipe-pane -t <quoted session> <quoted 'cat >> <quoted path>'>
      const cmd = (exec as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(cmd).toContain("tmux pipe-pane -t '=dev-impl@my-rig:'");
      expect(cmd).toContain("cat >>");
      expect(cmd).toContain("dev-impl@my-rig.log");
    });

    it("quotes path with spaces safely inside pipe command", async () => {
      const exec: ExecFn = vi.fn(async () => "") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      await adapter.startPipePane("dev@rig", "/path/with spaces/transcript.log");

      const cmd = (exec as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(cmd).toContain("tmux pipe-pane -t '=dev@rig:'");
      expect(cmd).toContain("cat >>");
      expect(cmd).toContain("with spaces");
    });

    it("handles apostrophes in path safely", async () => {
      const exec: ExecFn = vi.fn(async () => "") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      await adapter.startPipePane("dev@rig", "/path/it's/transcript.log");

      const cmd = (exec as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(cmd).toContain("tmux pipe-pane -t '=dev@rig:'");
      // The apostrophe should be escaped, not left raw
      expect(cmd).not.toContain("it's/");
    });

    it("returns { ok: false } on session not found error", async () => {
      const exec: ExecFn = vi.fn(async () => { throw new Error("can't find session: dev@rig"); }) as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      const result = await adapter.startPipePane("dev@rig", "/tmp/test.log");
      expect(result).toEqual({ ok: false, code: "session_not_found", message: "can't find session: dev@rig" });
    });
  });

  describe("stopPipePane", () => {
    it("constructs correct empty pipe-pane command", async () => {
      const exec: ExecFn = vi.fn(async () => "") as unknown as ExecFn;
      const adapter = new TmuxAdapter(exec);

      await adapter.stopPipePane("dev-impl@my-rig");

      expect(exec).toHaveBeenCalledWith("tmux pipe-pane -t '=dev-impl@my-rig:'");
    });
  });

  describe("readPaneLastActivity", () => {
    it("constructs `tmux display-message -p -t <pane> '#{window_activity}'`", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("1716000000\n");
      const adapter = new TmuxAdapter(exec);

      await adapter.readPaneLastActivity("dev@rig");

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux display-message -p -t '=dev@rig:' '#{window_activity}'",
      );
    });

    it("returns the Unix-epoch-seconds integer when tmux yields a numeric value", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "1716000000\n" } }));
      expect(await adapter.readPaneLastActivity("dev@rig")).toBe(1716000000);
    });

    it("returns null on read error / missing session (no signal)", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "display-message": { error: new Error("can't find session: dev@rig") },
      }));
      expect(await adapter.readPaneLastActivity("dev@rig")).toBe(null);
    });

    it("returns null when tmux returns a blank value (slice 15 BLOCKING-fix discriminator — observed on tmux 3.6a)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "" } }));
      expect(await adapter.readPaneLastActivity("dev@rig")).toBe(null);
    });

    it("returns null on unparseable output (defensive — daemon code should not crash on tmux quirks)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "garbage" } }));
      expect(await adapter.readPaneLastActivity("dev@rig")).toBe(null);
    });

    it("returns null on zero / negative integers (sentinel from uninitialized window_activity)", async () => {
      const a = new TmuxAdapter(mockExec({ "display-message": { stdout: "0\n" } }));
      expect(await a.readPaneLastActivity("dev@rig")).toBe(null);
      const b = new TmuxAdapter(mockExec({ "display-message": { stdout: "-5\n" } }));
      expect(await b.readPaneLastActivity("dev@rig")).toBe(null);
    });
  });

  // OPR.0.3.3.16 - large-payload transport. A >100KB startup pack embedded in
  // one tmux/shell argv exceeds the OS per-arg limit and the launch silently
  // fails, so sendText routes large text through a temp file + tmux buffer.
  // `paste-buffer -d -r -p`: `-r` preserves raw LF (tmux's
  // default paste replaces LF->CR = Enter = catastrophic per-line submit in the
  // Claude/Codex TUIs); `-d` drops the buffer after a successful paste.
  describe("sendText large-payload buffer path", () => {
    // Just over the 100KB byte threshold (ASCII => 1 byte/char).
    const BIG = "x".repeat(100 * 1024 + 1);

    function fixedFileOps() {
      const writeFile = vi.fn(async () => {});
      const unlink = vi.fn(async () => {});
      return {
        ops: {
          writeFile,
          unlink,
          tmpName: () => "/tmp/openrig-tmux-send-FIXED.txt",
          bufferName: () => "openrig_FIXED",
        },
        writeFile,
        unlink,
      };
    }

    it("writes a temp file via fs and pastes it; payload never in any exec command", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const { ops, writeFile, unlink } = fixedFileOps();
      const adapter = new TmuxAdapter(exec, ops);

      const result: TmuxResult = await adapter.sendText("dev@rig", BIG);

      expect(result).toEqual({ ok: true });
      // The raw payload is written to disk via fs, NOT embedded in a shell command.
      expect(writeFile).toHaveBeenCalledWith("/tmp/openrig-tmux-send-FIXED.txt", BIG, { mode: 0o600, flag: "wx" });
      const cmds = exec.mock.calls.map((c) => c[0] as string);
      expect(cmds).toEqual([
        "tmux load-buffer -b 'openrig_FIXED' '/tmp/openrig-tmux-send-FIXED.txt'",
        "tmux paste-buffer -t 'dev@rig' -b 'openrig_FIXED' -d -r -p",
      ]);
      // The argv-size regression: the payload must never reach an exec command.
      for (const cmd of cmds) expect(cmd).not.toContain(BIG);
      // Temp file cleaned up in finally.
      expect(unlink).toHaveBeenCalledWith("/tmp/openrig-tmux-send-FIXED.txt");
    });

    it("a payload over tmux's INLINE command ceiling but under the old 100KB bound takes the buffer path (the world-install walk specimen)", async () => {
      // Test-A preflight repair (row 0ac358a9): a 19.8KB piece failed LIVE with
      // tmux's own "command too long" — tmux bounds the inline command line far
      // below the OS per-arg limit (measured ceiling ~9.4KB). Anything above
      // the inline ceiling must route through load-buffer/paste-buffer.
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const { ops, writeFile } = fixedFileOps();
      const adapter = new TmuxAdapter(exec, ops);
      const MID = "y".repeat(20 * 1024);

      const result: TmuxResult = await adapter.sendText("dev@rig", MID);

      expect(result).toEqual({ ok: true });
      expect(writeFile).toHaveBeenCalledWith("/tmp/openrig-tmux-send-FIXED.txt", MID, { mode: 0o600, flag: "wx" });
      for (const cmd of exec.mock.calls.map((c) => c[0] as string)) expect(cmd).not.toContain(MID);
    });

    it("missing target on the large path returns session_not_found and leaks no temp file or buffer", async () => {
      // load-buffer succeeds (buffer is global); paste-buffer fails on missing target.
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd.includes("paste-buffer")) throw new Error("can't find session: dev@rig");
        return "";
      });
      const { ops, unlink } = fixedFileOps();
      const adapter = new TmuxAdapter(exec, ops);

      const result = await adapter.sendText("dev@rig", BIG);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("session_not_found");
      const cmds = exec.mock.calls.map((c) => c[0] as string);
      // Buffer was loaded then explicitly deleted on the error path (no leak).
      expect(cmds).toContain("tmux delete-buffer -b 'openrig_FIXED'");
      // Temp file unlinked regardless of failure (no leak).
      expect(unlink).toHaveBeenCalledWith("/tmp/openrig-tmux-send-FIXED.txt");
    });

    it("generates a unique temp file and buffer name per call (concurrency-safe for parallel rig up)", async () => {
      // Default (production) fileOps - proves the real generators are unique.
      // exec is mocked so no real tmux runs; the temp file is written to the OS
      // tmpdir and removed in finally.
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.sendText("dev@rig", BIG);
      await adapter.sendText("dev@rig", BIG);

      const loadCmds = exec.mock.calls
        .map((c) => c[0] as string)
        .filter((cmd) => cmd.startsWith("tmux load-buffer"));
      expect(loadCmds).toHaveLength(2);
      expect(loadCmds[0]).not.toBe(loadCmds[1]);
    });

    it("does not unlink the file if this call failed to create it (e.g. file already exists)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const { ops, writeFile, unlink } = fixedFileOps();
      const existErr = new Error("EEXIST: file already exists, open '/tmp/openrig-tmux-send-FIXED.txt'");
      (existErr as unknown as { code: string }).code = "EEXIST";
      writeFile.mockRejectedValueOnce(existErr);
      const adapter = new TmuxAdapter(exec, ops);

      const result = await adapter.sendText("dev@rig", BIG);

      expect(result.ok).toBe(false);
      expect(unlink).not.toHaveBeenCalled();
    });
  });

  // OPR.0.4.0.38 - net-new live-seed primitives lifted from the FR-4 seed work
  // (.worktrees/opr-0.4.0.1-ff-interaction-model, on-disk-only). The broker
  // seeds a new subscriber with the CURRENT VISIBLE SCREEN + cursor so a live
  // terminal paints immediately instead of staying blank until next output.
  describe("capturePaneScreen (visible screen, NOT scrollback)", () => {
    it("can retain styling without adding scrollback", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("styled frame");
      await new TmuxAdapter(exec).capturePaneScreen("worker@rig", { escapeSequences: true });
      expect(exec.mock.calls[0]![0]).toBe("tmux capture-pane -p -e -t '=worker@rig:'");
    });

    it("calls `tmux capture-pane -p -t <pane>` with NO -S flag (scrollback would reintroduce row drift)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("row a\nrow b\n");
      const adapter = new TmuxAdapter(exec);

      const out = await adapter.capturePaneScreen("%0");

      expect(out).toBe("row a\nrow b\n");
      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe("tmux capture-pane -p -t '%0'");
    });

    it("shell-quotes a session-name target safely, as an exact target", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("x");
      const adapter = new TmuxAdapter(exec);

      await adapter.capturePaneScreen("dev-impl@my-rig");

      expect(exec.mock.calls[0]![0]).toBe("tmux capture-pane -p -t '=dev-impl@my-rig:'");
    });

    it("returns null on error (pane gone)", async () => {
      const adapter = new TmuxAdapter(async () => { throw new Error("can't find pane"); });
      expect(await adapter.capturePaneScreen("%0")).toBeNull();
    });

    it("returns null on empty output (nothing to seed)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "capture-pane": { stdout: "" } }));
      expect(await adapter.capturePaneScreen("%0")).toBeNull();
    });
  });

  describe("getPaneCursorPosition", () => {
    const EXPECTED_CMD =
      `tmux display-message -p -t '%0' "#{cursor_x}|#{cursor_y}|#{pane_width}|#{pane_height}"`;

    it("constructs the printable-delimited display-message command and parses {x,y,width,height}", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("4|7|120|40\n");
      const adapter = new TmuxAdapter(exec);

      const pos = await adapter.getPaneCursorPosition("%0");

      expect(exec.mock.calls[0]![0]).toBe(EXPECTED_CMD);
      expect(pos).toEqual({ x: 4, y: 7, width: 120, height: 40 });
    });

    it("accepts a zero cursor origin (x=0,y=0 valid)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "0|0|80|24\n" } }));
      expect(await adapter.getPaneCursorPosition("%0")).toEqual({ x: 0, y: 0, width: 80, height: 24 });
    });

    it("returns null on error", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "display-message": { error: new Error("can't find session") },
      }));
      expect(await adapter.getPaneCursorPosition("%0")).toBeNull();
    });

    it("returns null on unparseable / non-finite output", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "garbage\n" } }));
      expect(await adapter.getPaneCursorPosition("%0")).toBeNull();
    });

    it("returns null on out-of-range geometry (width<1 / negative coords)", async () => {
      const zeroWidth = new TmuxAdapter(mockExec({ "display-message": { stdout: "1|1|0|40\n" } }));
      expect(await zeroWidth.getPaneCursorPosition("%0")).toBeNull();
      const negX = new TmuxAdapter(mockExec({ "display-message": { stdout: "-1|1|80|24\n" } }));
      expect(await negX.getPaneCursorPosition("%0")).toBeNull();
    });
  });

  // OPR.0.4.3.26 — seat-recovery switch-client view retarget. Two new read/switch
  // seams; VIEW-ONLY (no session mutation, no routing/identity change).
  describe("listClients", () => {
    it("calls exec with exact tmux list-clients command and format string", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.listClients();

      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        'tmux list-clients -F "#{client_name}|#{client_session}"'
      );
    });

    it("parses output into typed TmuxClient objects (name + session)", async () => {
      const output = [
        "/dev/ttys003|dev-impl@my-rig",
        "/dev/ttys007|other-session",
      ].join("\n");

      const adapter = new TmuxAdapter(mockExec({ "list-clients": { stdout: output } }));
      const clients = await adapter.listClients();

      expect(clients).toHaveLength(2);
      expect(clients[0]).toEqual({ name: "/dev/ttys003", session: "dev-impl@my-rig" });
      expect(clients[1]).toEqual({ name: "/dev/ttys007", session: "other-session" });
    });

    it("preserves separators inside client session names", async () => {
      const adapter = new TmuxAdapter(
        mockExec({ "list-clients": { stdout: "/dev/ttys009|rig|view" } })
      );

      expect(await adapter.listClients()).toEqual([{ name: "/dev/ttys009", session: "rig|view" }]);
    });

    it("returns empty array on 'no server running' error (no attachable client)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "list-clients": { error: NO_SERVER_ERROR } }));
      expect(await adapter.listClients()).toEqual([]);
    });

    it("returns empty array when tmux socket is gone post-reboot", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "list-clients": { error: new Error("error connecting to /private/tmp/tmux-501/default (No such file or directory)") },
      }));
      expect(await adapter.listClients()).toEqual([]);
    });

    it("rethrows an unexpected error (permission) rather than reporting no clients", async () => {
      const adapter = new TmuxAdapter(mockExec({
        "list-clients": { error: new Error("error connecting to /private/tmp/tmux-501/default (Permission denied)") },
      }));
      await expect(adapter.listClients()).rejects.toThrow("Permission denied");
    });

    it("skips malformed (single-field) lines", async () => {
      const output = ["garbage-no-separator", "/dev/ttys003|dev-impl@my-rig", ""].join("\n");
      const adapter = new TmuxAdapter(mockExec({ "list-clients": { stdout: output } }));
      const clients = await adapter.listClients();
      expect(clients).toEqual([{ name: "/dev/ttys003", session: "dev-impl@my-rig" }]);
    });
  });

  describe("switchClient", () => {
    it("calls exec with exact `switch-client -c <client> -t <session>:<window>` command", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      const result: TmuxResult = await adapter.switchClient("/dev/ttys003", "dev-impl@my-rig:0");

      expect(result).toEqual({ ok: true });
      expect(exec).toHaveBeenCalledOnce();
      expect(exec.mock.calls[0]![0]).toBe(
        "tmux switch-client -c '/dev/ttys003' -t 'dev-impl@my-rig:0'"
      );
    });

    it("shell-quotes a client and target with sensitive characters", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);

      await adapter.switchClient("client's tty", "dev's-rig:1");

      expect(exec.mock.calls[0]![0]).toBe(
        "tmux switch-client -c 'client'\"'\"'s tty' -t 'dev'\"'\"'s-rig:1'"
      );
    });

    it("returns { ok: false, code: 'session_not_found' } when the target session is gone", async () => {
      const err = new Error("can't find session: dev-impl@my-rig");
      const adapter = new TmuxAdapter(mockExec({ "switch-client": { error: err } }));
      const result = await adapter.switchClient("/dev/ttys003", "dev-impl@my-rig:0");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("session_not_found");
    });
  });

  // Seat-handover cutover (plan 411c43de): the successor RESUMES INTO THE SAME PANE via respawn-pane,
  // so native scrollback survives (predecessor history stays above the successor boot).
  describe("parent-session identity on a tmux server that already carries it", () => {
    const POLLUTED = "CLAUDECODE=1\nCLAUDE_EFFORT=max\nHERDR_PANE_ID=p9\nHC_SCOPE=s-9\nHC_SESSION=work\nCLAUDE_CODE_USE_BEDROCK=1\nPATH=/usr/bin\n-REMOVED\n";
    // new-session reports the pane it created (-P -F '#{pane_id}'); only that pane is restarted.
    const execWithGlobal = (global: string) =>
      vi.fn<ExecFn>(async (cmd: string) => (cmd === "tmux show-environment -g" ? global : cmd.startsWith("tmux new-session") ? "%9\n" : ""));

    it("createSession marks only the listed names removed for this session, keeps explicit seat values, and restarts the fresh pane", async () => {
      const exec = execWithGlobal(POLLUTED);
      expect(await adapterFor(exec).createSession("dev-impl@rig", "/w", { HERDR_PANE_ID: "explicit", HC_SESSION: "seat-core" })).toEqual({ ok: true });
      expect(exec.mock.calls.map((c) => c[0]).slice(1)).toEqual([
        "tmux show-environment -g",
        "tmux set-environment -t =dev-impl@rig: -r CLAUDECODE",
        "tmux set-environment -t =dev-impl@rig: -r HC_SCOPE",
        "tmux set-environment -t =dev-impl@rig: -r CLAUDE_EFFORT",
        "tmux respawn-pane -k -t %9 -c /w",
      ]);
    });

    it("createSession keeps CLAUDE_EFFORT when no parent Claude Code session is present", async () => {
      const exec = execWithGlobal("CLAUDE_EFFORT=high\nHERDR_ENV=1\n");
      await adapterFor(exec).createSession("s", undefined);
      expect(exec.mock.calls.map((c) => c[0]).slice(2)).toEqual([
        "tmux set-environment -t =s: -r HERDR_ENV",
        "tmux respawn-pane -k -t %9",
      ]);
    });

    it("createSession restarts no pane, and warns, when new-session reports no pane id", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => (cmd === "tmux show-environment -g" ? POLLUTED : ""));
      const result = await adapterFor(exec).createSession("s", undefined);
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("no pane id")] });
      expect(exec.mock.calls.some(([cmd]) => cmd.startsWith("tmux respawn-pane"))).toBe(false);
    });

    it("respawnPane marks the names removed on the pane's session before the respawn, without -k", async () => {
      const exec = execWithGlobal(POLLUTED);
      await adapterFor(exec).respawnPane("%3", "codex", { env: { OPENRIG_NODE_ID: "n" } });
      expect(exec.mock.calls.map((c) => c[0])).toEqual([
        "tmux show-environment -g",
        "tmux set-environment -t %3 -r CLAUDECODE",
        "tmux set-environment -t %3 -r HERDR_PANE_ID",
        "tmux set-environment -t %3 -r HC_SCOPE",
        "tmux set-environment -t %3 -r CLAUDE_EFFORT",
        "tmux respawn-pane -t '%3' -e 'OPENRIG_NODE_ID=n' 'codex'",
      ]);
    });

    // #3245: a name the caller removes (CLAUDE_CODE_PLUGIN_DIRS, for a Claude seat with launch.claude_sideload off) is removed
    // on the pane's session even when only that session holds it, from an earlier launch's -e.
    it("respawnPane marks a caller's removeEnv names removed on the pane's session, also when tmux's global environment lacks them", async () => {
      const exec = execWithGlobal("PATH=/usr/bin\n");
      await adapterFor(exec).respawnPane("%3", "sh", { env: { OPENRIG_NODE_ID: "n" }, removeEnv: ["CLAUDE_CODE_PLUGIN_DIRS"] });
      expect(exec.mock.calls.map((c) => c[0])).toEqual([
        "tmux show-environment -g",
        "tmux set-environment -t %3 -r CLAUDE_CODE_PLUGIN_DIRS",
        "tmux respawn-pane -t '%3' -e 'OPENRIG_NODE_ID=n' 'sh'",
      ]);
    });

    // A client's update-environment can put the name in the new session only, so the fresh pane restarts either way.
    it("createSession removes a caller's removeEnv name and restarts the fresh pane, also when tmux's global environment lacks it", async () => {
      const without = execWithGlobal("PATH=/usr/bin\n");
      await adapterFor(without).createSession("s", undefined, undefined, { removeEnv: ["CLAUDE_CODE_PLUGIN_DIRS"] });
      expect(without.mock.calls.map((c) => c[0]).slice(2)).toEqual([
        "tmux set-environment -t =s: -r CLAUDE_CODE_PLUGIN_DIRS",
        "tmux respawn-pane -k -t %9",
      ]);
      const none = execWithGlobal("PATH=/usr/bin\n");
      await adapterFor(none).createSession("s");
      expect(none.mock.calls.map((c) => c[0]).slice(2)).toEqual([]);
      const withIt = execWithGlobal("CLAUDE_CODE_PLUGIN_DIRS=/plugins\n");
      await adapterFor(withIt).createSession("s", undefined, undefined, { removeEnv: ["CLAUDE_CODE_PLUGIN_DIRS"] });
      expect(withIt.mock.calls.map((c) => c[0]).slice(2)).toEqual([
        "tmux set-environment -t =s: -r CLAUDE_CODE_PLUGIN_DIRS",
        "tmux respawn-pane -k -t %9",
      ]);
    });

    // An unreadable global environment can't show whether the seat inherits an identity: the launch
    // goes ahead as before (no pane restarted), and the warning says the cleanup didn't happen.
    it("an unreadable global environment leaves the launch as it was, with a warning", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd === "tmux show-environment -g") throw new Error("unsupported");
        return cmd.startsWith("tmux new-session") ? "%9\n" : "";
      });
      const result = await adapterFor(exec).createSession("s", undefined);
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("unsupported")] });
      expect(exec).toHaveBeenCalledTimes(2);
    });

    it("respawnPane still respawns, with a warning, when the global environment is unreadable", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd === "tmux show-environment -g") throw new Error("unsupported");
        return "";
      });
      const result = await adapterFor(exec).respawnPane("%3", "codex");
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("unsupported")] });
      expect(exec.mock.calls.at(-1)![0]).toBe("tmux respawn-pane -t '%3' 'codex'");
    });

    // #771 review: the cleanup fails open. A tmux error there leaves a launch that works today
    // working, and says so as a launch warning.
    it.each(["set-environment", "respawn-pane"])("createSession still succeeds, with a warning, when the cleanup's %s fails", async (failing) => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd.startsWith("tmux new-session")) return "%9\n";
        if (cmd === "tmux show-environment -g") return POLLUTED;
        if (cmd.startsWith(`tmux ${failing}`)) throw new Error(`${failing} refused`);
        return "";
      });
      const result = await adapterFor(exec).createSession("s", "/w");
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining(`${failing} refused`)] });
    });

    it("respawnPane still respawns, with a warning, when the cleanup fails", async () => {
      const exec = vi.fn<ExecFn>(async (cmd: string) => {
        if (cmd === "tmux show-environment -g") return POLLUTED;
        if (cmd.startsWith("tmux set-environment")) throw new Error("set-environment refused");
        return "";
      });
      const result = await adapterFor(exec).respawnPane("%3", "codex");
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("set-environment refused")] });
      expect(exec.mock.calls.at(-1)![0]).toBe("tmux respawn-pane -t '%3' 'codex'");
    });
  });

  describe("respawnPane", () => {
    it("refuses all later writes and respawn if the managed target changes during environment lookup", async () => {
      let targetChanged = false;
      const exec = vi.fn<ExecFn>(async command => {
        if (command === "tmux show-environment -g") targetChanged = true;
        return "";
      });
      const adapter = adapterFor(exec);
      vi.spyOn(adapter, "listPanes").mockResolvedValue([{ id: "%3", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
      const target = { nodeId: "n1", session: "dev@rig", pane: "%3" };
      adapter.deliveryGuard = {
        maybeTarget: () => target, target: () => target, ownsLifecycle: () => true,
        needsInputCheck: () => false, input: (_identity: string, run: () => Promise<TmuxResult>) => run(),
        attachInputInspection: () => {},
        checkInput: () => {
          if (targetChanged) throw new DeliveryGuardError("guard_target_changed", "The managed target changed.");
        },
      } as unknown as SeatDeliveryGuard;
      const result = await adapter.respawnPane("n1", "sh", {
        seatEnvironment: { set: { OPENRIG_SEAT_ENV_KEYS: "" }, remove: ["OLD"] },
      });

      expect(result).toMatchObject({ ok: false, code: "guard_target_changed" });
      expect(exec.mock.calls).toEqual([["tmux show-environment -g"]]);
    });

    it("retains ownership of new session values if the final seat environment marker write fails", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = adapterFor(exec);
      const sessionEnv = new Map([["OPENRIG_SEAT_ENV_KEYS", "OLD"]]);
      vi.spyOn(adapter, "setSessionEnv").mockImplementation(async (_target, key, value) => {
        if (key === "OPENRIG_SEAT_ENV_KEYS" && value === "ADDED") throw new Error("marker write failed");
        sessionEnv.set(key, value);
      });

      const result = await adapter.respawnPane("%3", "sh", {
        seatEnvironment: {
          pendingKeys: "OLD,ADDED",
          set: { ADDED: "new", OPENRIG_SEAT_ENV_KEYS: "ADDED" },
          remove: [],
        },
      });

      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("OPENRIG_SEAT_ENV_KEYS")] });
      expect(sessionEnv.get("ADDED")).toBe("new");
      expect(sessionEnv.get("OPENRIG_SEAT_ENV_KEYS")).toBe("OLD,ADDED");
      expect(exec.mock.calls.some(([command]) => command.includes("respawn-pane"))).toBe(true);
    });

    it("respawns the pane in place WITHOUT -k (retiree already exited; -k would CLEAR scrollback)", async () => {
      // Empirically (tmux 3.6a): respawn-pane -k CLEARS the pane's scrollback, defeating the money-proof.
      // The cutover terminates the retiree FIRST (graceful exit + remain-on-exit), then respawns the
      // now-dead pane with NO -k — which PRESERVES the predecessor history above the successor boot.
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = adapterFor(exec);

      await adapter.respawnPane("%3", "openrig-agent --resume tok");

      expect(exec.mock.calls.map((c) => c[0]).slice(0, 1)).toEqual(["tmux show-environment -g"]); expect(exec).toHaveBeenCalledTimes(2);
      expect(exec.mock.calls[1]![0]).toBe("tmux respawn-pane -t '%3' 'openrig-agent --resume tok'");
      expect(exec.mock.calls[1]![0]).not.toContain(" -k"); // -k clears scrollback — never used
    });

    it("with env + cwd injects -c and -e flags (successor self-identifies in the reused pane), command stays last", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = adapterFor(exec);

      await adapter.respawnPane("%3", "openrig-agent --resume tok", {
        cwd: "/w",
        env: { OPENRIG_NODE_ID: "node123", OPENRIG_SESSION_NAME: "dev-impl@rig" },
      });

      expect(exec.mock.calls.map((c) => c[0]).slice(0, 1)).toEqual(["tmux show-environment -g"]); expect(exec).toHaveBeenCalledTimes(2);
      expect(exec.mock.calls[1]![0]).toBe(
        "tmux respawn-pane -t '%3' -c '/w' -e 'OPENRIG_NODE_ID=node123' -e 'OPENRIG_SESSION_NAME=dev-impl@rig' 'openrig-agent --resume tok'",
      );
    });

    it("with NO command re-runs the pane's default login shell (omits the trailing command arg)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = adapterFor(exec);

      await adapter.respawnPane("%3", undefined, {
        cwd: "/w",
        env: { OPENRIG_SESSION_NAME: "dev-impl@rig" },
      });

      expect(exec.mock.calls.map((c) => c[0]).slice(0, 1)).toEqual(["tmux show-environment -g"]); expect(exec).toHaveBeenCalledTimes(2);
      expect(exec.mock.calls[1]![0]).toBe(
        "tmux respawn-pane -t '%3' -c '/w' -e 'OPENRIG_SESSION_NAME=dev-impl@rig'",
      );
    });

    it("classifies a write error (no server) as a failure", async () => {
      const adapter = adapterFor(mockExec({ "respawn-pane": { error: NO_SERVER_ERROR } }));
      const result = await adapter.respawnPane("%3", "cmd");
      expect(result.ok).toBe(false);
    });
  });

  describe("setRemainOnExit", () => {
    it("sets the pane-scoped remain-on-exit option so the pane survives the retiree's exit (for respawn)", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);
      await adapter.setRemainOnExit("%3", true);
      expect(exec.mock.calls[0]![0]).toBe("tmux set-option -p -t '%3' remain-on-exit on");
    });
    it("clears it with off", async () => {
      const exec = vi.fn<ExecFn>().mockResolvedValue("");
      const adapter = new TmuxAdapter(exec);
      await adapter.setRemainOnExit("%3", false);
      expect(exec.mock.calls[0]![0]).toBe("tmux set-option -p -t '%3' remain-on-exit off");
    });
  });

  describe("isPaneDead", () => {
    it("returns true when pane_dead is 1 (retiree has exited; pane held by remain-on-exit)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "1\n" } }));
      expect(await adapter.isPaneDead("%3")).toBe(true);
    });
    it("returns false when pane_dead is 0 (retiree still live)", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "0\n" } }));
      expect(await adapter.isPaneDead("%3")).toBe(false);
    });
    it("returns true when tmux proves the pane disappeared after TERM", async () => {
      const adapter = new TmuxAdapter(async () => { throw new Error("can't find pane: %3"); });
      expect(await adapter.isPaneDead("%3")).toBe(true);
    });
    it("returns true when the sole pane exit removes the tmux server", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { error: NO_SERVER_ERROR } }));
      expect(await adapter.isPaneDead("%3")).toBe(true);
    });
    it.each(["permission denied", "unrecognized tmux probe failure"])(
      "returns false (never throws) for unproven probe failure: %s",
      async (message) => {
        const adapter = new TmuxAdapter(async () => { throw new Error(message); });
        expect(await adapter.isPaneDead("%3")).toBe(false);
      },
    );
  });

  describe("signalPaneProcess", () => {
    const witness = { target: { session: "worker@test", pane: "%3", nodeId: "a" }, identity: "$1|42|100|%3",
      processes: { pid: 4242, startedAt: "fixture", group: 4300, rootGroup: 4242, members: new Map([[4300, "fixture"]]) } };
    /** The real adapter's standby witness reads, with only the pane pid and foreground group controlled. */
    const witnessExec = (calls: string[], identity = "$1|42|100|%3|0|worker@test|1|1") => vi.fn<ExecFn>(async cmd => {
      calls.push(cmd);
      if (cmd.includes("#{session_windows}")) return identity + "\n";
      if (cmd.includes("show-environment")) return "OPENRIG_NODE_ID=a\n";
      if (cmd.includes("#{pane_pid}")) return "4242\n";
      return "";
    });

    it.each(["TERM", "KILL"] as const)("signals the runner's own process group with standby %s, then the pane pid", async signal => {
      const calls: string[] = [];
      const adapter = new TmuxAdapter(witnessExec(calls));
      adapter.observeStandbyProcesses = async () => witness.processes;

      const result = await adapter.signalPaneProcess("%3", signal, witness);

      expect(result.ok).toBe(true);
      const groupIndex = calls.indexOf(`kill -${signal} -4300`);
      const pidIndex = calls.indexOf(`kill -${signal} 4242`);
      expect(groupIndex).toBeGreaterThanOrEqual(0);
      expect(groupIndex).toBeLessThan(pidIndex);
    });

    it("does not signal only the pane pid when the foreground group is unproven", async () => {
      const calls: string[] = [];
      const adapter = new TmuxAdapter(witnessExec(calls));
      adapter.standbyProcessCensus = async () => ({ permissionHiddenPids: [], rows: [
        { pid: 4242, ppid: 1, pgid: 4242, tpgid: -1, executableName: "sh", startedAt: "fixture", command: "sh" },
      ] });

      expect(await adapter.signalPaneProcess("%3", "TERM", witness)).toMatchObject({ ok: false, code: "standby_process_unconfirmed" });
      expect(calls.some(cmd => cmd.startsWith("kill "))).toBe(false);
    });

    it.each(["TERM", "KILL"] as const)("refuses standby %s when the pane changed before the signal", async signal => {
      const exec = witnessExec([], "$1|43|101|%3|0|worker@test|1|1");
      const adapter = new TmuxAdapter(exec);
      adapter.observeStandbyProcesses = async () => witness.processes;

      const result = await adapter.signalPaneProcess("%3", signal, witness);

      expect(result).toMatchObject({ ok: false, code: "guard_target_changed" });
      expect(exec.mock.calls.some(([cmd]) => cmd.startsWith("kill "))).toBe(false);
    });

    it("sends the given signal to the pane's foreground pid (graceful TERM / fallback KILL)", async () => {
      const calls: string[] = [];
      const exec = vi.fn<ExecFn>(async (cmd: string) => { calls.push(cmd); return cmd.includes("pane_pid") ? "4242\n" : ""; });
      const adapter = new TmuxAdapter(exec);
      const res = await adapter.signalPaneProcess("%3", "TERM");
      expect(res.ok).toBe(true);
      expect(calls.some((c) => c.includes("#{pane_pid}") && c.includes("'%3'"))).toBe(true);
      expect(calls).toContain("kill -TERM 4242");
    });
    it("returns a failure (no throw) when the pane pid is unavailable", async () => {
      const adapter = new TmuxAdapter(mockExec({ "display-message": { stdout: "\n" } }));
      const res = await adapter.signalPaneProcess("%3", "KILL");
      expect(res.ok).toBe(false);
    });
  });
});

describe("TmuxAdapter pane-local options (in-place restart)", () => {
  it("reads a pane's own option exactly: unset is null, an empty value stays empty, spaces are kept", async () => {
    const outputs: Record<string, string> = { "remain-on-exit": "", "@empty": "\n", "@spaced": "  on \n" };
    const adapter = new TmuxAdapter(async (cmd) => outputs[cmd.split(" ").at(-1)!.replace(/'/g, "")] ?? "");
    expect(await adapter.getPaneLocalOption("%1", "remain-on-exit")).toBeNull();
    expect(await adapter.getPaneLocalOption("%1", "@empty")).toBe("");
    expect(await adapter.getPaneLocalOption("%1", "@spaced")).toBe("  on ");
  });

  it("an unreadable option is undefined, and restoring null unsets the pane's own value", async () => {
    const calls: string[] = [];
    const failing = new TmuxAdapter(async () => { throw new Error("no server"); });
    expect(await failing.getPaneLocalOption("%1", "remain-on-exit")).toBeUndefined();
    const adapter = new TmuxAdapter(async (cmd) => { calls.push(cmd); return ""; });
    expect(await adapter.restorePaneOption("%1", "remain-on-exit", null)).toEqual({ ok: true });
    expect(await adapter.restorePaneOption("%1", "remain-on-exit", "on")).toEqual({ ok: true });
    expect(calls.map((cmd) => cmd.replace(/'/g, ""))).toEqual([
      "tmux set-option -p -u -t %1 remain-on-exit",
      "tmux set-option -p -t %1 remain-on-exit on",
    ]);
  });
});

describe("staged files", () => {
  // Every file the adapter stages (launch scripts, environment files, the scope marker, private configs, paste buffers)
  // takes its name from tmpName.
  it("are staged in the OpenRig home's runtime folder, created owner-only, and keep their mode and cleanup", async () => {
    const home = mkdtempSync(join(tmpdir(), "tmux-staging-home-"));
    vi.stubEnv("OPENRIG_HOME", home);
    try {
      const files = defaultTmuxFileOps();
      const file = files.tmpName();
      expect(dirname(file)).toBe(join(home, "run", "tmux-staging"));
      expect(tmuxStagingDir()).toBe(dirname(file));
      expect(isStagedSendScriptPath(file)).toBe(true);
      // The folder is made by the write, inside the caller's error handling.
      expect(existsSync(dirname(file))).toBe(false);
      await files.writeFile(file, "exec true\n", { mode: 0o600, flag: "wx" });
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      await files.unlink(file);
      expect(existsSync(file)).toBe(false);
      expect(files.tmpName()).not.toBe(file);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("are staged at an absolute path when the OpenRig home is given relative, as run/seat-bin resolves it", async () => {
    const home = mkdtempSync(join(tmpdir(), "tmux-staging-relative-"));
    vi.stubEnv("OPENRIG_HOME", relative(process.cwd(), home));
    try {
      const files = defaultTmuxFileOps();
      const file = files.tmpName();
      expect(dirname(file)).toBe(resolve(home, "run", "tmux-staging"));
      expect(isStagedSendScriptPath(file)).toBe(true);
      await files.writeFile(file, "exec true\n", { mode: 0o600, flag: "wx" });
      expect(existsSync(file)).toBe(true);
      await files.unlink(file);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// #4258 (the maintainer's round 2, item 1): signalPaneRuntime says when it actually attempts the kill, past every check,
// so a failed kill (which may have reached the process) is told apart from a refusal (nothing sent). signalChecked rests
// on this; these run the real adapter, with only its exec and seat guard faked.
describe("TmuxAdapter.signalPaneRuntime: when the signal is attempted", () => {
  const TARGET = { nodeId: "n1", session: "dev@rig", occupant: "o1", pane: "%1" };
  function guarded(opts: { killFails?: boolean; guardRefuses?: boolean }) {
    const exec = vi.fn<ExecFn>(async (cmd: string) => {
      if (cmd.startsWith("tmux list-panes")) return "%1|0|/w|80|24|1\n";
      if (cmd.startsWith("kill ") && opts.killFails) throw new Error(`Command failed: ${cmd}\nkill: injected failure`);
      return "";
    });
    const checkInput = vi.fn(() => { if (opts.guardRefuses) throw new DeliveryGuardError("guard_target_changed", "The seat's target changed; no input written."); });
    const adapter = new TmuxAdapter(exec);
    adapter.deliveryGuard = {
      maybeTarget: () => TARGET, target: () => TARGET, ownsLifecycle: () => false, needsInputCheck: () => false, checkInput,
      input: (_name: string, fn: () => Promise<unknown>) => fn(), attachInputInspection: () => {},
    } as unknown as SeatDeliveryGuard;
    const kills = () => exec.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith("kill "));
    return { adapter, checkInput, kills };
  }

  it("a kill that fails after every check was attempted: onAttempt fires, and signalChecked reports signal_unknown", async () => {
    const g = guarded({ killFails: true });
    const attempt = vi.fn();
    expect((await g.adapter.signalPaneRuntime("dev@rig", 4242, "TERM", async () => true, attempt)).ok).toBe(false);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(g.kills()).toEqual(["kill -TERM 4242"]);
    expect(await signalChecked(guarded({ killFails: true }).adapter, "dev@rig", 4242, "TERM", undefined, async () => true))
      .toMatchObject({ ok: false, why: "signal_unknown", message: expect.stringContaining("was attempted after its check held") });
  });

  it("the guard's last check refusing after ours held sends nothing: onAttempt doesn't fire, and it's a refusal", async () => {
    const g = guarded({ guardRefuses: true });
    const attempt = vi.fn();
    expect(await g.adapter.signalPaneRuntime("dev@rig", 4242, "TERM", async () => true, attempt)).toMatchObject({ ok: false, code: "guard_target_changed" });
    expect(g.checkInput).toHaveBeenCalled();
    expect(attempt).not.toHaveBeenCalled();
    expect(g.kills()).toEqual([]);
    const refused = await signalChecked(guarded({ guardRefuses: true }).adapter, "dev@rig", 4242, "TERM", undefined, async () => true);
    expect(refused).toMatchObject({ ok: false, why: "guard", message: expect.stringContaining("nothing was sent") });
  });

  // The maintainer's round 4, item 1: the adapter can refuse before it calls our check at all.
  it("the adapter refusing before our check (another pane now) is the guard's result, with its message, not another process", async () => {
    const exec = vi.fn<ExecFn>(async (cmd: string) => cmd.startsWith("tmux list-panes") ? "%2|0|/w|80|24|1\n" : "");
    const adapter = new TmuxAdapter(exec);
    adapter.deliveryGuard = {
      maybeTarget: () => TARGET, target: () => TARGET, ownsLifecycle: () => false, needsInputCheck: () => false, checkInput: vi.fn(),
      input: (_name: string, fn: () => Promise<unknown>) => fn(), attachInputInspection: () => {},
    } as unknown as SeatDeliveryGuard;
    const still = vi.fn(async () => true);
    const result = await signalChecked(adapter, "dev@rig", 4242, "TERM", undefined, still);
    expect(result).toMatchObject({ ok: false, why: "guard", message: expect.stringContaining("Managed pane identity unavailable or changed") });
    expect(result).toMatchObject({ message: expect.stringContaining("before its check") });
    expect(still).not.toHaveBeenCalled();
    expect(exec.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith("kill "))).toEqual([]);
  });

  it("our check finding another process: why process, nothing sent", async () => {
    const g = guarded({});
    expect(await signalChecked(g.adapter, "dev@rig", 4242, "TERM", undefined, async () => false)).toMatchObject({ ok: false, why: "process" });
    expect(g.kills()).toEqual([]);
  });

  it("our own check refusing sends nothing and attempts nothing", async () => {
    const g = guarded({});
    const attempt = vi.fn();
    expect(await g.adapter.signalPaneRuntime("dev@rig", 4242, "TERM", async () => false, attempt)).toMatchObject({ ok: false, code: "process_changed" });
    expect(attempt).not.toHaveBeenCalled();
    expect(g.kills()).toEqual([]);
  });

  it("a kill that goes: onAttempt fired once, before it", async () => {
    const g = guarded({});
    const attempt = vi.fn();
    expect(await g.adapter.signalPaneRuntime("dev@rig", 4242, "KILL", async () => true, attempt)).toEqual({ ok: true });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(g.kills()).toEqual(["kill -KILL 4242"]);
  });
});
