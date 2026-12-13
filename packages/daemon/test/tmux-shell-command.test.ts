import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refuseEnterDuringLaunch } from "./helpers/launch-cleanup-guard.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { TmuxAdapter, defaultTmuxFileOps, type TmuxFileOps } from "../src/adapters/tmux.js";

/** Capture staged scripts and tmux requests without writing into a live pane. */
function fixture(fail?: string, scriptPath = "/tmp/launch 'quoted'.sh", screen?: (typed: string) => string, baseline = "$ ") {
  const files = new Map<string, string>();
  let names = 0;
  const fileOps: TmuxFileOps = {
    tmpName: () => names++ === 0 ? scriptPath : "/tmp/paste.txt",
    bufferName: () => "buffer",
    writeFile: vi.fn(async (path, text) => { files.set(path, text); }),
    unlink: vi.fn(async path => { files.delete(path); }),
  };
  const commands: string[] = [];
  const exec = vi.fn(async (command: string) => {
    commands.push(command);
    if (fail && command.includes(fail)) throw new Error("transport refused");
    if (command.includes("#{pane_current_command}")) return "bash";
    if (command.includes("capture-pane")) {
      const typed = vi.mocked(fileOps.writeFile).mock.calls.at(-1)?.[1];
      if (!typed || typed.startsWith("/bin/rm ")) return baseline + "\n";
      return screen?.(typed) ?? `$ ${typed}\n`;
    }
    return "";
  });
  return { adapter: new TmuxAdapter(exec, fileOps), fileOps, files, commands, scriptPath };
}

describe("shell launch transport", () => {
  it.each(["missing", "nonzero"])("keeps sourced launch alive with errexit when PATH rm is %s", async failure => {
    const root = mkdtempSync(join(tmpdir(), "launch-cleanup-failure-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      if (failure === "nonzero") writeFileSync(join(bin, "rm"), "#!/bin/sh\nexit 72\n", { mode: 0o755 });
      const f = fixture(undefined, join(root, "launch 'quoted'.sh"));
      expect(await f.adapter.sendShellCommand("pane", "/bin/sh -c 'printf launched'", undefined, { sourceInPane: true })).toEqual({ ok: true });
      writeFileSync(f.scriptPath, f.files.get(f.scriptPath)!, { mode: 0o600 });
      const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
      expect(execFileSync("/bin/sh", ["-ec", invocation], {
        encoding: "utf8", env: { ...process.env, PATH: bin },
      })).toBe("launched");
      // Systems with /bin/rm retain the previous cleanup route; otherwise the payload still runs.
      expect(existsSync(f.scriptPath)).toBe(!existsSync("/bin/rm"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { sourceInPane: false, execInScript: false },
    { sourceInPane: true, execInScript: false },
    { sourceInPane: false, execInScript: true },
  ])("prefers absolute cleanup and uses PATH when unavailable before launching (%j)", async options => {
    const root = mkdtempSync(join(tmpdir(), "launch-cleanup-"));
    try {
      const bin = join(root, "bin");
      const marker = join(root, "rm-arguments");
      const retained = join(root, "retained.txt");
      mkdirSync(bin);
      writeFileSync(retained, "keep me");
      const realRm = execFileSync("/bin/sh", ["-c", "command -v rm"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "rm"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(marker)}\nexec ${shellQuote(realRm)} "$@"\n`, { mode: 0o755 });
      const f = fixture(undefined, join(root, "launch 'quoted'.sh"));
      expect(await f.adapter.sendShellCommand("pane", "/bin/sh -c 'printf launched'", undefined, options)).toEqual({ ok: true });
      writeFileSync(f.scriptPath, f.files.get(f.scriptPath)!, { mode: 0o600 });
      const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
      // A sourced script inherits functions; the PATH fallback must bypass them.
      expect(execFileSync("/bin/sh", ["-c", `rm() { return 97; }; ${invocation}`], {
        encoding: "utf8", env: { ...process.env, PATH: bin },
      })).toBe("launched");
      expect(existsSync(marker)).toBe(!existsSync("/bin/rm"));
      if (!existsSync("/bin/rm")) expect(readFileSync(marker, "utf8")).toBe(`-f\n--\n${f.scriptPath}\n`);
      expect(existsSync(f.scriptPath)).toBe(false);
      expect(readFileSync(retained, "utf8")).toBe("keep me");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["fish", "-fish"])("selects fish sourcing or the older-fish sh fallback before launching (%s)", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    const command = `OPENRIG_HOME='/instance' PATH='/rig/bin':"$PATH" claude --model '${"m".repeat(4096)}'`;
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    const quotedPath = shellQuote(f.scriptPath);
    expect(invocation).toBe(`if eval 'OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :'; source ${quotedPath}; else; /bin/sh ${quotedPath}; end`);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- '/tmp/launch '\"'\"'quoted'\"'\"'.sh' 2>/dev/null || command rm -f -- '/tmp/launch '\"'\"'quoted'\"'\"'.sh' || true\n${command}\n`);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it.each(["fish", "bash"])("runs a POSIX-only script under a POSIX shell in a %s pane: sh for fish, sourced otherwise", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true, posix: true })).toEqual({ ok: true });
    const quotedPath = shellQuote(f.scriptPath);
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(shell === "fish" ? `/bin/sh ${quotedPath}` : `( . ${quotedPath} )`);
  });

  it("uses only the existing sh dependency for the fish capability probe", async () => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    const probe = invocation.match(/^if eval '([^']+)';/)?.[1];
    expect(probe).toBe("OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :");
    expect(execFileSync("/bin/sh", ["-c", probe!], { encoding: "utf8" })).toBe("");
  });

  it.each([214, 215])("respects the input bound at a %i-byte quoted fish staging path", async quotedBytes => {
    const f = fixture(undefined, "/tmp/" + "p".repeat(quotedBytes - 7));
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(Buffer.byteLength(shellQuote(f.scriptPath))).toBe(quotedBytes);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    if (quotedBytes === 214) {
      expect(invocation).toContain("OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :");
      expect(Buffer.byteLength(invocation)).toBe(512);
    } else {
      expect(invocation).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
      expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    }
  });

  it.each(["pair\\\\backslashes", "trailing\\", "quote\\'backslash"])("keeps a backslash payload on sh without changing its value (%s)", async value => {
    const root = mkdtempSync(join(tmpdir(), "fish-staging-"));
    try {
      const f = fixture(undefined, join(root, "launch.sh"));
      vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
      const command = `VALUE=${shellQuote(value)} /bin/sh -c 'printf %s "$VALUE"'`;
      expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
      expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
      // Execute the selected POSIX payload with a real shell, not a quoting model.
      expect(execFileSync("/bin/sh", ["-c", f.files.get(f.scriptPath)!], { encoding: "utf8" })).toBe(value);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the existing sh invocation for a backslash staging path", async () => {
    const f = fixture(undefined, "/tmp/launch\\\\tail\\");
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- ${shellQuote(f.scriptPath)} 2>/dev/null || command rm -f -- ${shellQuote(f.scriptPath)} || true\nclaude\n`);
  });

  it("keeps the short sh invocation when fish fallback syntax would exceed the input bound", async () => {
    const f = fixture(undefined, "/tmp/" + "p".repeat(240));
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    expect(invocation).toBe(`/bin/sh ${shellQuote(f.scriptPath)}`);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
  });

  it("keeps ordinary staging unchanged in fish without sourceInPane", async () => {
    const f = fixture();
    const paneCommand = vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue("fish");
    expect(await f.adapter.sendShellCommand("pane", "codex")).toEqual({ ok: true });
    expect(paneCommand).not.toHaveBeenCalled();
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(`/bin/sh '/tmp/launch '\"'\"'quoted'\"'\"'.sh'`);
  });

  it.each(["nu", "unknown", "pwsh", null])("retains /bin/sh staging when the pane reports %s", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(`/bin/sh '/tmp/launch '\"'\"'quoted'\"'\"'.sh'`);
  });

  it("retains /bin/sh staging when the pane command read fails", async () => {
    const f = fixture("display-message");
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(`/bin/sh '/tmp/launch '\"'\"'quoted'\"'\"'.sh'`);
  });

  it.each(["bash", "zsh", "sh", "dash", "ksh", "-bash"])("retains subshell sourcing for a reported POSIX shell (%s)", async shell => {
    const f = fixture();
    vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, { sourceInPane: true })).toEqual({ ok: true });
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]).toBe(`( . '/tmp/launch '\"'\"'quoted'\"'\"'.sh' )`);
  });

  it("keeps long PATH/quoted arguments out of terminal input and retains script until consumption", async () => {
    const f = fixture();
    const command = `env PATH='${"p".repeat(4096)}' codex -s workspace-write resume 'same-native-id' -m 'chosen-model'`;
    expect(await f.adapter.sendShellCommand("pane", command)).toEqual({ ok: true });
    expect(f.fileOps.writeFile).toHaveBeenNthCalledWith(1, f.scriptPath,
      `/bin/rm -f -- '/tmp/launch '\"'\"'quoted'\"'\"'.sh' 2>/dev/null || command rm -f -- '/tmp/launch '\"'\"'quoted'\"'\"'.sh' || true\n${command}\n`, { mode: 0o600, flag: "wx" });
    const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    expect(invocation).toBe(`/bin/sh '/tmp/launch '\"'\"'quoted'\"'\"'.sh'`);
    expect(f.files.get(f.scriptPath)).toContain(command);
    expect(f.files.has("/tmp/paste.txt")).toBe(false);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it("says a staged launch is unread until the pane's shell runs its script", async () => {
    const root = mkdtempSync(join(tmpdir(), "launch-unread-"));
    try {
      const f = fixture(undefined, join(root, "launch.sh"));
      expect(f.adapter.stagedLaunchUnread("pane")).toBe(false);
      expect(await f.adapter.sendShellCommand("pane", "true", undefined, { sourceInPane: true })).toEqual({ ok: true });
      writeFileSync(f.scriptPath, f.files.get(f.scriptPath)!, { mode: 0o600 }); // the staged script, as on disk
      // A new pane's shell still running its startup files hasn't read the launch typed into it.
      expect(f.adapter.stagedLaunchUnread("pane")).toBe(true);
      expect(f.adapter.stagedLaunchUnread("other")).toBe(false);
      // The shell reads the launch: the script's first step removes it.
      execFileSync("/bin/sh", ["-c", vi.mocked(f.fileOps.writeFile).mock.calls[1]![1]]);
      expect(existsSync(f.scriptPath)).toBe(false);
      expect(f.adapter.stagedLaunchUnread("pane")).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // #3843: the line typed to run a staged launch names its script, unique to the launch, so it marks the launch in the pane
  // and a resume can tell its own "No conversation found" (below that line) from an earlier launch's (above it). It's kept
  // after the shell reads the launch.
  it("keeps the exact line it typed to run a staged launch, after the shell reads it, until the next launch", async () => {
    const root = mkdtempSync(join(tmpdir(), "launch-line-"));
    try {
      const f = fixture(undefined, join(root, "launch 'quoted'.sh"));
      expect(f.adapter.stagedLaunchTypedLine("pane")).toBeUndefined();
      expect(await f.adapter.sendShellCommand("pane", "true", undefined, { sourceInPane: true })).toEqual({ ok: true });
      const typed = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
      expect(typed).toBe(`( . ${shellQuote(f.scriptPath)} )`);
      expect(f.adapter.stagedLaunchTypedLine("pane")).toBe(typed);
      expect(f.adapter.stagedLaunchTypedLine("other")).toBeUndefined();
      writeFileSync(f.scriptPath, f.files.get(f.scriptPath)!, { mode: 0o600 });
      expect(f.adapter.stagedLaunchUnread("pane")).toBe(true);
      execFileSync("/bin/sh", ["-c", typed]);
      // Read: no longer unread, and still kept.
      expect(f.adapter.stagedLaunchUnread("pane")).toBe(false);
      expect(f.adapter.stagedLaunchTypedLine("pane")).toBe(typed);
      // The next staged launch to the target replaces it; one sent inline leaves none.
      expect(await f.adapter.sendShellCommand("pane", "true", undefined, { sourceInPane: true })).toEqual({ ok: true });
      expect(f.adapter.stagedLaunchTypedLine("pane")).toBe("( . '/tmp/paste.txt' )");
      expect(await f.adapter.sendShellCommand("pane", "true", undefined, { stageIfLong: true })).toEqual({ ok: true });
      expect(f.adapter.stagedLaunchTypedLine("pane")).toBeUndefined();
      expect(f.adapter.stagedLaunchUnread("pane")).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ["/bin/sh", {}, undefined],
    ["fish", { sourceInPane: true }, "fish"],
  ] as const)("keeps the %s form of the typed line exactly as typed", async (_label, options, shell) => {
    const f = fixture();
    if (shell) vi.spyOn(f.adapter, "getPaneCommand").mockResolvedValue(shell);
    expect(await f.adapter.sendShellCommand("pane", "claude", undefined, options)).toEqual({ ok: true });
    const typed = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    expect(typed).toContain(shellQuote(f.scriptPath));
    expect(f.adapter.stagedLaunchTypedLine("pane")).toBe(typed);
  });

  it("keeps the line the default staging types, naming its script", async () => {
    const files = new Map<string, string>();
    const fileOps: TmuxFileOps = { ...defaultTmuxFileOps(), writeFile: vi.fn(async (path, text) => { files.set(path, text); }), unlink: vi.fn(async () => {}) };
    const adapter = new TmuxAdapter(vi.fn(async (command: string) => command.includes("#{pane_current_command}") ? "zsh" : ""), fileOps);
    expect(await adapter.sendShellCommand("pane", "true", undefined, { sourceInPane: true })).toEqual({ ok: true });
    const [script] = [...files.keys()].filter(path => path.endsWith(".txt") && files.get(path)!.startsWith("/bin/rm"));
    expect(script!.split("/").pop()).toMatch(/^openrig-tmux-send-\d+-[0-9a-f-]{36}\.txt$/);
    expect(adapter.stagedLaunchTypedLine("pane")).toBe(`( . '${script}' )`);
  });

  it("sources a long classic command in a pane-shell subshell using the same short-input bound", async () => {
    const f = fixture();
    const command = `OPENRIG_HOME='/instance' claude --model '${"m".repeat(4096)}'`;
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { sourceInPane: true })).toEqual({ ok: true });
    const invocation = vi.mocked(f.fileOps.writeFile).mock.calls[1]![1];
    expect(invocation).toBe(`( . '/tmp/launch '\"'\"'quoted'\"'\"'.sh' )`);
    expect(Buffer.byteLength(invocation)).toBeLessThan(512);
    expect(f.files.get(f.scriptPath)).toBe(`/bin/rm -f -- '/tmp/launch '\"'\"'quoted'\"'\"'.sh' 2>/dev/null || command rm -f -- '/tmp/launch '\"'\"'quoted'\"'\"'.sh' || true\n${command}\n`);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it.each(["load-buffer", "paste-buffer", "'Enter'"].flatMap(failure => [
    { failure, sourceInPane: false }, { failure, sourceInPane: true },
  ]))("removes the unconsumed script when $failure fails (source=$sourceInPane)", async ({ failure, sourceInPane }) => {
    const f = fixture(failure);
    expect(await f.adapter.sendShellCommand("pane", "inert launch", undefined, { sourceInPane })).toMatchObject({ ok: false });
    expect(f.files.size).toBe(0);
    expect(f.commands.some(command => command.endsWith("'C-c'"))).toBe(failure === "'Enter'");
    expect(f.commands.some(command => command.endsWith("'Enter'"))).toBe(failure === "'Enter'");
  });

  describe("when the caller's check refuses the Enter after the invocation was pasted", () => {
    // The check passes for the paste and refuses the Enter that follows it, as a selection that changed in between does.
    const refusingAfterPaste = () => { let calls = 0; return () => { if (++calls > 1) throw new Error("selection changed"); }; };
    const withdrawn = (f: ReturnType<typeof fixture>) => f.commands.some(command => command.endsWith("'C-c'"));
    const entered = (f: ReturnType<typeof fixture>) => f.commands.some(command => command.endsWith("'Enter'"));

    it.each(["unchanged", "prefix edit", "edit during lookup"])("checks the complete input after pane lookup: %s", async scenario => {
      let prefix = scenario === "prefix edit" ? "mine " : "";
      const f = fixture(undefined, undefined, typed => `$ ${prefix}${typed}\n`);
      const check = refuseEnterDuringLaunch(f.adapter, () => {
        if (scenario === "edit during lookup") prefix = "mine ";
      });
      const result = await f.adapter.sendShellCommand("pane", "inert launch", check);
      expect(withdrawn(f)).toBe(scenario === "unchanged");
      expect(result).toMatchObject({ ok: false, message: scenario === "unchanged" ? "selection changed" : expect.stringContaining("remains in the pane") });
    });

    it.each(["$ mine ", "$ mine $ ", "custom> "])("leaves an unverified pre-paste line alone: %s", async baseline => {
      const f = fixture(undefined, undefined, typed => baseline + typed + "\n", baseline);
      const result = await f.adapter.sendShellCommand("pane", "inert launch", refusingAfterPaste());
      expect(withdrawn(f)).toBe(false);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("remains in the pane") });
    });

    it("clears the typed invocation while the pane's input is still exactly it", async () => {
      const f = fixture(undefined, undefined, typed => `$ ${typed}\n`);
      const result = await f.adapter.sendShellCommand("pane", "inert launch", refusingAfterPaste());
      expect(result).toMatchObject({ ok: false, message: "selection changed" });
      expect(withdrawn(f)).toBe(true);
      expect(entered(f)).toBe(false);
      expect(f.files.size).toBe(0);
    });

    it.each([true, false])("warns about a remaining command without claiming removal (inline: %s)", async (inline) => {
      const f = fixture("'C-c'", undefined, typed => `$ ${inline ? "inert launch" : typed}\n`);
      if (!inline) vi.mocked(f.fileOps.unlink).mockImplementation(async path => {
        if (path === f.scriptPath) throw new Error("busy");
        f.files.delete(path);
      });
      const result = await f.adapter.sendShellCommand("pane", "inert launch", refusingAfterPaste(), { stageIfLong: inline });
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("remains in the pane's input") });
      expect(result).not.toMatchObject({ message: expect.stringContaining("was removed") });
      expect(result).toMatchObject({ message: expect.stringContaining("Pressing Enter may run it") });
      expect(f.files.has(f.scriptPath)).toBe(!inline);
    });

    it("clears an invocation the pane wrapped over two lines", async () => {
      const f = fixture(undefined, undefined, typed => `$ ${typed.slice(0, 20)}\n${typed.slice(20)}\n`);
      await f.adapter.sendShellCommand("pane", "inert launch", refusingAfterPaste());
      expect(withdrawn(f)).toBe(true);
    });

    it.each([
      ["the pane's input is not exactly it any more", undefined, (typed: string) => `$ ${typed} and more\n`, "no longer exactly"],
      ["the pane can't be read", undefined, () => "", "no longer exactly"],
      ["the clearing key is refused", "'C-c'", (typed: string) => `$ ${typed}\n`, "transport refused"],
    ])("sends no further key and reports that the invocation remains when %s", async (_name, fail, screen, why) => {
      const f = fixture(fail, undefined, screen);
      const result = await f.adapter.sendShellCommand("pane", "inert launch", refusingAfterPaste());
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("selection changed") });
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining(why) });
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("remains in the pane's input") });
      expect(withdrawn(f)).toBe(fail === "'C-c'");
      expect(entered(f)).toBe(false);
      expect(f.files.size).toBe(0);
    });
  });

  it("refuses an oversized bootstrap path before writing or sending", async () => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    expect(await f.adapter.sendShellCommand("pane", "codex")).toMatchObject({ ok: false, code: "launch_path_too_long" });
    expect(f.fileOps.writeFile).not.toHaveBeenCalled();
    expect(f.commands).toEqual([]);
  });

  it.each([513, 1023])("falls back to direct Pi input for a %i-byte command under a long TMPDIR", async bytes => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    const command = "é".repeat((bytes - 1) / 2) + "x";
    expect(Buffer.byteLength(command, "utf8")).toBe(bytes);
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { stageIfLong: true, execInScript: true }))
      .toEqual({ ok: true });
    expect(f.fileOps.writeFile).toHaveBeenCalledOnce();
    expect(vi.mocked(f.fileOps.writeFile).mock.calls[0]![1]).toBe(command);
    expect(f.commands.at(-1)).toBe("tmux send-keys -t 'pane' 'Enter'");
  });

  it("refuses a 1024-byte Pi command when its staged invocation exceeds the bound", async () => {
    const f = fixture(undefined, "/tmp/" + "a".repeat(512));
    const command = "é".repeat(512);
    expect(Buffer.byteLength(command, "utf8")).toBe(1024);
    expect(await f.adapter.sendShellCommand("pane", command, undefined, { stageIfLong: true, execInScript: true }))
      .toMatchObject({ ok: false, code: "launch_path_too_long" });
    expect(f.fileOps.writeFile).not.toHaveBeenCalled();
    expect(f.commands).toEqual([]);
  });

  it("does not remove a preexisting file when exclusive creation fails", async () => {
    const f = fixture();
    f.files.set(f.scriptPath, "retained bytes");
    vi.mocked(f.fileOps.writeFile).mockRejectedValueOnce(new Error("EEXIST"));
    expect(await f.adapter.sendShellCommand("pane", "codex")).toMatchObject({ ok: false });
    expect(f.files.get(f.scriptPath)).toBe("retained bytes");
    expect(f.fileOps.unlink).not.toHaveBeenCalled();
    expect(f.commands).toEqual([]);
  });
});
