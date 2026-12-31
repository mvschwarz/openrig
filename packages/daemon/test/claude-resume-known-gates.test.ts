// The legacy resume handler (ClaudeResumeAdapter, used by a restore's single-seat path) keeps a launch it couldn't prove as
// attention marked `resumeUnproven`. A known gate (workspace trust, a project MCP server's approval) is attention too, but it
// waits on the person: it isn't an unproven resume, so it carries no such mark. Driven through the handler's own check with
// a fake terminal.
import { describe, it, expect } from "vitest";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";

async function finalCheck(screen: string) {
  const tmux = {
    getPaneCommand: async () => "claude",
    capturePaneContent: async () => screen,
  };
  const adapter = new ClaudeResumeAdapter(tmux as never, { pollMs: 1, maxWaitMs: 3, sleep: async () => {}, listProcesses: async () => [] });
  return (adapter as unknown as { verifyResume(name: string, token: string): Promise<Record<string, unknown>> }).verifyResume("worker@rig", "abc-123");
}

describe("the legacy resume handler and Claude's known gates", () => {
  it.each([
    ["workspace trust", "Accessing workspace:\nYes, I trust this folder"],
    ["a project MCP server's approval", "new MCP servers found in .mcp.json\nSelect any you wish to enable\nEnter to confirm"],
  ])("a launch waiting at %s is attention, not an unproven resume", async (_gate, screen) => {
    const result = await finalCheck(screen);
    expect(result).toMatchObject({ ok: false, code: "attention_required" });
    expect(result).not.toHaveProperty("resumeUnproven");
  });

});
