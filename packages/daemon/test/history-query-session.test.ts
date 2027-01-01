import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HistoryQuery } from "../src/domain/history-query.js";

const throwExec = async () => {
  throw new Error("must not shell out when the session file is absent");
};

describe("HistoryQuery.searchSession — per-session JSONL by token (L2)", () => {
  let projectsRoot: string;
  beforeEach(() => {
    projectsRoot = mkdtempSync(join(tmpdir(), "rigask-proj-"));
  });
  afterEach(() => {
    rmSync(projectsRoot, { recursive: true, force: true });
  });

  function writeSessionJsonl(encodedCwd: string, token: string, lines: string[]): void {
    const dir = join(projectsRoot, encodedCwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${token}.jsonl`), lines.join("\n") + "\n", "utf-8");
  }

  it("locates the session JSONL by token (under any encoded-cwd dir) and returns content hits", async () => {
    const token = "abc-123-session";
    writeSessionJsonl("-Users-me-proj", token, [
      JSON.stringify({ type: "user", text: "deploy the gateway" }),
      JSON.stringify({ type: "assistant", text: "the SECRET_MARKER lives here" }),
    ]);

    // exec stands in for rg/grep — assert it is invoked against the LOCATED file,
    // and that its output is parsed into excerpts.
    const execSpy = vi.fn(async () => ({
      stdout: '{"type":"assistant","text":"the SECRET_MARKER lives here"}\n',
      exitCode: 0,
    }));

    const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: execSpy, claudeProjectsRoot: projectsRoot });
    const res = await hq.searchSession(token, "SECRET_MARKER");

    expect(res.found).toBe(true);
    expect(res.token).toBe(token);
    expect(res.excerpts.some((e) => e.includes("SECRET_MARKER"))).toBe(true);
    expect(res.insufficient).toBe(false);
    // exec ran against the located <token>.jsonl file
    expect(execSpy).toHaveBeenCalled();
    const argv = execSpy.mock.calls[0]![1] as string[];
    expect(argv.some((a) => a.endsWith(`${token}.jsonl`))).toBe(true);
  });

  it("honest not-found (session_not_found) when the token has no session file", async () => {
    const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: throwExec, claudeProjectsRoot: projectsRoot });
    const res = await hq.searchSession("nonexistent-token", "anything");

    expect(res.found).toBe(false);
    expect(res.degraded?.reason).toBe("session_not_found");
    expect(res.degraded?.message).toMatch(/token/i);
    expect(res.insufficient).toBe(true);
  });
});

describe("HistoryQuery default claudeProjectsRoot resolves CLAUDE_CONFIG_DIR", () => {
  let tmpRoot: string;
  let savedClaudeConfigDir: string | undefined;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rigask-claude-dir-"));
    savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  });

  afterEach(() => {
    if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("reads <CLAUDE_CONFIG_DIR>/projects when opts.claudeProjectsRoot is omitted", async () => {
    const customClaudeDir = join(tmpRoot, "claude-account");
    const token = "env-session-token";
    const sessionDir = join(customClaudeDir, "projects", "-Users-me-work");
    const sessionFile = join(sessionDir, `${token}.jsonl`);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({ type: "assistant", text: "ENV_MARKER" }) + "\n", "utf-8");

    process.env.CLAUDE_CONFIG_DIR = customClaudeDir;
    const execSpy = vi.fn(async () => ({
      stdout: '{"type":"assistant","text":"ENV_MARKER"}\n',
      exitCode: 0,
    }));
    const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: execSpy });
    const res = await hq.searchSession(token, "ENV_MARKER");

    expect(res.found).toBe(true);
    expect(res.path).toBe(sessionFile);
    expect(res.excerpts.some((e) => e.includes("ENV_MARKER"))).toBe(true);
  });

  it("resolves a relative CLAUDE_CONFIG_DIR against process.cwd()", async () => {
    const customClaudeDir = join(tmpRoot, "rel-claude");
    const token = "rel-session-token";
    const sessionDir = join(customClaudeDir, "projects", "-Users-me-rel");
    const sessionFile = join(sessionDir, `${token}.jsonl`);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({ type: "assistant", text: "REL_MARKER" }) + "\n", "utf-8");

    const savedCwd = process.cwd();
    try {
      process.chdir(tmpRoot);
      process.env.CLAUDE_CONFIG_DIR = "rel-claude";
      const execSpy = vi.fn(async () => ({
        stdout: '{"type":"assistant","text":"REL_MARKER"}\n',
        exitCode: 0,
      }));
      const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: execSpy });
      const res = await hq.searchSession(token, "REL_MARKER");

      expect(res.found).toBe(true);
      expect(res.path).toBe(resolve("rel-claude", "projects", "-Users-me-rel", `${token}.jsonl`));
    } finally {
      process.chdir(savedCwd);
    }
  });

  it("falls back to ~/.claude/projects when CLAUDE_CONFIG_DIR is empty", async () => {
    process.env.CLAUDE_CONFIG_DIR = "";
    const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: throwExec });
    const res = await hq.searchSession("missing-empty-env-token", "anything");

    expect(res.found).toBe(false);
    expect(res.degraded?.reason).toBe("session_not_found");
    expect(res.degraded?.message).toContain(join(homedir(), ".claude", "projects"));
  });

  it.skipIf(process.platform === "win32")("preserves leading/trailing spaces in a POSIX CLAUDE_CONFIG_DIR", async () => {
    const spacedClaudeDir = join(tmpRoot, "claude-account ");
    const token = "spaced-session-token";
    const sessionDir = join(spacedClaudeDir, "projects", "-Users-me-spaced");
    const sessionFile = join(sessionDir, `${token}.jsonl`);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({ type: "assistant", text: "SPACED_MARKER" }) + "\n", "utf-8");

    process.env.CLAUDE_CONFIG_DIR = spacedClaudeDir;
    const execSpy = vi.fn(async () => ({
      stdout: '{"type":"assistant","text":"SPACED_MARKER"}\n',
      exitCode: 0,
    }));
    const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: execSpy });
    const res = await hq.searchSession(token, "SPACED_MARKER");

    expect(res.found).toBe(true);
    expect(res.path).toBe(sessionFile);
  });

  it("falls back to ~/.claude/projects when CLAUDE_CONFIG_DIR is set but the session lives in ~/.claude/projects", async () => {
    const customClaudeDir = join(tmpRoot, "other-claude");
    const token = `default-fallback-${Date.now()}-${process.pid}`;
    const defaultDir = join(homedir(), ".claude", "projects", `-openrig-hq-fallback-${Date.now()}-${process.pid}`);
    const defaultFile = join(defaultDir, `${token}.jsonl`);
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(defaultFile, JSON.stringify({ type: "assistant", text: "FALLBACK_MARKER" }) + "\n", "utf-8");

    try {
      process.env.CLAUDE_CONFIG_DIR = customClaudeDir;
      const execSpy = vi.fn(async () => ({
        stdout: '{"type":"assistant","text":"FALLBACK_MARKER"}\n',
        exitCode: 0,
      }));
      const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: execSpy });
      const res = await hq.searchSession(token, "FALLBACK_MARKER");

      expect(res.found).toBe(true);
      expect(res.path).toBe(defaultFile);
    } finally {
      rmSync(defaultDir, { recursive: true, force: true });
    }
  });

  it("searches opts.claudeProjectsRoots in order, deduplicates roots, and lists searched roots on session_not_found", async () => {
    const rootA = join(tmpRoot, "projects-a");
    const rootB = join(tmpRoot, "projects-b");
    const token = "multi-root-token";
    const sessionDir = join(rootB, "-Users-me-multi");
    const sessionFile = join(sessionDir, `${token}.jsonl`);
    mkdirSync(rootA, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({ type: "assistant", text: "MULTI_MARKER" }) + "\n", "utf-8");

    const execSpy = vi.fn(async () => ({
      stdout: '{"type":"assistant","text":"MULTI_MARKER"}\n',
      exitCode: 0,
    }));
    const hq = new HistoryQuery({
      transcriptsRoot: "/unused",
      exec: execSpy,
      claudeProjectsRoots: () => [rootA, rootB, rootA],
    });

    const found = await hq.searchSession(token, "MULTI_MARKER");
    expect(found.found).toBe(true);
    expect(found.path).toBe(sessionFile);

    const missing = await hq.searchSession("missing-multi-root-token", "anything");
    expect(missing.found).toBe(false);
    expect(missing.degraded?.reason).toBe("session_not_found");
    expect(missing.degraded?.message).toContain(`${rootA}, ${rootB}.`);
  });

  it("prefers explicit opts.claudeProjectsRoot over CLAUDE_CONFIG_DIR", async () => {
    const explicitRoot = join(tmpRoot, "explicit-projects");
    const envClaudeDir = join(tmpRoot, "env-claude");
    const token = "explicit-wins-token";
    const explicitDir = join(explicitRoot, "-Users-me-explicit");
    const explicitFile = join(explicitDir, `${token}.jsonl`);
    mkdirSync(explicitDir, { recursive: true });
    writeFileSync(explicitFile, JSON.stringify({ type: "assistant", text: "EXPLICIT_MARKER" }) + "\n", "utf-8");

    process.env.CLAUDE_CONFIG_DIR = envClaudeDir;
    const execSpy = vi.fn(async () => ({
      stdout: '{"type":"assistant","text":"EXPLICIT_MARKER"}\n',
      exitCode: 0,
    }));
    const hq = new HistoryQuery({ transcriptsRoot: "/unused", exec: execSpy, claudeProjectsRoot: explicitRoot });
    const res = await hq.searchSession(token, "EXPLICIT_MARKER");

    expect(res.found).toBe(true);
    expect(res.path).toBe(explicitFile);
  });
});
