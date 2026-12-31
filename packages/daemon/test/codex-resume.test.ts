import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { describe, it, expect, vi } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { codexCommandResumeToken } from "../src/domain/native-process-lineage.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";

vi.mock("../src/domain/readiness-timeout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/domain/readiness-timeout.js")>()),
  resolveCodexPrereviewWindowSeconds: vi.fn(() => 45),
}));

const CODEX_FLOOR_EFFECT = {
  runtime: "codex",
  axis: "sandbox",
  state: "observed",
  value: "workspace-write",
  reason: "emitted_launch_arguments",
} as const;

function mockTmux(overrides?: {
  sendText?: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys?: (target: string, keys: string[]) => Promise<TmuxResult>;
  getPaneCommand?: (target: string) => Promise<string | null>;
  capturePaneContent?: (target: string, lines?: number) => Promise<string | null>;
}) {
  const tmux = {
    sendText: overrides?.sendText ?? vi.fn(async () => ({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? vi.fn(async () => ({ ok: true as const })),
    // A ready prompt corroborates the foreground process; process name alone is insufficient.
    getPaneCommand: overrides?.getPaneCommand ?? vi.fn(async () => "codex"),
    capturePaneContent: overrides?.capturePaneContent ?? vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [],
    hasSession: async () => false,
  } as unknown as TmuxAdapter;
  return mockShellCommand(tmux);
}

describe("CodexResumeAdapter", () => {
  describe("canResume", () => {
    it("codex_id + token -> true", () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      expect(adapter.canResume("codex_id", "uuid-123")).toBe(true);
    });

    it("codex_last WITHOUT token -> true", () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      expect(adapter.canResume("codex_last", null)).toBe(true);
    });

    it("no token + not codex_last -> false", () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      expect(adapter.canResume("codex_id", null)).toBe(false);
    });

    it("claude_name -> false (cross-harness)", () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      expect(adapter.canResume("claude_name", "token")).toBe(false);
    });
  });

  describe("resume", () => {
    it("codex_id: sendText then sendKeys Enter", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux);

      await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(sendText).toHaveBeenCalledOnce();
      expect(sendText.mock.calls[0]![0]).toBe("r99-demo1-impl");
      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume 'uuid-123' -C '/repo'");
      expect(sendKeys).toHaveBeenCalledOnce();
      expect(sendKeys.mock.calls[0]![1]).toEqual(["Enter"]);
      expect(sendText.mock.invocationCallOrder[0]).toBeLessThan(sendKeys.mock.invocationCallOrder[0]!);
    });

    it("launch.codex_login_shell on: the legacy resume keeps Codex's own login shells", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys: vi.fn(async () => ({ ok: true as const })) });
      const adapter = new CodexResumeAdapter(tmux, { codexLoginShell: () => true });
      await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' resume 'uuid-123' -C '/repo'");
    });

    it("0.5.2-07: a SPEC-pinned model threads -m onto the legacy codex resume command", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux);

      await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", null, undefined, "gpt-5.4-cheap");

      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' -m 'gpt-5.4-cheap' resume 'uuid-123' -C '/repo'");
    });

    it("#75: reasoning effort threads -c model_reasoning_effort onto the legacy codex resume command", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux);

      await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", null, undefined, "gpt-5.4-cheap", "high");

      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' -m 'gpt-5.4-cheap' -c 'model_reasoning_effort=\"high\"' resume 'uuid-123' -C '/repo'");
    });

    // A seat whose saved directory differs from the one its conversation was recorded in (rig seat set-cwd) would otherwise
    // meet Codex's own "Working directory" picker; -C names the restore's directory, after the conversation id.
    it("a restore names its directory with -C after the conversation id, so a spaced path still leaves the id readable", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      await new CodexResumeAdapter(mockTmux({ sendText })).resume("r99-demo1-impl", "codex_id", "uuid-123", "/work/seat dir");
      const command = (sendText.mock.calls[0] as unknown as [string, string])[1];
      expect(command).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume 'uuid-123' -C '/work/seat dir'");
      expect(codexCommandResumeToken(command.replace(/'/g, ""))).toBe("uuid-123");
    });

    it("codex_last: sendText posture-preserving codex -s workspace-write resume --last -C '/repo'", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockTmux({ sendText, sendKeys });
      const adapter = new CodexResumeAdapter(tmux);

      await adapter.resume("r99-demo1-impl", "codex_last", null, "/repo");

      expect(sendText).toHaveBeenCalledOnce();
      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume --last -C '/repo'");
      expect(sendKeys).toHaveBeenCalledOnce();
    });

    it("returns { ok: true } on success", async () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
    });

    it("returns { ok: false, code: 'resume_failed' } on failure", async () => {
      const sendText = vi.fn(async () => ({ ok: false as const, code: "session_not_found", message: "err" }));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText }));
      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_failed");
    });

    it("resume_type=none -> { ok: false, code: 'no_resume' }", async () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      const result = await adapter.resume("r99-demo1-impl", "none", null, "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_resume");
    });

    it("no token + not codex_last -> { ok: false, code: 'no_resume' }", async () => {
      const adapter = new CodexResumeAdapter(mockTmux());
      const result = await adapter.resume("r99-demo1-impl", "codex_id", null, "/repo");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_resume");
    });

    it("shell-sensitive token is quoted in command", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }));

      await adapter.resume("r99-demo1-impl", "codex_id", "uuid; rm -rf /", "/repo");

      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume 'uuid; rm -rf /' -C '/repo'");
    });

    it("profile-bearing resume uses -p flag after preflight passes", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const exec = vi.fn(async () => "[my-profile]\n");
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { exec });

      await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", "my-profile");

      expect(exec).toHaveBeenCalled();
      expect(sendText.mock.calls[0]![1]).toBe("codex -p 'my-profile' '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false' resume 'uuid-123' -C '/repo'");
    });

    // A restored seat keeps its own topology folder (its LEARNED.md and recap) writable on the plain floor. A named
    // profile isn't checked for read-only here, and Codex refuses a writable root under one, so it gets none.
    it("a restore on the plain floor adds the seat's own folder after the conversation id; a named profile adds none", async () => {
      const prepareSeatFolder = vi.fn(() => "/topology/rigs/demo/seats/r99-demo1-impl");
      const sendText = vi.fn(async () => ({ ok: true as const }));
      await new CodexResumeAdapter(mockTmux({ sendText }), { prepareSeatFolder })
        .resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
      expect(prepareSeatFolder).toHaveBeenCalledWith("r99-demo1-impl");
      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume 'uuid-123' -C '/repo' --add-dir '/topology/rigs/demo/seats/r99-demo1-impl'");

      const profileText = vi.fn(async () => ({ ok: true as const }));
      const profileFolder = vi.fn(() => "/topology/rigs/demo/seats/r99-demo1-impl");
      await new CodexResumeAdapter(mockTmux({ sendText: profileText }), { prepareSeatFolder: profileFolder, exec: vi.fn(async () => "[my-profile]\n") })
        .resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", "my-profile");
      expect(profileText.mock.calls[0]![1]).not.toContain("--add-dir");
      expect(profileFolder).not.toHaveBeenCalled();
    });

    // #2000 gave fresh, resume and fork launches the git metadata dirs; a seat without a pod restores through this adapter,
    // so it needs them too, or it can't commit. Same floor as the seat folder, and the git dirs come first.
    it("a restore on the plain floor adds the git dirs, then the seat folder, after the conversation id; a named profile adds none", async () => {
      const resolveGitAddDirs = vi.fn(async () => ["/repo/.git"]);
      const prepareSeatFolder = vi.fn(() => "/topology/rigs/demo/seats/r99-demo1-impl");
      const sendText = vi.fn(async () => ({ ok: true as const }));
      await new CodexResumeAdapter(mockTmux({ sendText }), { resolveGitAddDirs, prepareSeatFolder })
        .resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
      expect(resolveGitAddDirs).toHaveBeenCalledWith("/repo");
      expect(sendText.mock.calls[0]![1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume 'uuid-123' -C '/repo' --add-dir '/repo/.git' --add-dir '/topology/rigs/demo/seats/r99-demo1-impl'");

      const profileText = vi.fn(async () => ({ ok: true as const }));
      const profileDirs = vi.fn(async () => ["/repo/.git"]);
      await new CodexResumeAdapter(mockTmux({ sendText: profileText }), { resolveGitAddDirs: profileDirs, exec: vi.fn(async () => "[my-profile]\n") })
        .resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", "my-profile");
      expect(profileText.mock.calls[0]![1]).not.toContain("--add-dir");
      expect(profileDirs).not.toHaveBeenCalled();
    });

    it("profile preflight failure blocks resume before sendText", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const exec = vi.fn(async () => { throw new Error("codex not found"); });
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }), { exec });

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", "bad-profile");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("resume_failed");
        expect(result.message).toContain("Profile preflight failed");
      }
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });

    it("sendKeys(Enter) fails after sendText -> C-c sent to clear buffer", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn()
        .mockResolvedValueOnce({ ok: false as const, code: "session_not_found", message: "err" })
        .mockResolvedValueOnce({ ok: true as const });
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }));

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_failed");
      expect(sendKeys).toHaveBeenCalledTimes(2);
      expect(sendKeys.mock.calls[1]![1]).toEqual(["C-c"]);
    });

    it("sendText fails -> NO C-c attempt", async () => {
      const sendText = vi.fn(async () => ({ ok: false as const, code: "session_not_found", message: "err" }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const adapter = new CodexResumeAdapter(mockTmux({ sendText, sendKeys }));

      await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(sendKeys).not.toHaveBeenCalled();
    });
  });

  // verifyResume — closes the false-positive `resumed` gap that fire-and-forget
  // left open. Mirrors ClaudeResumeAdapter.verifyResume; uses the existing
  // Codex shape in assessNativeResumeProbe (no new probe patterns).
  describe("verifyResume", () => {
    const fastOptions = { pollMs: 1, maxWaitMs: 5, sleep: async () => {} };

    it("does not claim readiness from a Codex process name alone, and keeps the launch for attention", async () => {
      const adapter = new CodexResumeAdapter(mockTmux({
        getPaneCommand: async () => "codex", capturePaneContent: async () => "",
      }), fastOptions);
      expect(await adapter.resume("pane", "codex_id", "same-id", "/repo")).toMatchObject({ ok: false, code: "attention_required" });
    });

    it("probe returns resumed (codex foreground and ready prompt) -> { ok: true }", async () => {
      const getPaneCommand = vi.fn(async () => "codex");
      const capturePaneContent = vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything");
      const adapter = new CodexResumeAdapter(
        mockTmux({ getPaneCommand, capturePaneContent }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
      expect(getPaneCommand).toHaveBeenCalled();
    });

    it("probe sees Codex TUI banner (paneContent) -> { ok: true }", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: async () => "node",
          capturePaneContent: async () => "OpenAI Codex (v0.42.0)\n  ›  ready\n  gpt-5 · context",
        }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
    });

    it("does not promote a screen captured before process verification", async () => {
      let captures = 0;
      const tmux = Object.assign(mockTmux({
        getPaneCommand: async () => "zsh",
        capturePaneContent: async () => {
          captures++;
          return captures === 1
            ? "› \n  Ready · Context 13% used · anthropic/claude-3.5-sonnet         ⚠ 2 warnings · f2 to view"
            : "  project2 · main\n› codex resume uuid-123";
        },
      }), { getPanePid: async () => 900 });
      const adapter = new CodexResumeAdapter(tmux, {
        ...fastOptions,
        listProcesses: () => [
          { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "zsh", command: "-zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
          { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "codex", command: "codex --model anthropic/claude-3.5-sonnet", startedAt: "Sat Jan  1 12:00:01 2000" },
        ],
      });

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      expect(captures).toBeGreaterThan(1);
    });

    it("probe sees `No saved session found` -> { ok: false, code: 'retry_fresh' }", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: async () => "codex",
          capturePaneContent: async () => "Error: No saved session found for that token.\n",
        }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("retry_fresh");
        expect(result.message).toContain("no saved session");
      }
    });

    it("a shell label without a proven idle shell keeps the launch for attention, not a fresh retry", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          // Inconclusive during polls (unknown command, empty content), then
          // shell on the final assessment, with no process evidence to prove it idle.
          getPaneCommand: async () => "zsh",
          capturePaneContent: async () => "",
        }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result).toMatchObject({ ok: false, code: "attention_required" });
      if (!result.ok) expect(result.message).toContain("isn't a proven idle shell");
    });

    it("a proven, stable idle shell is still a return to the shell -> { ok: false, code: 'retry_fresh' }", async () => {
      const startedAt = "Fri Oct 17 06:00:00 2026";
      const tmux = Object.assign(mockTmux({ getPaneCommand: async () => "zsh", capturePaneContent: async () => "" }),
        { getPanePid: async () => 100 });
      const adapter = new CodexResumeAdapter(tmux, { ...fastOptions,
        listProcesses: () => [{ pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "zsh", command: "-zsh", startedAt }] });

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result).toMatchObject({ ok: false, code: "retry_fresh" });
      if (!result.ok) expect(result.message).toContain("returned to shell");
    });

    it("probe stays inconclusive (unknown pane) past timeout -> kept for attention, not claimed ready or failed", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: async () => "unknown-binary",
          capturePaneContent: async () => "still booting...",
        }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("attention_required");
        expect(result.message).toContain("launch retained");
      }
    });

    // With Codex as the pane's foreground, a resume whose window ends at one of Codex's own screens is a live Codex a
    // person can answer, so it's kept for attention with that screen's detail, never failed and rolled back.
    it.each([
      ["workspace trust", "Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No", "workspace trust approval"],
      ["hook review", "Hooks need review\n› 1. Trust all and continue\n  2. Cancel", "hook trust approval"],
      ["model selection", "› 1. gpt-8-example\n  2. gpt-8-other", "model selection"],
      ["update", "Update available!", "update flow"],
    ])("a codex foreground at the %s screen when the window ends -> kept for attention, not resume_failed", async (_name, screen, detail) => {
      const adapter = new CodexResumeAdapter(mockTmux({ getPaneCommand: async () => "codex", capturePaneContent: async () => screen }), fastOptions);

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result).toMatchObject({ ok: false, code: "attention_required" });
      if (!result.ok) {
        expect(result.message).toContain("launch retained");
        expect(result.message).toContain(detail);
      }
    });

    it("polls until resumed: first inconclusive, then Codex ready prompt -> { ok: true }", async () => {
      let attempt = 0;
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: async () => (attempt++ === 0 ? "node" : "codex"),
          capturePaneContent: async () => attempt > 1 ? "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything" : "",
        }),
        { pollMs: 1, maxWaitMs: 50, sleep: async () => {} },
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result).toEqual({ ok: true, appliedLaunch: CODEX_FLOOR_EFFECT });
      expect(attempt).toBeGreaterThanOrEqual(2);
    });

    // Codex auth-refusal -> attention_required pass-through. Mirrors
    // ClaudeResumeAdapter.verifyResume's evidence shape (last 12 pane lines).
    // Closes the lifecycle scenario matrix slice's documented Codex deferral.
    it("probe says attention_required (codex auth-refusal) -> { ok: false, code: 'attention_required', evidence }", async () => {
      const refusalPane = [
        "$ codex -s workspace-write resume 019d-token",
        "Error: Your access token could not be refreshed because you have since",
        "logged out or signed in to another account. Please sign in again.",
      ].join("\n");
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: async () => "zsh",
          capturePaneContent: async () => refusalPane,
        }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("attention_required");
        expect(result.message).toContain("sign in again");
        // Evidence should be the last-12-lines tail of pane content
        // (mirrors claude-resume.ts:97 shape exactly).
        expect((result as { evidence?: string }).evidence).toBeDefined();
        expect((result as { evidence?: string }).evidence).toContain("access token could not be refreshed");
        expect((result as { evidence?: string }).evidence).toContain("Please sign in again");
      }
    });

    it("attention_required does NOT trigger when only access-token phrase present (no operator instruction)", async () => {
      const adapter = new CodexResumeAdapter(
        mockTmux({
          getPaneCommand: async () => "codex",
          capturePaneContent: async () => "debug: access token could not be refreshed (retrying...)\nOpenAI Codex (v0.0.0)\n› Ask Codex to do anything",
        }),
        fastOptions,
      );

      const result = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");

      // A ready prompt is still present; the auth-refusal pattern requires both anchors.
      expect(result.ok).toBe(true);
    });
  });
});

describe("a seat's own permission envelope on the legacy resume (argv only)", () => {
  it("replaces the posture decision with its flags and adds no network or team grants", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const readNetworkDefault = vi.fn(async () => ({ apply: true, elapsedMs: 0 }));
    const prepareTeamWorkspace = vi.fn(() => ["/workspace"]);
    const adapter = new CodexResumeAdapter(mockTmux({ sendText }), { readNetworkDefault, prepareTeamWorkspace });
    await adapter.resume("dev-a@rig", "codex_id", "uuid-1", "/repo", null, "full_bypass", null, undefined, true, false, false, undefined,
      { sandbox: "workspace-write", approval: "never", network_access: false, writable_roots: ["/lease"], exclude_tmpdir_env_var: false, exclude_slash_tmp: false });
    const command = (sendText.mock.calls[0] as unknown as [string, string])[1];
    expect(command).toContain(" -s workspace-write -a never");
    expect(command).toContain("sandbox_workspace_write.network_access=false");
    expect(command).toContain(" resume ");
    expect(command).not.toContain("danger-full-access");
    expect(command).not.toContain("hide_full_access_warning");
    expect(command).not.toContain("/workspace");
    expect(readNetworkDefault).not.toHaveBeenCalled();
    expect(prepareTeamWorkspace).not.toHaveBeenCalled();
  });

  it("keeps the call unchanged without an envelope", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    await new CodexResumeAdapter(mockTmux({ sendText })).resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
    expect((sendText.mock.calls[0] as unknown as [string, string])[1]).toBe("codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' resume 'uuid-123' -C '/repo'");
  });
});

describe("CodexResumeAdapter launch_wrapper", () => {
  it("accepts trailing launchWrapper after beforeNativeDispatch while preserving all preceding argument positions", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const commandCalls: Array<{ session: string; cmd: string; target: unknown }> = [];
    const seatLaunchEnvironment = {
      command: vi.fn(async (session: string, cmd: string, target: { launchWrapper?: readonly string[] }) => {
        commandCalls.push({ session, cmd, target });
        const prefix = target.launchWrapper?.length ? target.launchWrapper.map((a) => `'${a}'`).join(" ") + " " : "";
        return `/usr/bin/env ${prefix}${cmd}`;
      }),
    } as never;
    const beforeNativeDispatch = vi.fn(() => true);
    const wrapper = ["codex-wrapper", "--flag", "--"];
    const adapter = new CodexResumeAdapter(mockTmux({ sendText }), { seatLaunchEnvironment });

    const res = await adapter.resume(
      "r99-demo1-impl",
      "codex_id",
      "uuid-123",
      "/repo",
      null,
      "floor",
      "gpt-5.4-cheap",
      "high",
      false,
      false,
      false,
      "/seat/codex-home",
      undefined,
      beforeNativeDispatch,
      wrapper,
    );
    expect(res.ok).toBe(true);
    expect(beforeNativeDispatch).toHaveBeenCalled();
    expect(commandCalls).toEqual([{
      session: "r99-demo1-impl",
      cmd: "codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' -m 'gpt-5.4-cheap' -c 'model_reasoning_effort=\"high\"' resume 'uuid-123' -C '/repo'",
      target: {
        codexCwd: "/repo",
        runtime: "codex",
        prereviewWindowSeconds: 45,
        codexHome: "/seat/codex-home",
        launchWrapper: wrapper,
        startOnFailedCorrection: expect.any(Function),
      },
    }]);
    expect((sendText.mock.calls[0] as unknown as [string, string])[1]).toBe(
      "/usr/bin/env 'codex-wrapper' '--flag' '--' codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -c 'allow_login_shell=false' -m 'gpt-5.4-cheap' -c 'model_reasoning_effort=\"high\"' resume 'uuid-123' -C '/repo'",
    );
  });

  // The seat's node, passed last (after the guidance observation) as the Claude and Pi resume paths pass it, reaches the launch environment so the launch
  // checks the session belongs to that node. The cell above, without it, keeps the previous target.
  it("passes a trailing nodeId to the launch environment", async () => {
    const targets: unknown[] = [];
    const seatLaunchEnvironment = {
      command: vi.fn(async (_session: string, cmd: string, target: unknown) => { targets.push(target); return cmd; }),
    } as never;
    const adapter = new CodexResumeAdapter(mockTmux({ sendText: vi.fn(async () => ({ ok: true as const })) }), { seatLaunchEnvironment });

    const res = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", null, "floor", undefined, undefined,
      false, false, false, "/seat/codex-home", undefined, undefined, undefined, undefined, "node-7");
    expect(res.ok).toBe(true);
    expect(targets).toEqual([{ codexCwd: "/repo", runtime: "codex", prereviewWindowSeconds: 45, nodeId: "node-7", codexHome: "/seat/codex-home", startOnFailedCorrection: expect.any(Function) }]);
  });

  // The fresh-launch adapter (CodexRuntimeAdapter.seatCommand) resolves this window the same way
  // on every launch; a resume that omits the key is indistinguishable from an explicit 0 (see
  // seat-launch-environment.test.ts), so a resume with a configured non-zero window must carry it.
  it("passes the resolved Codex pre-review window to the launch environment, same as a fresh launch", async () => {
    const targets: unknown[] = [];
    const seatLaunchEnvironment = {
      command: vi.fn(async (_session: string, cmd: string, target: unknown) => { targets.push(target); return cmd; }),
    } as never;
    const adapter = new CodexResumeAdapter(mockTmux({ sendText: vi.fn(async () => ({ ok: true as const })) }), { seatLaunchEnvironment });

    const res = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", null, "floor", undefined, undefined,
      false, false, false, "/seat/codex-home", undefined, undefined, undefined, undefined, "node-7");
    expect(res.ok).toBe(true);
    expect(targets).toEqual([{ codexCwd: "/repo", runtime: "codex", nodeId: "node-7", codexHome: "/seat/codex-home", prereviewWindowSeconds: 45, startOnFailedCorrection: expect.any(Function) }]);
  });

  // #3703 (Root, 12-08): the legacy resume opts in to starting when its launch correction fails, and the launch's warning
  // reaches the resume's warnings, so the restore says what wasn't corrected.
  it("opts in to warn-and-start and carries the launch's warning into the resume's warnings", async () => {
    const targets: Array<Record<string, unknown>> = [];
    const seatLaunchEnvironment = {
      command: vi.fn(async (_session: string, cmd: string, target: Record<string, unknown>) => {
        targets.push(target);
        (target.startOnFailedCorrection as (warning: string) => void)("seat@rig: OpenRig couldn't correct this Codex resume's launch environment");
        return cmd;
      }),
    } as never;
    const adapter = new CodexResumeAdapter(mockTmux({ sendText: vi.fn(async () => ({ ok: true as const })) }), { seatLaunchEnvironment });
    const res = await adapter.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo", null, "floor", undefined, undefined,
      false, false, false, "/seat/codex-home", undefined, undefined, undefined, undefined, "node-7");
    expect(res.ok).toBe(true);
    expect(typeof targets[0]!.startOnFailedCorrection).toBe("function");
    expect((res as { warnings?: string[] }).warnings).toContain("seat@rig: OpenRig couldn't correct this Codex resume's launch environment");
  });

  it("refuses selected launchWrapper when seatLaunchEnvironment is absent without falling back to env/bare codex", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const ensureManagedConfig = vi.fn(async () => {});
    const adapter = new CodexResumeAdapter(mockTmux({ sendText }), {
      launchPath: "/usr/bin",
      codexHome: "/daemon/codex",
      ensureManagedConfig,
    });
    const res = await adapter.resume(
      "r99-demo1-impl",
      "codex_id",
      "uuid-123",
      "/repo",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ["codex-wrapper", "--"],
    );
    expect(res).toEqual({
      ok: false,
      code: "resume_failed",
      message: "launch_wrapper support unavailable; no agent started.",
    });
    expect(sendText).not.toHaveBeenCalled();
    expect(ensureManagedConfig).not.toHaveBeenCalled();
  });
});
